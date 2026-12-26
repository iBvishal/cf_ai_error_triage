import { describe, expect, it } from "vitest";
import { fingerprint } from "../src/fingerprint";
import { extractJson, readCompletion, type Llm, type LlmRequest } from "../src/llm";
import { MockLlm } from "../src/mock-llm";
import {
  DEFAULT_MAX_TOKENS,
  parseTriage,
  parseVerdict,
  runTriagePipeline,
  type PipelineConfig,
  type RunStep,
  type Stage,
} from "../src/triage";

const ERROR = "TypeError: Cannot read properties of undefined (reading 'email')\n    at formatUser (/app/format.js:42:18)";

const CONFIG: PipelineConfig = {
  triageModel: "worker-model",
  gateModel: "gate-model",
  maxLlmCalls: 4,
  maxTokens: DEFAULT_MAX_TOKENS,
};

const draft = (overrides: object = {}) =>
  JSON.stringify({
    severity: "high",
    summary: "Profile page throws for users without an email.",
    likelyCause: "formatUser reads user.email when user is undefined.",
    evidence: ["reading 'email'", "formatUser"],
    proposedFix: "Return early when the user is missing.",
    confidence: 0.8,
    ...overrides,
  });
const approve = JSON.stringify({ approved: true, issues: [], note: "Grounded in the trace." });
const reject = JSON.stringify({ approved: false, issues: ["Severity is too high for one page."], note: "Overstated." });

/** Replies in order and records what each call was asked. */
function scriptedLlm(replies: string[]): Llm & { requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  return {
    requests,
    async complete(request) {
      requests.push(request);
      const reply = replies.shift();
      if (reply === undefined) throw new Error("LLM called more times than scripted");
      return reply;
    },
  };
}

function recordingSteps(): { runStep: RunStep; stages: Stage[] } {
  const stages: Stage[] = [];
  return { stages, runStep: (stage, fn) => (stages.push(stage), fn()) };
}

async function run(replies: string[], config: PipelineConfig = CONFIG) {
  const llm = scriptedLlm(replies);
  const { runStep, stages } = recordingSteps();
  const outcome = await runTriagePipeline(ERROR, await fingerprint(ERROR), llm, config, runStep);
  return { outcome, stages, requests: llm.requests };
}

describe("runTriagePipeline", () => {
  it("shows an approved draft after two model calls", async () => {
    const { outcome, stages } = await run([draft(), approve]);
    expect(stages).toEqual(["triage", "gate"]);
    expect(outcome).toMatchObject({ gate: "approved", llmCalls: 2, objections: [] });
    expect(outcome.triage.severity).toBe("high");
  });

  it("uses a different model for the gatekeeper than for the draft", async () => {
    const { requests } = await run([draft(), approve]);
    expect(requests.map((r) => r.model)).toEqual(["worker-model", "gate-model"]);
  });

  it("shows the gatekeeper the draft it is judging", async () => {
    const { requests } = await run([draft(), approve]);
    expect(requests[1]!.messages.at(-1)!.content).toContain("formatUser reads user.email when user is undefined.");
  });

  it("revises once when rejected, and passes the objections to the reviser", async () => {
    const { outcome, stages, requests } = await run([draft(), reject, draft({ severity: "medium" }), approve]);
    expect(stages).toEqual(["triage", "gate", "revise", "regate"]);
    expect(requests[2]!.messages.at(-1)!.content).toContain("Severity is too high for one page.");
    expect(outcome).toMatchObject({ gate: "revised", llmCalls: 4, objections: ["Severity is too high for one page."] });
    expect(outcome.triage.severity).toBe("medium");
  });

  it("marks the result unverified when the revision is rejected too, and stops", async () => {
    const { outcome, stages } = await run([draft(), reject, draft(), reject]);
    expect(stages).toEqual(["triage", "gate", "revise", "regate"]);
    expect(outcome.gate).toBe("unverified");
    expect(outcome.objections).toEqual(["Severity is too high for one page."]);
  });

  it("does not start a revision it has no budget to re-check", async () => {
    const { outcome, stages } = await run([draft(), reject], { ...CONFIG, maxLlmCalls: 3 });
    expect(stages).toEqual(["triage", "gate"]);
    expect(outcome).toMatchObject({ gate: "unverified", llmCalls: 2 });
  });

  it("skips the gatekeeper when the budget allows a single call", async () => {
    const { outcome, stages } = await run([draft()], { ...CONFIG, maxLlmCalls: 1 });
    expect(stages).toEqual(["triage"]);
    expect(outcome.gate).toBe("unverified");
  });

  it("fails the step on malformed model output so the Workflow can retry it", async () => {
    await expect(run(["I think it is a null pointer."])).rejects.toThrow("No JSON object");
    await expect(run([draft({ severity: "catastrophic" })])).rejects.toThrow("Unknown severity");
  });

  it("runs end to end against the offline mock model", async () => {
    const { runStep } = recordingSteps();
    const outcome = await runTriagePipeline(ERROR, await fingerprint(ERROR), new MockLlm(), CONFIG, runStep);
    expect(outcome.gate).toBe("approved");
    expect(outcome.triage.severity).toBe("high");
  });
});

describe("parseTriage", () => {
  it("normalises severity case and clamps confidence", () => {
    const triage = parseTriage(JSON.parse(draft({ severity: "HIGH", confidence: 7 })));
    expect(triage).toMatchObject({ severity: "high", confidence: 1 });
  });

  it("rejects a triage with an empty required field", () => {
    expect(() => parseTriage(JSON.parse(draft({ proposedFix: "  " })))).toThrow('"proposedFix"');
  });

  it("drops non-string evidence", () => {
    expect(parseTriage(JSON.parse(draft({ evidence: ["a", 3, null, ""] }))).evidence).toEqual(["a"]);
  });
});

describe("parseVerdict", () => {
  it("requires a boolean decision", () => {
    expect(() => parseVerdict({ approved: "yes", issues: [] })).toThrow("boolean");
  });

  it("rejects a rejection that gives no reasons", () => {
    expect(() => parseVerdict({ approved: false, issues: [] })).toThrow("without giving issues");
  });
});

describe("extractJson", () => {
  it("reads JSON wrapped in prose and code fences", () => {
    expect(extractJson('Sure, here you go:\n```json\n{"approved": true}\n```\nHope that helps.')).toEqual({ approved: true });
  });

  it("is not confused by braces inside strings", () => {
    expect(extractJson('{"fix": "use `if (!user) { return }` first", "n": {"a": 1}} trailing }')).toEqual({
      fix: "use `if (!user) { return }` first",
      n: { a: 1 },
    });
  });

  it("throws when the object never closes", () => {
    expect(() => extractJson('{"approved": tr')).toThrow("Unterminated");
  });
});

describe("readCompletion", () => {
  it("reads every envelope Workers AI models use", () => {
    expect(readCompletion({ response: "hello" })).toBe("hello");
    expect(readCompletion({ response: { approved: true } })).toBe('{"approved":true}');
    expect(readCompletion({ choices: [{ message: { content: "hi" } }] })).toBe("hi");
  });

  it("throws on an empty envelope", () => {
    expect(() => readCompletion({ usage: {} })).toThrow("no text");
  });
});
