# cf_ai_error_triage

A chat assistant for triaging production errors, built on Cloudflare.

**Try it live: https://cf-ai-error-triage.ibvishal.workers.dev**

You paste an error or a stack trace. The app works out whether it has seen this bug before, and if not, one model writes a triage (severity, likely cause, proposed fix) and a second, different model reviews it before you see it. Everything it learns is remembered for the session, so the next time the same bug shows up, even from another host or after a deploy has moved the line numbers, it says so instead of starting again.

It is a small version of something I run at work: an agent pipeline that fingerprints production errors, triages them and raises fix PRs, where one model does the work, another model gates each stage, and every step has a spending cap.

## What it looks like in use

1. Paste a stack trace. A progress line shows each stage as it runs: fingerprint, check memory, triage, gatekeeper, remember.
2. You get a card with the severity, likely cause, evidence quoted from the error, a proposed fix, and whether the gatekeeper approved it.
3. Paste the same bug again from a different machine. The card now opens with "Seen before · 2×" and reuses the stored verdict without calling a model.
4. Ask a follow-up in plain words, such as "which of these should I fix first?". That goes to the chat model, which answers from the session's memory.

The page has sample errors you can click, including a "Same bug, other host" one for step 3.

## The plan

The goal was the smallest app that uses all four pieces the assignment asks for, where each piece is doing a job it is actually good at rather than being there to tick a box.

| Assignment asks for | What I used | What it does here |
| --- | --- | --- |
| LLM | Workers AI: Llama 3.3 70B drafts and chats, GPT-OSS 20B reviews | Writes the triage, reviews the triage, answers follow-ups |
| Workflow / coordination | Cloudflare Workflows (`TriageWorkflow`) | Runs the triage as durable steps with retries |
| User input via chat | Static chat page on Workers assets, talking over a WebSocket | Where you paste errors and ask questions |
| Memory or state | A Durable Object per session with SQLite (`TriageAgent`, built on the Agents SDK) | Remembers messages, errors and verdicts; syncs live state to the page |

I built it in this order, and the commit history follows it:

1. **Fingerprinting**, with tests. Plain code, no model. This is what makes memory possible, so it came first.
2. **The triage pipeline**, with tests: draft, gate, at most one revision, and a hard cap on model calls. Written so it can be tested without Cloudflare at all.
3. **The Durable Object and the Workflow** that wrap the pipeline in durable steps and store the results.
4. **The chat page.**
5. **Docs.**

### Life of one message

```mermaid
stateDiagram-v2
    [*] --> Received: user sends a message

    Received --> Answering: reads like a question
    Answering --> [*]: chat reply from session memory

    Received --> Fingerprinting: reads like an error
    Fingerprinting --> CheckingMemory: fingerprint computed

    CheckingMemory --> Remembering: seen before, reuse verdict, no model calls
    CheckingMemory --> Drafting: new error or re-triage requested

    Drafting --> Gating: draft written by triage model
    Gating --> Remembering: approved
    Gating --> Revising: rejected, budget left
    Gating --> Remembering: rejected, no budget, labelled not verified

    Revising --> Regating: objections addressed
    Regating --> Remembering: approved, labelled revised
    Regating --> Remembering: rejected again, labelled not verified

    Drafting --> Failed: step retries used up
    Gating --> Failed: step retries used up
    Failed --> [*]: error message in chat

    Remembering --> [*]: card shown and memory updated
```

There is no loop between the two models. A rejected draft gets one revision and one re-check, then the result is shown with an honest label. That, plus `MAX_LLM_CALLS`, means one pasted error can never cost more than four model calls.

### How the pieces talk

```mermaid
flowchart LR
    B[Browser<br/>chat page] <-- WebSocket --> A[TriageAgent<br/>Durable Object + SQLite]
    A -- starts a run --> W[TriageWorkflow<br/>Cloudflare Workflow]
    W -- recall / remember (RPC) --> A
    W -- progress --> A
    W -- draft, revise --> L1[Workers AI<br/>Llama 3.3 70B]
    W -- review --> L2[Workers AI<br/>GPT-OSS 20B]
    A -- follow-up questions --> L1
```

The Durable Object is the only thing that writes session state. The Workflow never touches storage directly; it asks the Durable Object over RPC. That keeps one owner for the data and makes the Workflow steps safe to retry.

## Design choices worth knowing

**Fingerprints are deterministic, not model output.** The fingerprint is a SHA-256 over the error type, the message with changing values replaced (ids, timestamps, URLs, quoted strings, paths), and the top five application frames without line numbers or absolute paths. Library frames (`node_modules`, `site-packages`, the Go and Java standard libraries) are skipped. It understands JavaScript, Python, Java and Go traces. You can see the exact text that was hashed under "How this was produced" on any card.

**The gatekeeper is a different model.** A model reviewing its own output tends to agree with itself. The reviewer here is from a different family, sees the original error alongside the draft, and has to give specific reasons to reject.

**Malformed model output is a failed step, not a shown answer.** Replies are parsed and checked (valid severity, non-empty fields, a rejection must carry reasons). If the check fails, the step throws and the Workflow retries it.

**Repeats cost nothing.** A fingerprint that already has a verdict skips both models. There is a "Triage it again anyway" link if you want a fresh opinion.

**Retries cannot double count.** Each run records its occurrence under its own run id, so a retried "remember" step does not turn 2× into 3×.

**Routing a message costs nothing either.** Whether a message is an error or a question is decided by a few rules (stack frames, `Traceback`, `panic:`, a lone `SomeError: ...` line), not by a model call.

## Run it locally

You need Node 20 or newer.

```bash
git clone https://github.com/iBvishal/cf_ai_error_triage.git
cd cf_ai_error_triage
npm install
```

**Without a Cloudflare account** (uses a rule-based stand-in for the models, so you can try the chat, the Workflow and the memory):

```bash
npm run dev:mock
```

**With real models** (Workers AI always runs on Cloudflare, even in local dev, so this needs a login; the free plan is enough):

```bash
npx wrangler login
npm run dev
```

Then open http://localhost:8787. In mock mode the page shows a "mock model (offline)" badge, and its answers come from a small lookup table in [src/mock-llm.ts](src/mock-llm.ts). Everything else, including the Workflow and the Durable Object, runs for real in both modes.

## Tests

```bash
npm test          # 43 tests, no network or Cloudflare account needed
npm run typecheck
```

The tests cover the parts that are not a model: fingerprinting (the same bug across hosts, deploys and languages hashes the same; different bugs do not), routing a message to triage or chat, the pipeline's control flow with a scripted fake model (approve, reject then revise, reject twice, running out of budget, malformed output), and JSON extraction from messy model replies.

## Deploy

```bash
npx wrangler login
npm run deploy
```

Wrangler creates the Durable Object, the Workflow and the Workers AI binding from [wrangler.jsonc](wrangler.jsonc) and prints the URL. There is nothing else to set up and no secrets.

To change models or the spending cap, edit `vars` in `wrangler.jsonc`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `TRIAGE_MODEL` | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | Drafts triages, answers follow-ups |
| `GATE_MODEL` | `@cf/openai/gpt-oss-20b` | Reviews each draft |
| `MAX_LLM_CALLS` | `4` | Most model calls one error can use |
| `LLM_MODE` | `workers-ai` | Set to `mock` to run without models |

## Where things are

```
src/
  fingerprint.ts   parse a trace, normalise it, hash it; decide error vs question
  triage.ts        the pipeline: draft -> gate -> revise once -> label
  prompts.ts       every prompt sent to a model
  llm.ts           the one place that calls Workers AI; JSON extraction
  mock-llm.ts      rule-based stand-in for offline runs
  workflow.ts      TriageWorkflow: the pipeline as durable Workflow steps
  agent.ts         TriageAgent: Durable Object, SQLite memory, WebSocket chat
  index.ts         Worker entry: routes /agents/* to the Durable Object
public/            the chat page (plain HTML, CSS and JS, no build step)
test/              unit tests
PROMPTS.md         the prompts used to build this with an AI coding assistant
```

## Limits

- Memory is per browser session (the session id lives in `localStorage`). There is no login and no sharing between people.
- It only sees the text you paste. It cannot read your code, so a proposed fix is a direction, not a patch.
- One triage runs at a time per session.
- Fingerprinting handles JavaScript, Python, Java and Go traces. Anything else falls back to the first line of the message, which groups less precisely.

## Prompt history

AI-assisted coding was used to build this, as the assignment allows. The prompts are in [PROMPTS.md](PROMPTS.md).
