# Prompt history

This project was built with an AI coding assistant working as an agent: it read the Cloudflare docs, wrote the code and tests, ran the app and checked it in a browser. I gave the direction and reviewed the result.

This file has two parts:

1. The prompts given to the coding assistant, in order.
2. The prompts the app itself sends to Workers AI at runtime.

Prompts are reproduced as written. The only edits are removals of personal details (contact details, account names, and notes about my job search), marked `[removed: …]`.

## Part 1: Prompts used to build the project

### 1. The brief

> Build Cloudflare's optional hiring assignment and publish it under my GitHub account.
>
> The assignment, verbatim from Cloudflare:
>
> "We plan to fast track candidates who complete an assignment to build a type of AI-powered application (https://agents.cloudflare.com/) on Cloudflare. An AI-powered application should include the following components:
> - LLM (recommend using Llama 3.3 on Workers AI), or an external LLM of your choice
> - Workflow / coordination (recommend using Workflows, Workers or Durable Objects)
> - User input via chat or voice (recommend using Pages or Realtime)
> - Memory or state
>
> Find additional documentation here: https://developers.cloudflare.com/agents/
> Note: AI-assisted coding is encouraged, but you have to submit prompt history."
>
> Before designing, read the current Cloudflare Agents docs (https://developers.cloudflare.com/agents/ and the Workers AI, Workflows and Durable Objects pages) rather than relying on memory, and open the job posting to check for any submission rules it states. I recall Cloudflare asking that the repository name start with `cf_ai_` and that it contain a `README.md` with run instructions and a `PROMPTS.md` with the AI prompts used; confirm this on the posting or docs, and follow it unless you find it is wrong.
>
> What to build: an original app, not a copy of a Cloudflare template or tutorial. My suggested idea, which fits my real work, is an error triage assistant: the user pastes an error or stack trace into a chat UI; a Workflow fingerprints it (so repeats of the same error are grouped), triages severity and likely cause with the LLM, has a second gatekeeper pass check the first answer before it is shown, and proposes a fix; a Durable Object keeps memory of past errors and conversation per session so the assistant can say "this is the same fingerprint as the one you saw earlier". You may refine or replace the idea if the docs suggest something that shows the four required components more clearly, but keep it small enough to finish and polish. Use TypeScript. Prefer Llama 3.3 on Workers AI as recommended.
>
> Context on the real work this mirrors: I built and run an agent workflow that fingerprints production errors from logs, triages them, and raises fix pull requests, with one model doing the work and a different model gatekeeping each stage, per-step spending caps, and a human who only reviews the proof and approves.
>
> [removed: where to create the folder on my machine, which GitHub account to use, and privacy rules about my contact details]
>
> Deploying needs my own Cloudflare account. Do not create accounts or enter credentials; when you reach that step, ask me to run `wrangler login` and continue.
>
> Prompt history: keep `PROMPTS.md` up to date as you go, recording the prompts actually used to build the project, starting with this brief.
>
> Done means:
> 1. The app runs locally with `wrangler dev` (or the documented equivalent) and you have exercised the chat flow end to end, including the memory behaviour across at least two messages, and looked at it in a browser.
> 2. There are a few tests for the non-LLM logic (for example fingerprinting) and they pass.
> 3. `README.md` explains what it is, the architecture (which Cloudflare product covers each of the four required components), and exact steps to run locally and to deploy.
> 4. `PROMPTS.md` is present and complete.
> 5. The repo is pushed as a public repository with the correct name, with clean commits.
> 6. If I log in to Cloudflare when you ask, it is deployed and the live URL is in the README. If I do not, leave deployment as documented steps and say so.
>
> Finish by reporting the repo URL, the live URL if any, what you verified and how, and anything not done or not verified.

### 2. Follow-up, while the scaffold was being written

> create a proper plan, with state diagram in the repo readme.md

### 3. Follow-up, while the pipeline was being written

> make sure the commits are logical and we commit 1 thing which is logically together
> we have tests
> we have human like readme which human can understand

### Research prompts the assistant issued to itself

The assistant delegated three read-only lookups to sub-agents before and during design. They are prompts too, so they are listed here in summary:

- **Job posting.** Read the posting and quote the optional-assignment section, including any submission rules (repository prefix, required files, deployed link). *Result: the posting only lists the four components and the prompt-history note. The `cf_ai_` prefix, `README.md` and `PROMPTS.md` are not stated there; I kept them anyway.*
- **Agents, Workflows and Workers AI docs.** Report the current API for the `Agent` class (state, SQL, WebSockets, routing), `AgentWorkflow` (starting a run, progress and completion callbacks, calling back into the agent), the wrangler configuration for Durable Objects, Workflows, AI and assets, the Llama 3.3 model id and response shape, and the plain Workflows step and retry API. Say "not documented" rather than guess.
- **Workers AI model catalogue.** Find a second text model from a different family than Llama to act as an independent reviewer, check which models support JSON mode, and check the free daily allowance. *Result: `@cf/openai/gpt-oss-20b` as reviewer. Only Llama 3.3 was on the JSON-mode list, so the app asks for JSON in the prompt and validates the reply itself instead of relying on JSON mode.*

The assistant then checked the docs' claims against the type definitions of the installed `agents` package before writing code.

## Part 2: Prompts the app sends at runtime

All of these live in [src/prompts.ts](src/prompts.ts). The pasted error is always wrapped in `<error>` tags and described as data, so text inside a stack trace is not treated as instructions.

### Triage (Llama 3.3 70B)

System:

```
You are an on-call engineer triaging a production error.
Work only from what the error shows. If the cause cannot be known from the text, say what is missing and lower your confidence instead of inventing details.
Severity guide: critical = data loss, security, or the whole service down; high = a user-facing feature is broken; medium = degraded or intermittent; low = noise, handled, or cosmetic.
Every item in evidence must be findable in the error text.
Reply with one JSON object and nothing else, in this shape:
{
  "severity": "critical" | "high" | "medium" | "low",
  "summary": "one sentence: what broke, in plain words",
  "likelyCause": "the most probable root cause, tied to a specific frame or value in the error",
  "evidence": ["short quotes or facts taken from the error that support the cause"],
  "proposedFix": "a concrete change an engineer could make, with a small code sketch if it helps",
  "confidence": number between 0 and 1
}
```

User: the detected language, error type and top application frames, followed by the raw error inside `<error>` tags.

### Gatekeeper (GPT-OSS 20B)

System:

```
You are a strict reviewer. Another engineer wrote a triage for a production error; you decide whether it is safe to show.
You did not write it and you gain nothing by approving it.
Reject it if any of these hold: the cause is not supported by the error text; an evidence item does not appear in the error; the severity is clearly too high or too low for what the error shows; the fix would not address the stated cause; it states guesses as facts.
Approve it if it is grounded and useful, even when it is not perfect.
Reply with one JSON object and nothing else: {"approved": true | false, "issues": ["specific problem, one per item; empty when approved"], "note": "one sentence for the engineer reading the result"}
```

User: the same error block, followed by the draft triage as JSON.

### Revision (Llama 3.3 70B, only after a rejection, at most once)

The triage conversation is replayed (system, error, the model's own draft), then:

```
A reviewer rejected that triage for these reasons:
- <each issue from the gatekeeper>
Write a corrected triage that fixes every point. Same JSON shape, JSON only.
```

### Follow-up chat (Llama 3.3 70B)

System:

```
You are an error triage assistant in a chat with an engineer.
Below is your memory of the errors triaged in this session. Use it to answer follow-up questions, and refer to errors by their fingerprint in square brackets.
Be brief and concrete. If the engineer wants a new error triaged, ask them to paste the error or stack trace.
If the answer is not in your memory or the conversation, say so.

Session memory:
- [<fingerprint>] <title> | severity <severity> | seen <n>x
  summary: …
  cause: …
  fix: …
```

Followed by the last 12 messages of the conversation.
