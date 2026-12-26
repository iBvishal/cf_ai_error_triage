/**
 * Deterministic error fingerprinting. No LLM involved: two occurrences of the
 * same bug must hash to the same value even when ids, timestamps, line numbers
 * and absolute paths differ, so the hash can key the incident memory.
 */

export type Language = "javascript" | "python" | "java" | "go" | "unknown";

export interface Frame {
  fn: string;
  file: string;
}

export interface ParsedError {
  language: Language;
  errorType: string;
  message: string;
  frames: Frame[];
}

export interface Fingerprint extends ParsedError {
  /** 12 hex chars of SHA-256 over the canonical form. */
  id: string;
  /** Short human title, e.g. "TypeError: Cannot read properties of undefined". */
  title: string;
  /** The exact string that was hashed; shown in the UI as proof. */
  canonical: string;
}

const MAX_FRAMES = 5;

const JS_FRAME = /^\s*at\s+(?:async\s+)?(?:(.+?)\s+\()?([^()\s]+?):\d+(?::\d+)?\)?\s*$/;
const PY_FRAME = /^\s*File "(.+?)", line \d+(?:, in (.+))?\s*$/;
const JAVA_FRAME = /^\s*at\s+([\w$.<>]+)\(([\w$.-]+\.(?:java|kt|scala|groovy))(?::\d+)?\)\s*$/;
const GO_FRAME_FN = /^([\w./*()[\]-]+)\(.*\)\s*$/;
const GO_FRAME_FILE = /^\s+(\S+\.go):\d+(?:\s+\+0x[0-9a-f]+)?\s*$/;
const HEADLINE = /^(?:Uncaught\s+|Caused by:\s+|Exception in thread "[^"]*"\s+)?((?:[\w$]+\.)*[\w$]*(?:Error|Exception|Panic|Fault|Failure|Warning|Timeout|Exit)[\w$]*)\s*(?::\s*(.*))?$/;

/** Path noise that differs per machine or per deploy but not per bug. */
function baseName(path: string): string {
  const clean = path
    .replace(/^(?:file|webpack|webpack-internal|node):\/+/, "")
    .replace(/[?#].*$/, "");
  const parts = clean.split(/[\\/]/).filter(Boolean);
  const tail = parts.slice(-2).join("/");
  // Bundler content hashes: app.3f9a1c2b.js -> app.js
  return tail.replace(/[.-][0-9a-f]{8,}(?=\.\w+$)/i, "");
}

function isLibraryFrame(file: string): boolean {
  return /node_modules|site-packages|dist-packages|\/lib\/python|^node:|internal\/|\/go\/pkg\/mod\/|\/usr\/local\/go\/|^java\.|^sun\.|^jdk\./.test(
    file,
  );
}

/** Replace values that vary between occurrences of the same error. */
export function normalizeMessage(message: string): string {
  return message
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<time>")
    .replace(/\b(?:https?|wss?):\/\/[^\s'")]+/gi, "<url>")
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, "<email>")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "<ip>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    .replace(/\b[0-9a-f]{16,}\b/gi, "<hex>")
    .replace(/(["'`])(?:(?!\1).){1,200}\1/g, "<str>")
    .replace(/(?:\/[\w.@-]+){2,}/g, "<path>")
    .replace(/\b\d+(?:\.\d+)?\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
}

function parseHeadline(line: string): { errorType: string; message: string } | null {
  const stripped = line.replace(
    /^\s*(?:\[?\d{4}-\d{2}-\d{2}[T ][\d:.,]+(?:Z|[+-]\d{2}:?\d{2})?\]?\s*)?(?:\[?(?:ERROR|FATAL|CRITICAL|SEVERE|WARN(?:ING)?)\]?:?\s+)?/i,
    "",
  );
  const go = /^(panic|fatal error):\s*(.*)$/.exec(stripped);
  if (go) return { errorType: go[1] === "panic" ? "panic" : "fatal", message: go[2] ?? "" };
  const match = HEADLINE.exec(stripped.trim());
  if (!match) return null;
  return { errorType: match[1]!.split(".").pop()!, message: match[2] ?? "" };
}

export function parseError(input: string): ParsedError {
  const lines = input.replace(/\r\n?/g, "\n").split("\n");
  const frames: Frame[] = [];
  let language: Language = "unknown";
  const headlines: { errorType: string; message: string }[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let m: RegExpExecArray | null;
    if ((m = PY_FRAME.exec(line))) {
      language = "python";
      frames.push({ fn: m[2] ?? "<module>", file: m[1]! });
    } else if ((m = JAVA_FRAME.exec(line))) {
      language = "java";
      frames.push({ fn: m[1]!, file: m[1]!.split(".").slice(0, -1).join(".") });
    } else if ((m = JS_FRAME.exec(line))) {
      if (language === "unknown") language = "javascript";
      frames.push({ fn: m[1] ?? "<anonymous>", file: m[2]! });
    } else if ((m = GO_FRAME_FN.exec(line)) && GO_FRAME_FILE.test(lines[i + 1] ?? "")) {
      language = "go";
      frames.push({ fn: m[1]!, file: GO_FRAME_FILE.exec(lines[i + 1]!)![1]! });
      i++;
    } else {
      const head = parseHeadline(line);
      if (head) headlines.push(head);
    }
  }

  // Python prints the exception after the traceback and puts the innermost
  // frame last; every other supported runtime does the opposite.
  const head = (language === "python" ? headlines.at(-1) : headlines[0]) ?? {
    errorType: "Error",
    message: lines.find((l) => l.trim())?.trim() ?? "",
  };
  const ordered = language === "python" ? frames.reverse() : frames;
  const appFrames = ordered.filter((f) => !isLibraryFrame(f.file));

  return {
    language,
    errorType: head.errorType,
    message: head.message,
    frames: (appFrames.length > 0 ? appFrames : ordered).slice(0, MAX_FRAMES),
  };
}

export function canonicalize(parsed: ParsedError): string {
  const frames = parsed.frames.map(
    (f) => `${f.fn.replace(/<anonymous>|\$\d+|\.func\d+(?:\.\d+)*/g, "")}@${baseName(f.file)}`,
  );
  return [parsed.errorType, normalizeMessage(parsed.message), ...frames].join("\n");
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function fingerprint(input: string): Promise<Fingerprint> {
  const parsed = parseError(input);
  const canonical = canonicalize(parsed);
  const title = `${parsed.errorType}${parsed.message ? `: ${parsed.message}` : ""}`.slice(0, 140);
  return { ...parsed, id: (await sha256Hex(canonical)).slice(0, 12), title, canonical };
}

/**
 * Decides whether a chat message is an error to triage or a follow-up
 * question. Kept deterministic so routing never costs an LLM call.
 */
export function looksLikeError(input: string): boolean {
  const text = input.trim();
  if (text.length < 12) return false;
  const lines = text.split("\n");
  const frameLines = lines.filter(
    (l) => PY_FRAME.test(l) || JAVA_FRAME.test(l) || JS_FRAME.test(l) || GO_FRAME_FILE.test(l),
  ).length;
  if (frameLines >= 1) return true;
  if (/^Traceback \(most recent call last\)/m.test(text)) return true;
  if (/^(?:panic|fatal error):/m.test(text)) return true;
  // A lone "FooError: message" line, but not a sentence that merely mentions one.
  const endsLikeQuestion = /\?\s*$/.test(text);
  if (!endsLikeQuestion && lines.length <= 3 && lines.some((l) => parseHeadline(l) && /:\s*\S/.test(l))) {
    return true;
  }
  if (!endsLikeQuestion && /\b(?:ERROR|FATAL|CRITICAL|SEVERE)\b/.test(text) && /\d{2}:\d{2}:\d{2}/.test(text)) {
    return true;
  }
  return false;
}
