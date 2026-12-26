/**
 * One TriageAgent per chat session. It is a Durable Object, so it owns the
 * session's memory (SQLite), holds the WebSocket connections, and is the only
 * writer of that state. The Workflow does the slow work and calls back here.
 */
import { Agent, type Connection, type WSMessage } from "agents";
import { looksLikeError, type Fingerprint } from "./fingerprint";
import { type ChatMessage as LlmMessage } from "./llm";
import { makeLlm } from "./models";
import { chatPrompt, type IncidentContext } from "./prompts";
import type { GateStatus, Severity, TriageOutcome } from "./triage";

const MAX_INPUT_CHARS = 20_000;
const CHAT_HISTORY_TURNS = 12;
/** A run that has not reported back after this long no longer blocks the chat. */
const RUN_STALE_MS = 3 * 60 * 1000;

export interface IncidentSummary {
  fingerprint: string;
  title: string;
  severity: Severity;
  gate: GateStatus;
  count: number;
  firstSeen: number;
  lastSeen: number;
}

/** Synced to every connected browser by the Agents SDK. */
export interface SessionState {
  incidents: IncidentSummary[];
  activeRun: { id: string; startedAt: number } | null;
  llmMode: string;
}

export interface TriageCard {
  fingerprint: string;
  title: string;
  language: string;
  canonical: string;
  /** How many times this fingerprint has been seen in the session, this one included. */
  count: number;
  firstSeen: number;
  /** True when the verdict was reused from memory and no model was called. */
  fromMemory: boolean;
  outcome: TriageOutcome;
}

export type StoredMessage =
  | { id: string; role: "user" | "assistant"; kind: "text"; text: string; createdAt: number }
  | { id: string; role: "assistant"; kind: "triage"; card: TriageCard; createdAt: number }
  | { id: string; role: "assistant"; kind: "error"; text: string; createdAt: number };

export interface RememberedIncident {
  count: number;
  firstSeen: number;
  outcome: TriageOutcome;
}

export interface TriageParams {
  runId: string;
  text: string;
  /** Ignore a remembered verdict and run the models again. */
  retriage: boolean;
}

type ClientMessage =
  | { type: "chat"; text: string }
  | { type: "retriage"; fingerprint: string }
  | { type: "reset" };

type IncidentRow = {
  fingerprint: string;
  title: string;
  outcome: string;
  first_seen: number;
  last_seen: number;
  count: number;
};

export class TriageAgent extends Agent<Env, SessionState> {
  initialState: SessionState = { incidents: [], activeRun: null, llmMode: "workers-ai" };

  onStart(): void {
    this.sql`CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, body TEXT NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS incidents (
      fingerprint TEXT PRIMARY KEY, title TEXT NOT NULL, sample TEXT NOT NULL, outcome TEXT NOT NULL,
      first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL)`;
    // One row per workflow run, so a retried "remember" step cannot count an
    // occurrence twice.
    this.sql`CREATE TABLE IF NOT EXISTS occurrences (
      run_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, seen_at INTEGER NOT NULL)`;
    const llmMode = this.env.LLM_MODE === "mock" ? "mock" : "workers-ai";
    if (this.state.llmMode !== llmMode) this.setState({ ...this.state, llmMode });
  }

  onConnect(connection: Connection): void {
    connection.send(JSON.stringify({ type: "history", messages: this.loadMessages() }));
  }

  async onMessage(connection: Connection, raw: WSMessage): Promise<void> {
    let message: ClientMessage;
    try {
      message = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw as ArrayBuffer));
    } catch {
      return;
    }
    if (message.type === "reset") return this.reset();
    if (message.type === "retriage") {
      const [known] = this.sql<{ sample: string }>`SELECT sample FROM incidents WHERE fingerprint = ${message.fingerprint}`;
      if (known) await this.startTriage(known.sample, true);
      return;
    }
    if (message.type !== "chat" || typeof message.text !== "string") return;

    const text = message.text.trim().slice(0, MAX_INPUT_CHARS);
    if (!text) return;
    this.say({ id: crypto.randomUUID(), role: "user", kind: "text", text, createdAt: Date.now() });

    if (looksLikeError(text)) {
      await this.startTriage(text, false);
    } else {
      await this.answer();
    }
  }

  private async startTriage(text: string, retriage: boolean): Promise<void> {
    const active = this.state.activeRun;
    if (active && Date.now() - active.startedAt < RUN_STALE_MS) {
      this.sayError("Still working on the previous error. Send this one again when that finishes.");
      return;
    }
    const runId = crypto.randomUUID();
    this.setState({ ...this.state, activeRun: { id: runId, startedAt: Date.now() } });
    try {
      const params: TriageParams = { runId, text, retriage };
      await this.runWorkflow("TRIAGE_WORKFLOW", params, { id: runId });
    } catch (error) {
      this.setState({ ...this.state, activeRun: null });
      this.sayError(`Could not start the triage workflow: ${errorText(error)}`);
    }
  }

  /** Follow-up question: answered directly, with the session's incidents as context. */
  private async answer(): Promise<void> {
    const history: LlmMessage[] = this.loadMessages()
      .slice(-CHAT_HISTORY_TURNS)
      .map((m) => ({
        role: m.role,
        content:
          m.kind === "triage"
            ? `Triaged [${m.card.fingerprint}] ${m.card.title} (seen ${m.card.count}x): ${m.card.outcome.triage.summary}`
            : m.text,
      }));
    try {
      const reply = await makeLlm(this.env).complete({
        model: this.env.TRIAGE_MODEL,
        messages: chatPrompt(this.incidentContext(), history),
        maxTokens: 500,
        temperature: 0.3,
      });
      this.say({ id: crypto.randomUUID(), role: "assistant", kind: "text", text: reply.trim(), createdAt: Date.now() });
    } catch (error) {
      this.sayError(`The model call failed: ${errorText(error)}`);
    }
  }

  // ---- Called by TriageWorkflow over RPC ---------------------------------

  async recall(fingerprintId: string): Promise<RememberedIncident | null> {
    const [row] = this.incidentRows(fingerprintId);
    if (!row) return null;
    return { count: row.count, firstSeen: row.first_seen, outcome: JSON.parse(row.outcome) };
  }

  /** Idempotent on runId: the Workflow may retry this step. */
  async remember(runId: string, sample: string, fp: Fingerprint, outcome: TriageOutcome, fromMemory: boolean): Promise<void> {
    const now = Date.now();
    this.sql`INSERT OR IGNORE INTO occurrences (run_id, fingerprint, seen_at) VALUES (${runId}, ${fp.id}, ${now})`;
    this.sql`INSERT INTO incidents (fingerprint, title, sample, outcome, first_seen, last_seen)
      VALUES (${fp.id}, ${fp.title}, ${sample}, ${JSON.stringify(outcome)}, ${now}, ${now})
      ON CONFLICT (fingerprint) DO UPDATE SET last_seen = excluded.last_seen,
        outcome = CASE WHEN ${fromMemory ? 1 : 0} = 1 THEN incidents.outcome ELSE excluded.outcome END`;
    const [row] = this.incidentRows(fp.id);
    this.say({
      id: `triage-${runId}`,
      role: "assistant",
      kind: "triage",
      createdAt: now,
      card: {
        fingerprint: fp.id,
        title: fp.title,
        language: fp.language,
        canonical: fp.canonical,
        count: row!.count,
        firstSeen: row!.first_seen,
        fromMemory,
        outcome,
      },
    });
    this.finishRun(runId);
  }

  async onWorkflowProgress(_workflow: string, runId: string, progress: unknown): Promise<void> {
    this.broadcast(JSON.stringify({ type: "progress", runId, ...(progress as object) }));
  }

  async onWorkflowError(_workflow: string, runId: string, error: string): Promise<void> {
    this.sayError(`Triage failed after retries: ${error}`);
    this.finishRun(runId);
  }

  // ---- Storage helpers ----------------------------------------------------

  private incidentRows(fingerprintId?: string): IncidentRow[] {
    const only = fingerprintId ?? null;
    return this.sql<IncidentRow>`
      SELECT i.fingerprint, i.title, i.outcome, i.first_seen, i.last_seen,
        (SELECT COUNT(*) FROM occurrences o WHERE o.fingerprint = i.fingerprint) AS count
      FROM incidents i
      WHERE ${only} IS NULL OR i.fingerprint = ${only}
      ORDER BY i.last_seen DESC`;
  }

  private incidentContext(): IncidentContext[] {
    return this.incidentRows().map((row) => {
      const outcome = JSON.parse(row.outcome) as TriageOutcome;
      return {
        fingerprint: row.fingerprint,
        title: row.title,
        count: row.count,
        severity: outcome.triage.severity,
        summary: outcome.triage.summary,
        likelyCause: outcome.triage.likelyCause,
        proposedFix: outcome.triage.proposedFix,
      };
    });
  }

  private loadMessages(): StoredMessage[] {
    return this.sql<{ body: string }>`SELECT body FROM messages ORDER BY created_at, rowid`.map(
      (row) => JSON.parse(row.body) as StoredMessage,
    );
  }

  /** Persist a message and push it to every open tab of this session. */
  private say(message: StoredMessage): void {
    const inserted = this.sql<{ id: string }>`
      INSERT OR IGNORE INTO messages (id, created_at, body)
      VALUES (${message.id}, ${message.createdAt}, ${JSON.stringify(message)}) RETURNING id`;
    if (inserted.length > 0) this.broadcast(JSON.stringify({ type: "message", message }));
  }

  private sayError(text: string): void {
    this.say({ id: crypto.randomUUID(), role: "assistant", kind: "error", text, createdAt: Date.now() });
  }

  private finishRun(runId: string): void {
    const incidents = this.incidentRows().map((row): IncidentSummary => {
      const outcome = JSON.parse(row.outcome) as TriageOutcome;
      return {
        fingerprint: row.fingerprint,
        title: row.title,
        severity: outcome.triage.severity,
        gate: outcome.gate,
        count: row.count,
        firstSeen: row.first_seen,
        lastSeen: row.last_seen,
      };
    });
    const activeRun = this.state.activeRun?.id === runId ? null : this.state.activeRun;
    this.setState({ ...this.state, incidents, activeRun });
  }

  private reset(): void {
    this.sql`DELETE FROM messages`;
    this.sql`DELETE FROM incidents`;
    this.sql`DELETE FROM occurrences`;
    this.setState({ ...this.state, incidents: [], activeRun: null });
    this.broadcast(JSON.stringify({ type: "history", messages: [] }));
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
