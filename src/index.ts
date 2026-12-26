import { routeAgentRequest } from "agents";

export { TriageAgent } from "./agent";
export { TriageWorkflow } from "./workflow";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // /agents/triage-agent/<session-id> goes to that session's Durable Object.
    // Everything else is the static chat UI, served from ./public by Workers assets.
    return (await routeAgentRequest(request, env)) ?? new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
