/**
 * The triage pipeline: one model drafts, a different model gates, and a
 * rejected draft gets exactly one revision before it is shown as unverified.
 *
 * The pipeline does not know about Workflows. It takes a `runStep` function
 * so the Workflow can make each stage a durable, retried step while tests run
 * the same code inline.
 */
import type { Fingerprint } from "./fingerprint";
import { extractJson, type ChatMessage, type Llm } from "./llm";
import { gatePrompt, revisePrompt, triagePrompt } from "./prompts";

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface Triage {
  severity: Severity;
  summary: string;
  likelyCause: string;
  evidence: string[];
  proposedFix: string;
  confidence: number;
}

export interface GateVerdict {
  approved: boolean;
  issues: string[];
  note: string;
}

export type GateStatus = "approved" | "revised" | "unverified";

export interface TriageOutcome {
  triage: Triage;
  gate: GateStatus;
  gateNote: string;
  /** What the gatekeeper objected to on the first draft, if anything. */
  objections: string[];
  llmCalls: number;
}

export type Stage = "triage" | "gate" | "revise" | "regate";

export interface PipelineConfig {
  triageModel: string;
  gateModel: string;
  /** Hard cap on model calls for one error, whatever the gatekeeper says. */
  maxLlmCalls: number;
  maxTokens: Record<Stage, number>;
}

export const DEFAULT_MAX_TOKENS: Record<Stage, number> = {
  triage: 700,
  gate: 300,
  revise: 700,
  regate: 300,
};

export type RunStep = <T>(stage: Stage, fn: () => Promise<T>) => Promise<T>;

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Triage field "${field}" is missing or empty`);
  }
  return value.trim();
}

/** Rejects malformed model output so the step fails and is retried. */
export function parseTriage(raw: unknown): Triage {
  if (!raw || typeof raw !== "object") throw new Error("Triage is not an object");
  const r = raw as Record<string, unknown>;
  const severity = String(r.severity).toLowerCase() as Severity;
  if (!SEVERITIES.includes(severity)) throw new Error(`Unknown severity "${String(r.severity)}"`);
  const confidence = Number(r.confidence);
  return {
    severity,
    summary: text(r.summary, "summary"),
    likelyCause: text(r.likelyCause, "likelyCause"),
    evidence: Array.isArray(r.evidence) ? r.evidence.filter((e) => typeof e === "string" && e.trim()).slice(0, 6) : [],
    proposedFix: text(r.proposedFix, "proposedFix"),
    confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0.5,
  };
}

export function parseVerdict(raw: unknown): GateVerdict {
  if (!raw || typeof raw !== "object") throw new Error("Verdict is not an object");
  const r = raw as Record<string, unknown>;
  if (typeof r.approved !== "boolean") throw new Error('Verdict field "approved" must be a boolean');
  const issues = Array.isArray(r.issues) ? r.issues.filter((i): i is string => typeof i === "string" && i.trim() !== "") : [];
  // A rejection with no stated reason gives the reviser nothing to fix.
  if (!r.approved && issues.length === 0) throw new Error("Verdict rejected the triage without giving issues");
  return { approved: r.approved, issues, note: typeof r.note === "string" ? r.note.trim() : "" };
}

export async function runTriagePipeline(
  raw: string,
  fp: Fingerprint,
  llm: Llm,
  config: PipelineConfig,
  runStep: RunStep,
): Promise<TriageOutcome> {
  // Counted per stage, outside the step body, so the count stays right when a
  // Workflow replays completed steps from its cache instead of re-running them.
  let llmCalls = 0;
  const withinBudget = (needed: number) => llmCalls + needed <= config.maxLlmCalls;
  const ask = <T>(stage: Stage, model: string, messages: ChatMessage[], parse: (raw: unknown) => T) => {
    llmCalls++;
    return runStep(stage, async () =>
      parse(extractJson(await llm.complete({ model, messages, maxTokens: config.maxTokens[stage] }))),
    );
  };

  const draft = await ask("triage", config.triageModel, triagePrompt(raw, fp), parseTriage);

  if (!withinBudget(1)) {
    return { triage: draft, gate: "unverified", gateNote: "Budget ran out before the gatekeeper could check this.", objections: [], llmCalls };
  }
  const verdict = await ask("gate", config.gateModel, gatePrompt(raw, fp, draft), parseVerdict);
  if (verdict.approved) {
    return { triage: draft, gate: "approved", gateNote: verdict.note, objections: [], llmCalls };
  }

  // One revision, then one re-check. No open-ended loop between two models.
  if (!withinBudget(2)) {
    return { triage: draft, gate: "unverified", gateNote: verdict.note, objections: verdict.issues, llmCalls };
  }
  const revised = await ask("revise", config.triageModel, revisePrompt(raw, fp, draft, verdict), parseTriage);
  const second = await ask("regate", config.gateModel, gatePrompt(raw, fp, revised), parseVerdict);
  return {
    triage: revised,
    gate: second.approved ? "revised" : "unverified",
    gateNote: second.note,
    objections: second.approved ? verdict.issues : second.issues,
    llmCalls,
  };
}
