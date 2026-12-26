/**
 * The triage run as a Cloudflare Workflow. Each stage is a durable step: if a
 * model call fails or the Worker is evicted mid-run, the Workflow resumes
 * from the last finished step instead of paying for earlier ones again.
 */
import { AgentWorkflow, type AgentWorkflowEvent, type AgentWorkflowStep } from "agents/workflows";
import type { WorkflowStepConfig } from "cloudflare:workers";
import type { TriageAgent, TriageParams } from "./agent";
import { fingerprint } from "./fingerprint";
import { makeLlm, pipelineConfig } from "./models";
import { runTriagePipeline, type Stage, type TriageOutcome } from "./triage";

export type TriageProgress = {
  stage: "fingerprint" | "recall" | Stage | "remember";
  status: "running" | "complete";
  detail?: string;
};

/** Malformed model output throws inside the step, so it is retried here. */
const MODEL_STEP: WorkflowStepConfig = {
  retries: { limit: 2, delay: "2 seconds", backoff: "exponential" },
  timeout: "1 minute",
};

export class TriageWorkflow extends AgentWorkflow<TriageAgent, TriageParams, TriageProgress, Env> {
  async run(event: AgentWorkflowEvent<TriageParams>, step: AgentWorkflowStep): Promise<void> {
    const { runId, text, retriage } = event.payload;

    await this.reportProgress({ stage: "fingerprint", status: "running" });
    const fp = await step.do("fingerprint", () => fingerprint(text));
    await this.reportProgress({ stage: "fingerprint", status: "complete", detail: fp.id });

    await this.reportProgress({ stage: "recall", status: "running" });
    const remembered = await step.do("recall", async () => this.agent.recall(fp.id));
    await this.reportProgress({
      stage: "recall",
      status: "complete",
      detail: remembered ? `seen ${remembered.count}x before` : "new",
    });

    // A fingerprint that already has a verdict costs no model calls.
    const fromMemory = remembered !== null && !retriage;
    let outcome: TriageOutcome;
    if (fromMemory) {
      outcome = remembered.outcome as TriageOutcome;
    } else {
      outcome = await runTriagePipeline(text, fp, makeLlm(this.env), pipelineConfig(this.env), async (stage, fn) => {
        await this.reportProgress({ stage, status: "running" });
        const result = await step.do(stage, MODEL_STEP, fn as () => Promise<never>);
        await this.reportProgress({ stage, status: "complete" });
        return result;
      });
    }

    await step.do("remember", async () => {
      await this.agent.remember(runId, text, fp, outcome, fromMemory);
    });
    await step.reportComplete({ fingerprint: fp.id });
  }
}
