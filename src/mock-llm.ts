/**
 * A rule-based stand-in for Workers AI, used when LLM_MODE is "mock".
 *
 * It exists so the whole app (chat, Workflow, Durable Object memory) can run
 * with `wrangler dev` on a machine that is not logged in to Cloudflare. Its
 * answers come from a small lookup table, not from a model, and the UI labels
 * them as such.
 */
import type { Llm, LlmRequest } from "./llm";

const RULES: { match: RegExp; severity: string; cause: string; fix: string }[] = [
  {
    match: /Cannot read propert|undefined is not|NoneType|NullPointerException|nil pointer/i,
    severity: "high",
    cause: "A value that the code assumes is always present was missing (null/undefined) when it was dereferenced.",
    fix: "Guard the access where the value enters this function, and decide what the caller should get when it is absent, instead of letting it throw deeper down.",
  },
  {
    match: /ECONNREFUSED|ETIMEDOUT|timed? ?out|Connection refused|ConnectionError/i,
    severity: "high",
    cause: "A downstream dependency did not answer: the connection was refused or timed out.",
    fix: "Check the dependency's health first. In code, add a bounded retry with backoff and a timeout, and fail the request with a clear error when it is exhausted.",
  },
  {
    match: /out of memory|OutOfMemoryError|heap limit|MemoryError/i,
    severity: "critical",
    cause: "The process ran out of memory, most likely while building a large structure in one go.",
    fix: "Stream or page the data instead of loading it all, and add a size limit at the boundary where it is read.",
  },
  {
    match: /KeyError|IndexError|out of range|ArrayIndexOutOfBounds/i,
    severity: "medium",
    cause: "The code looked up a key or index that the data did not contain.",
    fix: "Validate the shape of the input before indexing, and handle the missing case explicitly.",
  },
];

export class MockLlm implements Llm {
  async complete(request: LlmRequest): Promise<string> {
    const system = request.messages[0]?.content ?? "";
    const last = request.messages.at(-1)?.content ?? "";

    if (system.startsWith("You are a strict reviewer")) {
      return JSON.stringify({
        approved: true,
        issues: [],
        note: "Mock gatekeeper: approved without a model. Log in to Cloudflare to run the real review.",
      });
    }

    if (system.startsWith("You are an on-call engineer")) {
      const error = request.messages[1]?.content ?? "";
      const rule = RULES.find((r) => r.match.test(error));
      const errorType = /Error type: (.*)/.exec(error)?.[1] ?? "Error";
      const frame = /Top application frames: ([^<\n]*)/.exec(error)?.[1]?.trim();
      return JSON.stringify({
        severity: rule?.severity ?? "medium",
        summary: `${errorType} raised${frame && frame !== "none parsed" ? ` in ${frame}` : ""}.`,
        likelyCause: rule?.cause ?? "The mock model has no rule for this error type, so the cause is unknown.",
        evidence: [errorType],
        proposedFix: rule?.fix ?? "Run with a real model for a proposed fix.",
        confidence: rule ? 0.4 : 0.1,
      });
    }

    const known = [...system.matchAll(/^- \[([0-9a-f]{12})\] (.*?) \| severity (\w+) \| seen (\d+)x/gm)];
    if (known.length === 0) {
      return "(mock model) I have not triaged any errors in this session yet. Paste an error or stack trace to start.";
    }
    const list = known.map((m) => `[${m[1]}] ${m[2]} (${m[3]}, seen ${m[4]}x)`).join("; ");
    return `(mock model) You asked: "${last.slice(0, 80)}". I remember ${known.length} error(s) from this session: ${list}.`;
  }
}
