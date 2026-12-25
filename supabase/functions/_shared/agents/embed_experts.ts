// embed.experts (#11): fills expert_embeddings through llm().embed (ib:embed).
// Each expert gets one vector per column: Gemini 768 (`embedding`) for public searches and bge-m3 1024 (`embedding_bge`,
// from ILMU, or Cloudflare when ILMU is out) for confidential searches, which never go to Gemini. Before this,
// only Gemini vectors were stored, so every confidential search (a challenge brief) fell back to keywords.
// Re-embeds only experts whose text changed (fingerprint) or that miss a model. The seed loader just
// enqueues: insert into jobs (kind, payload) values ('embed.experts', '{}').
import type { AgentDef } from "./framework.ts";
import { EMBED_CHAIN } from "../llm/config.ts";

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
      "select=id,title,university,faculty,department,fields,publications(title,citations),expert_embeddings(fingerprint,model)&hidden=eq.false&order=created_at");
    const models = (input.models as string[] | undefined) ?? EMBED_CHAIN.map((m) => m.model);
    const chain = EMBED_CHAIN.filter((m) => models.includes(m.model));
    const columns = [...new Set(chain.map((m) => m.column))];
    const todo = experts
      .map((e: any) => {
        const pubs = [...(e.publications ?? [])].sort((a, b) => (b.citations ?? 0) - (a.citations ?? 0)).map((p) => p.title);
        const text = expertText(e, pubs);
        const old = Array.isArray(e.expert_embeddings) ? e.expert_embeddings[0] : e.expert_embeddings;
        const had = String(old?.model ?? "").split(" + ").filter(Boolean);
        const changed = !old || old.fingerprint !== text || input.force === true;
        const missing = columns.filter((c) => changed || !chain.some((m) => m.column === c && had.includes(m.model)));
        return { id: e.id, text, changed, had: changed ? [] : had, missing };
      })
      .filter((e: any) => e.text && e.missing.length);

    const byModel: Record<string, number> = {};
    const errors: string[] = [];
    // one upsert per (batch, set of models needed) so every row in a call has the same keys
    const groups = new Map<string, any[]>();
    for (const t of todo) {
      const k = `${t.changed}|${t.missing.join(",")}`;
      groups.set(k, [...(groups.get(k) ?? []), t]);
    }
    for (const group of groups.values()) {
      for (let i = 0; i < group.length; i += BATCH) {
        const batch = group.slice(i, i + BATCH);
        const cols: Record<string, string[]> = {};
        const done: string[] = [];
        for (const column of batch[0].missing as typeof columns) {
          const models = chain.filter((m) => m.column === column);
          // Expert profiles are public data (OpenAlex), so any provider may embed them.
          try {
            const r = await ctx.embed({ texts: batch.map((b: any) => b.text), models });
            cols[r.column] = r.vectors.map((v) => `[${v.join(",")}]`);
            done.push(r.model);
            byModel[r.model] = (byModel[r.model] ?? 0) + batch.length;
          } catch (e) { errors.push(`${models.map((m) => m.model).join(" / ")}: ${(e as Error).message}`.slice(0, 200)); }
        }
        if (!done.length) continue;
        await ctx.db.insert("expert_embeddings", batch.map((b: any, k: number) => {
          const row: Record<string, unknown> = { expert_id: b.id, fingerprint: b.text, updated_at: new Date().toISOString(),
            model: [...new Set([...b.had, ...done])].join(" + ") };
          for (const m of EMBED_CHAIN) {
            if (cols[m.column]) row[m.column] = cols[m.column][k];
            else if (b.changed) row[m.column] = null;   // the text changed: an old vector would be wrong
          }
          return row;
        }), { upsertOn: "expert_id" });
      }
    }
    if (!Object.keys(byModel).length && errors.length) throw new Error(`no embed model answered: ${errors.join("; ")}`);
    return { experts: experts.length, embedded: todo.length, byModel, ...(errors.length ? { errors } : {}) };
  },
};
