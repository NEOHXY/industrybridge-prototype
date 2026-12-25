// Event Scout: only what the page proves becomes a program, and it always waits for an admin.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { type AgentContext } from "../_shared/agents/framework.ts";
import { AGENTS } from "../_shared/agents/registry.ts";
import { checkEvent, eventScout, normalUrl, provenDate, provenPrize, provenTeam, scoutQueries } from "../_shared/agents/event_scout.ts";

const PAGE = "Kampung Code Cup 2031\nOrganised by Demo University Club\nA hackathon for university students in Melaka.\nRegistration closes 5 March 2031. The event runs on 12–13 March 2031 at Dewan Demo.\nTotal prize pool of RM 10,000. Teams of 2 to 4 students.\nHari akhir: 5 Mac 2031";
const SAID = { one_competition: "yes", name: "Kampung Code Cup 2031", organiser: "Demo University Club", kind: "hackathon", theme: "Coding", about: "Students build an app for a village shop.", students_can_join: "yes", in_malaysia_or_online: "yes",
  format: "physical", place: "Melaka", registration_closes: { date: "2031-03-05", quote: "Registration closes 5 March 2031" }, starts: { date: "2031-03-12", quote: "12–13 March 2031" }, ends: { date: "2031-03-13", quote: "12–13 March 2031" },
  prize: { rm: 10000, quote: "Total prize pool of RM 10,000" }, team: { min: 2, max: 4, quote: "Teams of 2 to 4 students" } };

Deno.test("a date needs its own words on the page", () => {
  assertEquals(provenDate("2031-03-05", "Registration closes 5 March 2031", PAGE), "2031-03-05");
  assertEquals(provenDate("2031-03-05", "Hari akhir: 5 Mac 2031", PAGE), "2031-03-05", "Malay");
  assertEquals(provenDate("2031-03-12", "12–13 March", PAGE), "2031-03-12", "the year stands elsewhere on the page");
  assertEquals(provenDate("2031-03-06", "Registration closes 5 March 2031", PAGE), null, "another day");
  assertEquals(provenDate("2030-03-05", "Registration closes 5 March 2031", PAGE), null, "another year");
  assertEquals(provenDate("2031-04-05", "Registration closes 5 March 2031", PAGE), null, "another month");
  assertEquals(provenDate("2031-03-05", "Sign up before 5 March 2031", PAGE), null, "not on the page");
  assertEquals(provenDate("2031-02-31", "31 Feb 2031", "31 Feb 2031"), null, "no such day");
  assertEquals(provenDate("2031-03-05", "05/03/2031", "until 05/03/2031"), "2031-03-05");
  assertEquals(provenDate("soon", "", PAGE), null);
});
Deno.test("prize and team size need theirs too", () => {
  assertEquals(provenPrize(10000, "prize pool of RM 10,000", PAGE), 10000);
  assertEquals(provenPrize(10000, "RM10k in prizes", "Win RM10k in prizes"), 10000);
  assertEquals(provenPrize(50000, "prize pool of RM 10,000", PAGE), null);
  assertEquals(provenPrize(5000, "USD 5,000 in prizes", "USD 5,000 in prizes"), null);
  assertEquals(provenTeam(2, 4, "Teams of 2 to 4 students", PAGE), [2, 4]);
  assertEquals(provenTeam(1, 5, "Teams of 2 to 4 students", PAGE), null);
  assertEquals(provenTeam(1, 8, "Team size up to 8", "Team size up to 8"), null);
});
Deno.test("what is not a find, and what is kept of one", () => {
  const r = (over: Record<string, unknown>, today = "2031-01-01") => checkEvent({ ...SAID, ...over }, PAGE, today);
  const good = r({});
  assert(!("reason" in good));
  assertEquals([good.host_org, good.deadline_registration, good.ends_on, good.prize_pool_rm, good.min_team_size, good.max_team_size, good.venue], ["Demo University Club", "2031-03-05", "2031-03-13", 10000, 2, 4, "Melaka"]);
  for (const over of [{ one_competition: "no" }, { one_competition: "unclear" }, { students_can_join: "no" }, { in_malaysia_or_online: "no" }, { name: "Another Cup" }]) assert("reason" in r(over), JSON.stringify(over));
  assert("reason" in r({}, "2031-03-10"), "registration has closed"); assert("reason" in r({}, "2031-04-01"), "over");
  const bare = r({ registration_closes: undefined, starts: undefined, ends: { date: "2031-09-09", quote: "9 September 2031" } });
  assert("reason" in bare && !bare.final, "no proven date: looked at again another day");
  const odd = r({ organiser: "Ministry of Everything", about: "<img src=x onerror=alert(1)> build", prize: { rm: 99, quote: "RM 99" } });
  assert(!("reason" in odd) && odd.host_org === null && odd.prize_pool_rm === null && !/[<>]/.test(odd.description));
});
Deno.test("addresses and search words", () => {
  assertEquals(normalUrl("https://www.Demo.org/cup/?utm_source=x"), "demo.org/cup"); assertEquals(normalUrl("http://demo.org/cup"), "demo.org/cup"); assertEquals(normalUrl("https://demo.org/e?id=7&ref=a"), "demo.org/e?id=7"); assertEquals(normalUrl("http://10.0.0.1/a"), null);
  const twelve = Array.from({ length: 12 }, (_, i) => scoutQueries(new Date(Date.UTC(2031, 0, 2 + i)))).flat();
  assertEquals(new Set(twelve).size, 36, "no phrase comes back within twelve days");
});

function world(o: { pages: Record<string, string>; said?: (url: string) => unknown; items?: string[]; programs?: { name: string; source_url: string | null }[]; down?: boolean }) {
  // deno-lint-ignore no-explicit-any
  const rows: Record<string, any[]> = { programs: [], scraped_items: [] }, runs: any[] = [], prompts: string[] = [];
  const ctx = {
    db: {
      select: (t: string) => Promise.resolve(t === "programs" ? o.programs ?? [] : t === "scraped_items" ? (o.items ?? []).map((u) => ({ url_normalised: u })) : [{ id: "src1", url: "https://demo.org/events", label: null }]),
      // deno-lint-ignore no-explicit-any
      insert: (t: string, r: any[]) => { const out = r.map((x) => ({ id: `${t}${rows[t].length + 1}`, ...x })); rows[t].push(...out); return Promise.resolve(out); },
      update: (_t: string, _f: string, patch: unknown) => { runs.push(patch); return Promise.resolve(); },
    },
    web: {
      search: () => o.down ? Promise.reject(new Error("Web search is busy.")) : Promise.resolve({ provider: "", model: "", companies: [], results: Object.keys(o.pages).map((url) => ({ title: "Hackathon", url, site: new URL(url).hostname, ticket: "t" })) }),
      read: ({ url }: { url: string }) => Promise.resolve({ url, site: "", title: "", text: o.pages[url].padEnd(400, " .") }),
    },
    llm: (r: { prompt: string }) => { prompts.push(r.prompt); return Promise.resolve({ json: (o.said ?? (() => SAID))(r.prompt.match(/url="([^"]*)"/)![1]) }); },
  } as unknown as AgentContext;
  return { rows, runs, prompts, run: () => eventScout.run({ run_id: "r1" }, ctx) };
}
Deno.test("a run: pending programs, never published, never twice", async () => {
  assertEquals(AGENTS["events.scout"], eventScout);
  const w = world({ pages: { "https://demo.org/cup": PAGE, "https://other.org/cup": PAGE, "https://known.org/a": PAGE, "https://facebook.com/cup": PAGE, "https://list.org/all": PAGE }, items: ["known.org/a"],
    said: (u) => u.includes("list.org") ? { ...SAID, one_competition: "no" } : SAID });
  await w.run();
  assertEquals(w.rows.programs.map((p) => [p.review_status, p.source_url]), [["pending", "https://demo.org/cup"]]);
  assertEquals(w.rows.scraped_items.map((i) => i.status), ["review", "duplicate", "rejected"]);
  assertEquals([w.rows.scraped_items[0].source_id, w.rows.scraped_items[0].program_id], ["src1", "programs1"]);
  assertEquals(w.prompts.length, 3, "known pages and social media are not read");
  assertEquals([w.runs.at(-1).added, w.runs.at(-1).error], [1, null]);
});
Deno.test("already on our list; and a search that is down ends the run with a reason", async () => {
  const w = world({ pages: { "https://demo.org/cup": PAGE }, programs: [{ name: "The Kampung Code Cup", source_url: null }] });
  await w.run(); assertEquals(w.rows.programs.length, 0);
  const d = world({ pages: {}, down: true });
  let said = ""; try { await d.run(); } catch (e) { said = (e as Error).message; }
  assert(/busy/.test(said) && /busy/.test(d.runs.at(-1).error) && d.runs.at(-1).finished_at);
});
