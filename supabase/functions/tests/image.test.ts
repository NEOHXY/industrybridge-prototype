// image() and vision input: no keys, no network (fetch is mocked).
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { createImage, IMAGE_MODELS, PHOENIX_PER_DAY } from "../_shared/llm/image.ts";
import { createLlm } from "../_shared/llm/router.ts";
import { MemoryStore } from "../_shared/llm/store.ts";

const env = (n: string) => ({ CF_API_TOKEN: "t", CF_ACCOUNT_ID: "acc", GEMINI_API_KEY: "g" } as Record<string, string>)[n];
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, ...new Array(200).fill(1)]);
const b64 = btoa(String.fromCharCode(...PNG));

function cf(plan: Record<string, "json" | "bin" | number>, seen: { url: string; init: RequestInit }[] = []) {
  return (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    const model = Object.values(IMAGE_MODELS).find((m) => url.endsWith(m.model))!.model;
    const r = plan[model] ?? "json";
    if (typeof r === "number") return new Response("err", { status: r });
    if (r === "bin") return new Response(PNG, { headers: { "content-type": "image/jpeg" } });
    return Response.json({ result: { image: b64 } });
  }) as unknown as typeof fetch;
}

Deno.test("image: FLUX.2 klein draft is sent as multipart; base64 JSON reply is decoded", async () => {
  const seen: any[] = [];
  const image = createImage({ store: new MemoryStore(), env, fetch: cf({}, seen) });
  const r = await image({ quality: "draft", prompt: "poster", seed: 3 });
  assertEquals(r.model, IMAGE_MODELS.flux2klein.model);
  assert(seen[0].init.body instanceof FormData);
  assertEquals((seen[0].init.body as FormData).get("seed"), "3");
  assert(seen[0].url.includes("/accounts/acc/ai/run/@cf/black-forest-labs/flux-2-klein-4b"));
  assertEquals(r.mime, "image/png");
  assertEquals(r.bytes.length, PNG.length);
});

Deno.test("image: Phoenix final returns binary; failure falls back to klein and is logged", async () => {
  const store = new MemoryStore();
  let image = createImage({ store, env, fetch: cf({ [IMAGE_MODELS.phoenix.model]: "bin" }) });
  let r = await image({ quality: "final", prompt: "p" });
  assertEquals([r.model, r.fallback, r.mime], [IMAGE_MODELS.phoenix.model, false, "image/jpeg"]);

  image = createImage({ store, env, fetch: cf({ [IMAGE_MODELS.phoenix.model]: 500 }) });
  r = await image({ quality: "final", prompt: "p" });
  assertEquals([r.model, r.fallback], [IMAGE_MODELS.flux2klein.model, true]);
  assertEquals(store.calls.filter((c) => c.job_class === "ib:image").length, 3);
});

Deno.test("image: Phoenix is skipped after its daily cap", async () => {
  const store = new MemoryStore();
  for (let i = 0; i < PHOENIX_PER_DAY; i++) {
    await store.logCall({ job_class: "ib:image", provider: "cloudflare", model: IMAGE_MODELS.phoenix.model, ms: 1, cached: false, fallback: false, attempt: 1, status: 200 });
  }
  const r = await createImage({ store, env, fetch: cf({}) })({ quality: "final", prompt: "p" });
  assertEquals(r.attempts[0].reason, "Phoenix daily cap");
  assertEquals(r.model, IMAGE_MODELS.flux2klein.model);
});

Deno.test("image: every model down throws", async () => {
  const image = createImage({ store: new MemoryStore(), env, fetch: cf({ [IMAGE_MODELS.flux2klein.model]: 503, [IMAGE_MODELS.flux1schnell.model]: 503 }) });
  await assertRejects(() => image({ quality: "draft", prompt: "p" }));
});

Deno.test("vision: images go in the user message as image_url parts", async () => {
  const seen: any[] = [];
  const f = (async (_url: string, init: RequestInit) => {
    seen.push(JSON.parse(init.body as string));
    return Response.json({ choices: [{ message: { content: "HACK MELAKA" } }] });
  }) as unknown as typeof fetch;
  const llm = createLlm({ store: new MemoryStore(), env, fetch: f });
  const r = await llm({ jobClass: "ib:vision", prompt: "read it", images: ["data:image/png;base64,AAA"] });
  assertEquals(r.text, "HACK MELAKA");
  const user = seen[0].messages.at(-1);
  assertEquals(user.content[0], { type: "text", text: "read it" });
  assertEquals(user.content[1], { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } });
});
