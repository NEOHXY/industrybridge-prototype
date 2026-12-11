// embed.experts (#11): fills expert_embeddings through llm().embed (ib:embed).
// Re-embeds only experts whose text changed (fingerprint). The seed loader just
// enqueues: insert into jobs (kind, payload) values ('embed.experts', '{}').
import type { AgentDef } from "./framework.ts";

export const BATCH = 50;

export function expertText(e: any, pubs: string[]): string {
  return [
    e.fields?.length ? `Fields: ${e.fields.join(", ")}` : "",
    [e.title, e.department, e.faculty, e.university].filter(Boolean).join(", "),
    pubs.length ? `Publications: ${pubs.slice(0, 5).join("; ")}` : "",
  ].filter(Boolean).join("\n");
}

export const embedExperts: AgentDef = {
  name: "embed_experts",
  async run(input, ctx) {
    const experts = await ctx.db.select("experts",
      "select=id,title,university,faculty,department,fields,publications(title,citations),expert_embeddings(fingerprint)&hidden=eq.false&order=created_at");
    const todo = experts
      .map((e: any) => {
        const pubs = [...(e.publications ?? [])].sort((a, b) => (b.citations ?? 0) - (a.citations ?? 0)).map((p) => p.title);
        const text = expertText(e, pubs);
        const old = Array.isArray(e.expert_embeddings) ? e.expert_embeddings[0] : e.expert_embeddings;
        return { id: e.id, text, stale: !old || old.fingerprint !== text || input.force === true };
      })
      .filter((e: any) => e.stale && e.text);

    const byModel: Record<string, number> = {};
    for (let i = 0; i < todo.length; i += BATCH) {
      const batch = todo.slice(i, i + BATCH);
      // Expert profiles are public data (OpenAlex), so any provider may embed them.
      const r = await ctx.embed({ texts: batch.map((b: any) => b.text) });
      const other = r.column === "embedding" ? "embedding_bge" : "embedding";
      await ctx.db.insert("expert_embeddings", batch.map((b: any, k: number) => ({
        expert_id: b.id,
        [r.column]: `[${r.vectors[k].join(",")}]`,
        [other]: null,
        model: r.model,
        fingerprint: b.text,
        updated_at: new Date().toISOString(),
      })), { upsertOn: "expert_id" });
      byModel[r.model] = (byModel[r.model] ?? 0) + batch.length;
    }
    return { experts: experts.length, embedded: todo.length, byModel };
  },
};
