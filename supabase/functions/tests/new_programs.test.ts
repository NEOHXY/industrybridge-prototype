// The "new competitions" email. deno test supabase/functions/tests/new_programs.test.ts
import { newProgramsEmail, type Program } from "../_shared/new_programs.ts";

const assert = (c: unknown, m: string) => { if (!c) throw new Error(m); };
const P: Program = { id: "11111111-1111-4111-8111-111111111111", code: "P012", name: "Smart Pallet Cup", host_org: "Lumi Foods", theme: "IoT",
  format: "physical", deadline_registration: "2027-01-31", prize_pool_rm: 5000 };
const SITE = "https://example.org/app/";

Deno.test("one competition: its name is the subject, with the facts and a link that opens it", () => {
  const m = newProgramsEmail({ full_name: "Aina Sofea", programs: [P] }, SITE);
  assert(m.subject === "New competition: Smart Pallet Cup", m.subject);
  assert(m.text.includes("Hi Aina,") && m.text.includes("Lumi Foods · In person · RM 5,000 in prizes · register by 31 Jan 2027"), m.text);
  assert(m.text.includes("https://example.org/app/index.html#p-p012") && m.html.includes("index.html#p-p012"), "link");
  assert(/account menu/.test(m.text) && /account menu/.test(m.html), "how to stop the emails");
});
Deno.test("several competitions, missing facts, no name, no code", () => {
  const m = newProgramsEmail({ full_name: null, programs: [P, { ...P, code: null, name: "Open Cup", host_org: null, format: null, deadline_registration: null, prize_pool_rm: null }] }, SITE);
  assert(m.subject === "2 new competitions on IndustryBridge", m.subject);
  assert(!m.text.startsWith("Hi") && !/null|undefined/.test(m.text + m.html), "no holes");
  assert(m.text.includes("#p-11111111-1111-4111-8111-111111111111"), "a program without a code opens by its id");
});
Deno.test("names from the database cannot put HTML in the email", () => {
  const m = newProgramsEmail({ full_name: "<b>x</b> y", programs: [{ ...P, name: "<img src=x onerror=1>" }] }, SITE);
  assert(!m.html.includes("<img") && !m.html.includes("<b>x"), m.html);
});
