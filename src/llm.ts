/**
 * The only place that talks to a model. Everything else depends on the small
 * `Llm` interface, so the pipeline can run against Workers AI in production
 * and against a scripted fake in tests.
 */

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmRequest {
  model: string;
  messages: ChatMessage[];
  maxTokens: number;
  temperature?: number;
}

export interface Llm {
  complete(request: LlmRequest): Promise<string>;
}

/** Workers AI returns different envelopes depending on the model family. */
export function readCompletion(result: unknown): string {
  if (typeof result === "string") return result;
  if (result && typeof result === "object") {
    const r = result as Record<string, unknown>;
    if (typeof r.response === "string") return r.response;
    if (r.response && typeof r.response === "object") return JSON.stringify(r.response);
    const choices = r.choices as { message?: { content?: unknown } }[] | undefined;
    const content = choices?.[0]?.message?.content;
    if (typeof content === "string") return content;
  }
  throw new Error("Model returned no text");
}

export class WorkersAiLlm implements Llm {
  constructor(private readonly ai: Ai) {}

  async complete(request: LlmRequest): Promise<string> {
    const result = await this.ai.run(request.model as keyof AiModels, {
      messages: request.messages,
      max_tokens: request.maxTokens,
      temperature: request.temperature ?? 0.2,
    } as never);
    return readCompletion(result);
  }
}

/**
 * Pulls the first balanced JSON object out of a model reply. Models wrap JSON
 * in prose or code fences often enough that a bare JSON.parse is not safe.
 */
export function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  if (start === -1) throw new Error("No JSON object in model reply");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      return JSON.parse(text.slice(start, i + 1));
    }
  }
  throw new Error("Unterminated JSON object in model reply");
}
