// deno test supabase/functions/tests/   (no keys, no network: fetch is mocked)
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { createLlm } from "../_shared/llm/router.ts";
import { MemoryStore } from "../_shared/llm/store.ts";
import { M } from "../_shared/llm/config.ts";
import { CREW, handlePhoto, isPicture, PHOTO, PhotoError, photoReady, readPhoto, scrub } from "../_shared/photo_brief.ts";
import { Watch, type WatchEvent } from "../_shared/watch.ts";

const NEBIUS: Record<string, string> = { NEBIUS_API_KEY: "nb", NEBIUS_PRIMARY: "on", NEBIUS_ZDR: "on" };
const FREE: Record<string, string> = { GROQ_API_KEY: "k", CF_API_TOKEN: "k", CF_ACCOUNT_ID: "a", GEMINI_API_KEY: "k", OPENROUTER_API_KEY: "k" };
const JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
const SEEN = { usable: true, why_not: "", seen: ["A green circuit board", "Two pins of the chip are joined by solder, serial AB12-3456-XY"], unsure: ["A hairline crack beside the chip"], private_things: true };
const DRAFT = { title: "Solder joins two pins on our boards.", sentences: ["We see solder that joins two pins of a chip.", "It happens on 12% of boards.", "We would like to find these boards before they ship."], questions: ["How many boards a day?", "Call 012-345 6789?"] };

type Say = { look?: unknown; write?: unknown; check?: unknown };
function world(say: Say = {}, env: Record<string, string> = NEBIUS) {
  const seen: { url: string; body: any; who: "look" | "write" | "check" }[] = [], store = new MemoryStore();
  const fetch = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string), sys = body.messages.map((m: any) => m.role === "system" ? m.content : "").join("\n");
    const who = /You look at one photo/.test(sys) ? "look" : /first draft of a problem/.test(sys) ? "write" : "check";
    seen.push({ url, body, who });
    const out = { look: SEEN, write: DRAFT, check: { wrong: [{ n: 2, why: "invented number" }] }, ...say }[who];
    return out === 503 ? new Response("down", { status: 503 }) : Response.json({ choices: [{ message: { content: JSON.stringify(out) } }] });
  }) as unknown as typeof globalThis.fetch;
  return { llm: createLlm({ store, env: (n) => env[n], fetch }), seen, store };
}
const user = (b: any) => b.messages.filter((m: any) => m.role === "user").at(-1).content;

Deno.test("photo: the Looker and the Checker see the photo, the Writer only the notes, all on Nemotron at Nebius", async () => {
  const w = world();
  const r = await readPhoto(w.llm, { image: JPEG, hint: "Found at the end of the line" }, { label: "photo:x" });
  assertEquals(w.seen.map((s) => s.who), ["look", "write", "check"]);
  assert(w.seen.every((s) => s.body.model === M.nbSuper.model && s.url.startsWith("https://api.tokenfactory.nebius.com/v1/")));
  assertEquals(w.seen.map((s) => JSON.stringify(s.body).includes(JPEG)), [true, false, true]);
  assert(w.seen.every((s) => JSON.stringify(user(s.body)).includes("Found at the end of the line")));
  assertEquals(r.sentences, [DRAFT.sentences[0], DRAFT.sentences[2]]);      // the invented number is gone
  assertEquals([r.title, r.checked, r.removed, r.private_things], ["Solder joins two pins on our boards", true, 1, true]);
  assert(w.store.calls.every((c) => c.agent === "photo:x"));
});

Deno.test("photo: serial numbers, phone numbers and addresses never come back", async () => {
  const w = world(), parts: any[] = [];
  const r = await readPhoto(w.llm, { image: JPEG, hint: "mail me at boss@factory.example" }, { emit: (p) => parts.push(p) });
  const all = JSON.stringify([r, parts, w.seen.slice(1).map((s) => s.body)]);
  assert(!/AB12|3456|345 6789|boss@/.test(all), all);
  assertEquals(scrub("Line 3, about 12 boards, SMT-2 machine"), "Line 3, about 12 boards, SMT-2 machine");
});

Deno.test("photo: a picture without a work problem stops after the first look", async () => {
  const w = world({ look: { usable: false, why_not: "It is a cat.", seen: ["A cat"], unsure: [], private_things: false } });
  await assertRejects(() => readPhoto(w.llm, { image: JPEG }), PhotoError, "does not show a problem");
  assertEquals(w.seen.length, 1);
});

Deno.test("photo: without the Checker's answer the draft stays, marked as not checked; when nothing holds, the plain notes", async () => {
  const r = await readPhoto(world({ check: 503 }).llm, { image: JPEG });
  assertEquals([r.checked, r.removed, r.sentences.length], [false, 0, 3]);
  const none = await readPhoto(world({ check: { wrong: [0, 1, 2, 3, 9].map((n) => ({ n, why: "x" })) } }).llm, { image: JPEG });
  assertEquals([none.title, none.removed, none.sentences[0]], ["A green circuit board", 4, "A green circuit board."]);
  const title = await readPhoto(world({ check: { wrong: [{ n: 0, why: "x" }] } }).llm, { image: JPEG });
  assertEquals([title.title, title.sentences.length], ["Solder that joins two pins of a chip", 3]);   // a new one from the first line that holds
});

Deno.test("photo: nobody reads any more, so the next agent does not start", async () => {
  const w = world(); let gone = false;
  await assertRejects(() => readPhoto(w.llm, { image: JPEG }, { emit: () => { gone = true; }, gone: () => gone }), PhotoError);
  assertEquals(w.seen.map((s) => s.who), ["look"]);
});

Deno.test("photo: a company's photo only goes to providers that do not train on it", async () => {
  const noZdr = world({}, { ...NEBIUS, NEBIUS_ZDR: "", ...FREE });
  await readPhoto(noZdr.llm, { image: JPEG });
  assert(noZdr.seen.every((s) => !/nebius|googleapis|openrouter/.test(s.url)));
  assertEquals(noZdr.seen[0].body.model, M.cfGemma.model);
  assert(photoReady((n) => NEBIUS[n]) && photoReady((n) => FREE[n]));
  assert(!photoReady((n) => ({ GEMINI_API_KEY: "k", OPENROUTER_API_KEY: "k" } as Record<string, string>)[n]));
  assert(!photoReady((n) => ({ ...NEBIUS, NEBIUS_ZDR: "" })[n]));
});

Deno.test("photo: the lines on the panel say what each agent does, and nothing about the photo", async () => {
  const lines: WatchEvent[] = [], watch = new Watch((e) => { lines.push(...e); return Promise.resolve([]); }, CREW);
  await readPhoto(world().llm, { image: JPEG, hint: "secret hint" }, { watch });
  await watch.flush();
  assertEquals(lines.filter((e) => e.kind === "model" && e.state === "done").map((e) => [e.agent, e.text]), [["looker", "Wrote down 2 things it can see"], ["writer", "Wrote 3 sentences and 2 questions"], ["checker", "Struck out 1 of 4 lines"]]);
  assert(!/solder|circuit|secret/i.test(JSON.stringify(lines)));
});

// ---------- the door ----------
const post = (body: unknown, headers: Record<string, string> = {}) => new Request("https://x.supabase.co/functions/v1/photo-brief", { method: "POST", headers: { "content-type": "application/json", origin: "https://moyu0717.github.io", "x-forwarded-for": "1.2.3.4", ...headers }, body: JSON.stringify(body) });
const door = (o: { say?: Say; env?: Record<string, string>; counts?: Record<string, number> } = {}) => {
  const w = world(o.say, o.env), asked: string[] = [];
  return { ...w, asked, d: { env: (n: string) => (o.env ?? NEBIUS)[n], llm: w.llm, count: (label: string, _s: string, prefix: boolean) => { asked.push(label); return Promise.resolve(o.counts?.[prefix ? "all" : "one"] ?? 0); } } };
};
const parts = async (r: Response) => (await r.text()).trim().split("\n").map((l) => JSON.parse(l));

Deno.test("photo door: one JSON per line, from the first look to the result", async () => {
  const r = await handlePhoto(post({ image: JPEG, hint: "x" }), door().d);
  assertEquals([r.status, r.headers.get("content-type"), r.headers.get("access-control-allow-origin")], [200, "application/x-ndjson", "https://moyu0717.github.io"]);
  const got = await parts(r), kinds = got.map((p) => Object.keys(p)[0]);
  assertEquals(kinds.filter((k) => k !== "lines"), ["seen", "draft", "result"]);
  assertEquals(kinds.at(-1), "result");
  assert(kinds.indexOf("lines") < kinds.indexOf("seen"));
});

Deno.test("photo door: is it ready, and what it refuses", async () => {
  const get = (env: Record<string, string>) => handlePhoto(new Request("https://x/photo-brief"), door({ env }).d).then((r) => r.json());
  assertEquals([await get(NEBIUS), await get({})], [{ ready: true }, { ready: false }]);
  assertEquals((await handlePhoto(post({ image: JPEG }), door({ env: {} }).d)).status, 503);
  for (const image of [undefined, "https://example.com/a.jpg", "data:image/svg+xml;base64,PHN2Zz4=", "data:image/jpeg;base64,PHN2Zz4=", "data:image/jpeg;base64,/9j/<script>", "data:image/jpeg;base64,/9j/" + "A".repeat(PHOTO.maxChars)]) {
    const x = door(); assertEquals((await handlePhoto(post({ image }), x.d)).status, 400); assertEquals(x.seen.length, 0);
  }
  assert(isPicture("data:image/png;base64,iVBORw0KGgo=") && isPicture("data:image/webp;base64,UklGRgAA"));
  const many = door({ counts: { one: PHOTO.perVisitorDay } });
  assertEquals([(await handlePhoto(post({ image: JPEG }), many.d)).status, many.seen.length], [429, 0]);
  assert(/^photo:[0-9a-f]{12}$/.test(many.asked[0]));
  assertEquals((await handlePhoto(post({ image: JPEG }), door({ counts: { all: PHOTO.allDay } }).d)).status, 429);
  assertEquals((await handlePhoto(post({ image: JPEG }, { origin: "https://elsewhere.example" }), door().d)).headers.get("access-control-allow-origin"), null);
});

Deno.test("photo door: busy models give a sentence, not a stack", async () => {
  const got = await parts(await handlePhoto(post({ image: JPEG }), door({ say: { look: 503 } }).d));
  assert(/busy right now/.test(got.at(-1).error));
  const cat = await parts(await handlePhoto(post({ image: JPEG }), door({ say: { look: { ...SEEN, usable: false } } }).d));
  assert(/does not show a problem/.test(cat.at(-1).error));
});
