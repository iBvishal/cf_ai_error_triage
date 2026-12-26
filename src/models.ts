/** Turns Worker configuration (wrangler.jsonc vars) into a model client and pipeline limits. */
import { WorkersAiLlm, type Llm } from "./llm";
import { MockLlm } from "./mock-llm";
import { DEFAULT_MAX_TOKENS, type PipelineConfig } from "./triage";

export function makeLlm(env: Env): Llm {
  return env.LLM_MODE === "mock" ? new MockLlm() : new WorkersAiLlm(env.AI);
}

export function pipelineConfig(env: Env): PipelineConfig {
  return {
    triageModel: env.TRIAGE_MODEL,
    gateModel: env.GATE_MODEL,
    maxLlmCalls: Number(env.MAX_LLM_CALLS) || 4,
    maxTokens: DEFAULT_MAX_TOKENS,
  };
}
