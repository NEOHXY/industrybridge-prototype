// job kind -> agent. Real agents (scoper, matchmaker, jury…) are added by #15 and #16.
import type { AgentDef } from "./framework.ts";
import { embedExperts } from "./embed_experts.ts";
import { juryPanel } from "./jury.ts";
import { programDesigner } from "./program_designer.ts";
import { posterDesigner } from "./poster.ts";
import { BRIDGE_AGENTS } from "./bridge.ts";
import { teamBuilder } from "./team_builder.ts";
import { AUDITOR_AGENTS } from "./auditor.ts";
import { NEGOTIATION_AGENTS } from "./negotiation.ts";
import { JIRA_AGENTS } from "./jira_notify.ts";
import { partnerHunt } from "./partner_hunt.ts";
import { fundingWriter } from "./funding.ts";
import { eventScout } from "./event_scout.ts";

export const dummyEcho: AgentDef = {
  name: "dummy_echo",
  async run(input, ctx) {
    const r = await ctx.llm({
      jobClass: (input.job_class as any) ?? "ib:fast",
      system: "You are a test agent. Answer in one short sentence.",
      prompt: String(input.text ?? "Say hello."),
      schema: { type: "object", required: ["reply"], properties: { reply: { type: "string" } } },
      maxTokens: 200,
    });
    return { reply: (r.json as any).reply, provider: r.provider, model: r.model, fallback: r.fallback };
  },
};

export const AGENTS: Record<string, AgentDef> = {
  "dummy.echo": dummyEcho,
  "embed.experts": embedExperts,
  "jury.panel": juryPanel,
  "program.design": programDesigner,
  "poster.design": posterDesigner,
  ...BRIDGE_AGENTS,
  "hall.teams": teamBuilder,
  ...NEGOTIATION_AGENTS,
  ...AUDITOR_AGENTS,
  ...JIRA_AGENTS,
  "partner.hunt": partnerHunt,
  "funding.draft": fundingWriter,
  "events.scout": eventScout,
};
