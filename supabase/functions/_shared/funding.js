// IndustryBridge · funding rules (PLAN.md 8.10): which Malaysian government money a project can apply for, and how much.
// Plain JS, because three places use the same file: the page (funding.js of the site), the Funding Writer on the server
// (agents/funding.ts) and the tests. Code decides here, never a model. Every scheme names its official page; all of them
// were read on the day in CHECKED. A rule that the official text leaves open gives "check first", never a yes.

export const CHECKED = "2026-12-23";
/** After this many days the page says that the rules may be old. */
export const OLD_AFTER = 120;

/** The form. `lo`: the lowest yearly sales in the band, in RM. */
export const SALES = [
  { id: "s1", lo: 0, label: "Below RM 100,000" },
  { id: "s2", lo: 100000, label: "RM 100,000 to 300,000" },
  { id: "s3", lo: 300000, label: "RM 300,000 to 3 million" },
  { id: "s4", lo: 3000000, label: "RM 3 to 15 million" },
  { id: "s5", lo: 15000000, label: "RM 15 to 20 million" },
  { id: "s6", lo: 20000001, label: "RM 20 to 50 million" },
  { id: "s7", lo: 50000001, label: "RM 50 to 500 million" },
  { id: "s8", lo: 500000001, label: "Above RM 500 million" },
];
export const SECTORS = [{ id: "manufacturing", label: "Manufacturing" }, { id: "services", label: "Services and other" }];
/** How far the solution is, in words a factory uses; `trl` is what the schemes ask for. */
export const STAGES = [
  { id: "idea", trl: 2, label: "Only an idea so far" },
  { id: "lab", trl: 4, label: "Works in a lab" },
  { id: "trial", trl: 6, label: "Tested on real parts or real data" },
  { id: "plant", trl: 7, label: "Already runs in a real plant" },
  { id: "unknown", trl: null, label: "I don't know" },
];
const byId = (list, id) => list.find((x) => x.id === id) || null;

/** Only the known answers, or null. The database does the same check (save_funding_facts). */
export function cleanFacts(f) {
  if (!f || !byId(SALES, f.sales) || !byId(SECTORS, f.sector) || !byId(STAGES, f.stage)) return null;
  const n = (v, max) => { const x = Math.round(Number(v)); return v !== "" && v != null && Number.isFinite(x) && x >= 0 && x <= max ? x : null; };
  const staff = n(f.staff, 1000000), years = n(f.years, 300);
  if (staff == null || years == null) return null;
  return { sector: f.sector, sales: f.sales, stage: f.stage, staff, years, malaysian: !!f.malaysian, big_group: !!f.big_group, product: !!f.product,
    other_grant: !!f.other_grant, kwh: n(f.kwh, 1e9) };
}

const SIZES = ["micro", "small", "medium", "large"];
/** SME Corp's definition (March 2024): sales or people, and the smaller size counts. A firm of a large group is large. */
export function companySize(f) {
  if (f.big_group) return "large";
  const make = f.sector === "manufacturing", lo = byId(SALES, f.sales).lo;
  const sales = lo < 300000 ? 0 : make ? (lo < 15000000 ? 1 : lo <= 50000000 ? 2 : 3) : (lo < 3000000 ? 1 : lo <= 20000000 ? 2 : 3);
  const staff = f.staff < 5 ? 0 : make ? (f.staff < 75 ? 1 : f.staff <= 200 ? 2 : 3) : (f.staff < 30 ? 1 : f.staff <= 75 ? 2 : 3);
  return SIZES[Math.min(sales, staff)];
}

/** What the problem is about, from the words of the brief and the problem. true, false, or null for "could be". */
export function topicsOf(brief, challenge) {
  const b = brief || {}, c = challenge || {}, list = (a) => (Array.isArray(a) ? a : []).join(", ");
  const t = [c.title, c.problem_text, b.brief_summary, b.domain, list(b.keywords), list(b.skills), list(b.deliverables)].filter(Boolean).join(" . ").toLowerCase();
  const has = (re) => re.test(t);
  const chip = has(/\bchips?\b/) && !has(/\b(snacks?|potato\w*|banana|cassava|tapioca|crisps?|food|frying|wood\w*|paint\w*|swarf|cnc|machining)\b/);
  const chips = has(/\b(semi-?conductors?|wafers?|integrated circuits?|ic (packag\w+|design|test\w*|substrate\w*)|photonics?|lead ?frames?|die attach\w*|wire bond\w*|osat|chip packag\w+|microchips?)\b/)
    || (chip && has(/\b(laser[- ]?(mark|etch)\w*|lot codes?|package material|final test|test handler)\b/)) ? true
    : chip || has(/\b(pcbs?|pcba|smt|solder\w*|printed circuit|electronics?)\b/) ? null : false;
  return {
    chips,
    energy: has(/\b(electricity|kwh|energy (use|usage|bills?|costs?|consumption|audits?|sav\w+|efficien\w+)|power (consumption|bills?)|compressed air|chillers?|boilers?|steam leaks?)\b/),
    automation: has(/automat|robot|\bvision\b|inspect|sensor|\ba\.?i\b|machine learning|deep learning|\biot\b|conveyor|packing machine|smart factory|real-?time/),
    software: has(/software|\bapps?\b|algorithm|\ba\.?i\b|machine learning|deep learning|computer vision|dashboard|chatbot/),
  };
}

const rm = (n) => "RM " + Math.round(n).toLocaleString("en-US");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const dayText = (iso) => { const [y, m, d] = String(iso).slice(0, 10).split("-").map(Number); return `${d} ${MONTHS[m - 1]} ${y}`; };
/** Today in Malaysia, as 2026-12-23: the rounds open and close on Malaysian days. */
export const todayMY = (now = Date.now()) => new Date(now + 8 * 3600e3).toISOString().slice(0, 10);
const daysTo = (iso, today) => Math.round((Date.parse(iso) - Date.parse(today)) / 864e5);

// One rule: yes is why it fits, no is why it does not, ask is what to find out. `cond` null = the form cannot tell.
const rule = (cond, yes, no, ask) => cond ? { ok: true, text: yes } : cond === null ? { ok: null, text: ask } : { ok: false, text: no };
const trlAtLeast = (x, n) => x.trl == null ? null : x.trl >= n;
const PICKED_COMPANY = "You picked a solution company.", PICKED_EXPERT = "You picked a university expert.";
const noOther = (x) => rule(!x.facts.other_grant, "No other grant pays for this project.", "Another government grant already pays for this project.");

/**
 * kind      grant (money back) or tax (a bigger deduction)
 * rounds    [first day, last day]; without rounds `state` says how it stands
 * rules     x -> [{ ok, text }]; x: { facts, size, trl, solver: { type, cost, weeks }, topics, cost }
 * money     x -> { grant, own, note } or { note }
 * todo      what nobody here can check: the company asks before it applies
 */
export const SCHEMES = [
  {
    id: "pprn", name: "PPRN 2.0", agency: "Ministry of Higher Education", kind: "grant", route: "research", draft: true,
    pays: "Pays a part of the work of a university researcher who improves your product or process.",
    url: "https://epprn.mohe.gov.my/guidelines/guideline.2025.01.pdf", apply: "https://epprn.mohe.gov.my/", applyText: "ePPRN",
    rounds: [["2025-12-22", "2026-01-19"], ["2026-04-01", "2026-04-30"]],
    waiting: "The next round is not announced. In 2026 the rounds were in January and April.",
    share: { micro: [0.9, 50000, 39], small: [0.7, 150000, 52], medium: [0.5, 250000, 52], large: [0.3, 350000, 52] },
    rules(x) {
      const weeks = this.share[x.size][2];
      return [
        rule(x.solver.type === "expert", "A university researcher does the work.", `It pays university researchers. ${PICKED_COMPANY}`),
        rule(x.facts.malaysian, "Your company is at least 51% Malaysian.", "Your company must be at least 51% Malaysian."),
        rule(x.facts.years >= 1, "You have operated for more than a year.", "Your company must have operated for at least one year."),
        rule(x.facts.product, "You improve a product or service that is already on sale.", "The product or service must have been on sale for at least a year."),
        rule(x.facts.sales !== "s1", "Your yearly sales are above RM 100,000.", "Yearly sales must be above RM 100,000."),
        noOther(x),
        rule(trlAtLeast(x, 6), "The solution was already tested on real parts or data (TRL 6).", "The solution must be at TRL 6 or higher: tested on real parts or data, not only in a lab.",
          "It must be at TRL 6 or higher: tested on real parts or data. Ask the expert how far it is."),
        rule(x.solver.weeks ? (x.solver.weeks <= weeks ? true : null) : null, `${x.solver.weeks} weeks is inside the limit.`, "",
          x.solver.weeks ? `The project may take at most ${weeks} weeks for a ${x.size} company. This bid says ${x.solver.weeks}.` : `The project may take at most ${weeks} weeks for a ${x.size} company.`),
      ];
    },
    money(x) { const [part, cap] = this.share[x.size], grant = Math.min(x.cost * part, cap);
      return { grant, own: x.cost - grant, note: `PPRN pays ${part * 100}% for a ${x.size} company, at most ${rm(cap)}. Only 20% comes at the start.` }; },
    todo: ["Ask the researcher: Malaysian, permanent or full-time contract, at least two years of service, and no other PPRN project running.",
      "The university's project office (PPP) sends the application through ePPRN. You fill in the company's part.",
      "The result cannot be sold on for two years."],
  },
  {
    id: "crest", name: "CREST RDCI Grant 2027", agency: "CREST, research with the semiconductor industry", kind: "grant", route: "research", draft: true,
    pays: "Matching money for a company and a university that solve a semiconductor problem together.",
    url: "https://crest.my/crest-rdci-request-for-proposal/", apply: "https://crest.my/crest-rdci-request-for-proposal/", applyText: "CREST",
    rounds: [["2026-12-17", "2027-01-15"]],
    waiting: "The next round is not announced.",
    rules: (x) => [
      rule(x.solver.type === "expert", "A company and a university work together.", `CREST wants a company and a university together. ${PICKED_COMPANY}`),
      rule(x.topics.chips, "The problem is about semiconductors.", "It is only for semiconductor topics.",
        "The list of topics is about chips and the machines that make them. Ask CREST if your electronics problem counts."),
      rule(trlAtLeast(x, 5), "The solution is past the lab (TRL 5 or higher).", "The project must start at TRL 5 or higher: past the lab.", "The project must start at TRL 5 or higher. Ask the expert how far it is."),
      rule(x.facts.other_grant ? null : true, "No other grant pays for this project.", "", "Another grant already pays for this project. Ask CREST if both are allowed."),
    ],
    money: (x) => ({ grant: x.cost * 0.5, own: x.cost * 0.5, guess: true, note: "A matching grant. The older CREST FAQ says industry pays at least half. Read the share for 2027 in the terms." }),
    todo: ["Use the RFP 2027 proposal form from the CREST page. It goes to CREST by email.", "Read who must own the company, and who owns the result, in the terms of 2027."],
  },
  {
    id: "dtd", name: "Double tax deduction for contract research", agency: "Inland Revenue Board (LHDN), Section 34B", kind: "tax", route: "research",
    pays: "What you pay an approved university for research is deducted twice from your taxable income.",
    url: "https://umresearch.um.edu.my/wp-content/uploads/2026/06/UM_Section34B_DTD_Pamphlet.html", apply: "https://umresearch.um.edu.my/wp-content/uploads/2026/06/UM_Section34B_DTD_Pamphlet.html", applyText: "University of Malaya's guide",
    state: "open", always: "Any time",
    rules: (x) => [
      rule(x.solver.type === "expert", "A university does research for you.", `It is for research at an approved university. ${PICKED_COMPANY}`),
      rule(x.topics.software ? null : true, "The work is research, not routine work.", "", "Routine software development does not count. Ask the university which part of the work is research."),
    ],
    money: (x) => ({ deduct: x.cost * 2, note: `You deduct ${rm(x.cost * 2)} instead of ${rm(x.cost)}. It only helps if your company pays tax, and only for money you paid yourself.` }),
    todo: ["Ask the university if LHDN has approved it for Section 34B, and ask for Form 3 with the receipt.", "Machines and other assets are not part of it."],
  },
  {
    id: "smart_tech_up", name: "Smart Tech-Up", agency: "SIRIM and MITI", kind: "grant", route: "partner", draft: true,
    pays: "Matching money for a manufacturer that installs automation or other Industry 4.0 technology.",
    url: "https://smarttechup.sirim.my/", apply: "https://smarttechup.sirim.my/", applyText: "SIRIM",
    state: "ask", always: "Ask SIRIM for the dates",
    rules: (x) => [
      rule(x.solver.type === "partner", "A solution company installs it.", `It is for installing technology, not for research. ${PICKED_EXPERT}`),
      rule(x.facts.sector === "manufacturing" ? true : null, "You are a manufacturer.", "", "Service companies only count when they serve manufacturers."),
      rule(x.facts.sales === "s8" ? false : x.facts.big_group ? null : x.size !== "large" || (x.facts.sector === "manufacturing" ? true : null),
        "Your size is right: SME or mid-tier.", "It is for SMEs and mid-tier companies with sales up to RM 500 million.", "Ask SIRIM if your company still counts as an SME or mid-tier company."),
      rule(x.facts.malaysian, "Your company is at least 51% Malaysian.", "Your company must be at least 51% Malaysian."),
      rule(x.facts.years >= 3, "You have operated for at least three years.", "Your company must have operated for at least three years."),
      rule(x.topics.automation ? true : null, "The solution is automation or Industry 4.0 technology.", "", "The solution must bring automation or other Industry 4.0 technology."),
    ],
    money: (x) => { const grant = Math.min(x.cost * 0.5, 500000); return { grant, own: x.cost - grant, guess: true, note: "Up to 50%, at most RM 500,000. A circular of July 2025 says 25%, so ask SIRIM for the share." }; },
    todo: ["SIRIM looks at your factory first: a self-assessment online, then a visit.", "You need a local business licence, and a manufacturing licence or the MIDA exemption letter."],
  },
  {
    id: "automation_ca", name: "Automation Capital Allowance", agency: "MIDA", kind: "tax", route: "partner",
    pays: "A 200% allowance on automation machines, for the first RM 10 million a year.",
    url: "https://www.mida.gov.my/wp-content/uploads/2024/08/01-Guideline-for-New-Automation-CA_as-at-20.8.2024.pdf", apply: "https://www.mida.gov.my/wp-content/uploads/2024/08/01-Guideline-for-New-Automation-CA_as-at-20.8.2024.pdf", applyText: "MIDA's guideline",
    rounds: [["2023-01-01", "2027-12-31"]], waiting: "It ended with the year 2027.",
    rules: (x) => [
      rule(x.solver.type === "partner", "You buy a machine or a system.", `It is for machines you buy, not for research. ${PICKED_EXPERT}`),
      rule(x.facts.years >= 3, "You have operated for at least 36 months.", "Your company must have operated for at least 36 months."),
      rule(x.topics.automation ? true : null, "The solution is automation.", "", "It must be automation that is more advanced than what you use now."),
    ],
    money: (x) => ({ deduct: x.cost * 2, note: `An allowance of ${rm(x.cost * 2)} on ${rm(x.cost)}. It only helps if your company pays tax, and a part paid by a grant does not count.` }),
    todo: ["Ask the solution company which part is a machine or system. Services and standard software do not count.", "SIRIM checks the machine at your site, for a fee.", "Not in the same year as the Reinvestment Allowance."],
  },
  {
    id: "eacg", name: "Energy Audit Conditional Grant", agency: "SEDA", kind: "grant", route: "any", topic: "energy",
    pays: "Pays an energy audit of your site. You then carry out part of the savings within three years.",
    url: "https://www.seda.gov.my/energy-demand-management-edm/energy-audit-conditional-grant-commercial-building/", apply: "https://www.seda.gov.my/energy-demand-management-edm/energy-audit-conditional-grant-commercial-building/", applyText: "SEDA",
    state: "ask", always: "First come, first served",
    rules: (x) => [
      rule(x.topics.energy, "The problem is about energy.", "It is only for energy problems."),
      rule(x.facts.kwh == null ? null : x.facts.kwh >= 100000, "Your site uses at least 100,000 kWh a month.", "The site must use at least 100,000 kWh a month.", "The site must use at least 100,000 kWh a month. Look at your electricity bill."),
    ],
    money: (x) => ({ note: `Up to ${x.facts.sector === "manufacturing" ? "RM 100,000 for a factory" : "RM 60,000 for a commercial building"}, for the audit only. The solution itself is not covered.` }),
    todo: ["Not if you had this grant before (RMK-11 or RMK-12).", "The audit is done by a registered energy service company (ESCO), not by the solver of this project."],
  },
  {
    id: "pemacu", name: "Dana PEMACU 2.0, Technology Development", agency: "MOSTI", kind: "grant", route: "any", draft: true,
    pays: "For an SME or start-up that turns a working prototype into a finished technology, up to RM 4 million.",
    url: "https://sdb.mosti.gov.my/sdbcms/wp-content/uploads/2026/02/GARIS-PANDUAN-PEMACU-2.0.pdf", apply: "https://sdb.mosti.gov.my/", applyText: "MOSTI",
    rounds: [["2026-06-01", "2026-06-19"]],
    waiting: "The next round is not announced.",
    rules: (x) => [
      rule(x.size !== "large", "Your company is an SME.", "It is for SMEs and start-ups. By sales, people or group your company counts as large."),
      rule(trlAtLeast(x, 4), "There is a working prototype (TRL 4 or higher).", "It needs a working prototype (TRL 4) at the start.", "It needs a working prototype (TRL 4) at the start. Ask the solver how far it is."),
      rule(x.trl != null && x.trl >= 7 ? null : true, "The aim is a finished technology (TRL 7).", "", "The project must bring the technology to TRL 7. Yours already runs in a plant, so ask what is still new."),
      noOther(x),
      rule(x.cost >= 200000 ? true : null, "The project is large enough for the paperwork.", "", `It is made for large projects of up to 36 months. For ${rm(x.cost)} the paperwork may not be worth it.`),
    ],
    money: (x) => { const grant = Math.min(x.cost * 0.85, 4000000); return { grant, own: x.cost - grant, note: "Your company pays at least 15% in cash." }; },
    todo: ["The topic must be in MOSTI's list of technologies (10-10 MySTIE).", "Money you spend before the agreement with MOSTI cannot be claimed."],
  },
  {
    id: "mdec_ai", name: "AI and automation fund for small firms", agency: "MDEC", kind: "grant", route: "any", topic: "automation",
    pays: "RM 30 million for 4,000 small firms, announced in the Budget 2027 speech.",
    url: "https://www.mof.gov.my/portal/en/news/speech/speech-the-fifth-madani-budget-2027", apply: "https://www.mof.gov.my/portal/en/news/speech/speech-the-fifth-madani-budget-2027", applyText: "Budget 2027 speech",
    state: "announced", always: "Announced, no rules yet",
    rules: (x) => [
      rule(x.size !== "large", "Your company is an SME.", "It is for small firms."),
      rule(x.topics.automation, "The solution uses AI or automation.", "It is for AI and automation."),
      rule(null, "", "", "The rules are not published yet."),
    ],
    money: () => ({ note: "The amount for each firm is not published." }), todo: [],
  },
  {
    id: "sag", name: "Smart Automation Grant (SAG MADANI)", agency: "MIDA", kind: "grant", route: "partner",
    pays: "Paid a part of automation until 2023.", url: "https://www.mida.gov.my/?p=157695", apply: "https://www.mida.gov.my/?p=157695", applyText: "MIDA",
    state: "closed", always: "Closed", rules: () => [rule(false, "", "It has taken no applications since 15 Dec 2023.")], money: () => ({ note: "" }), todo: [],
  },
];
export const schemeOf = (id) => SCHEMES.find((s) => s.id === id) || null;
/** The schemes a draft can be written for (the database has the same list). */
export const DRAFTS = SCHEMES.filter((s) => s.draft).map((s) => s.id);

/** How the round stands today: open, ask (runs, but no dates published), soon, waiting, announced or closed. */
export function windowOf(s, today = todayMY()) {
  if (!s.rounds) return { state: s.state, text: s.always };
  const now = s.rounds.find(([a, b]) => a <= today && today <= b);
  if (now) { const n = daysTo(now[1], today); return { state: "open", until: now[1], days: n, text: `Open until ${dayText(now[1])}` + (n <= 45 ? n === 0 ? " (today)" : ` (${n} day${n === 1 ? "" : "s"} left)` : "") }; }
  const next = s.rounds.filter(([a]) => a > today).sort()[0];
  if (next) return { state: "soon", from: next[0], text: `Opens ${dayText(next[0])}` };
  const last = s.rounds.map((r) => r[1]).sort().at(-1);
  return { state: "waiting", text: `Last round closed ${dayText(last)}`, note: s.waiting };
}

const ORDER = { open: 0, ask: 1, soon: 2, waiting: 3, announced: 4, closed: 5 };
/**
 * Every scheme for one project, the best first.
 * input: { facts (cleanFacts), brief, challenge, solver: { type: "expert" | "partner", cost, weeks }, today }
 * -> [{ id, scheme, verdict: fits | check | no, window, why: [], ask: [], not: [], money }]
 */
export function checkFunding({ facts, brief, challenge, solver, today = todayMY() }) {
  const cost = Number(solver.cost) || 0;
  const x = { facts, size: companySize(facts), trl: byId(STAGES, facts.stage).trl, topics: topicsOf(brief, challenge), cost, solver: { type: solver.type, cost, weeks: Number(solver.weeks) || null } };
  return SCHEMES.map((s) => {
    const rules = s.rules(x), texts = (ok) => rules.filter((r) => r.ok === ok).map((r) => r.text);
    const verdict = rules.some((r) => r.ok === false) ? "no" : rules.some((r) => r.ok === null) ? "check" : "fits";
    const money = s.money(x);
    for (const k of ["grant", "own", "deduct"]) if (money[k] != null) money[k] = Math.round(money[k]);
    return { id: s.id, scheme: s, verdict, window: windowOf(s, today), why: texts(true), ask: texts(null), not: texts(false), money };
  }).sort((a, b) => (a.verdict === "no") - (b.verdict === "no") || ORDER[a.window.state] - ORDER[b.window.state] || (a.verdict === "check") - (b.verdict === "check"));
}

/** The grant worth naming next to a bid: the largest one that is not ruled out and not closed for good. */
export function bestGrant(results) {
  return results.filter((r) => r.verdict !== "no" && r.money.grant && !["closed", "announced"].includes(r.window.state))
    .sort((a, b) => (a.verdict === "check") - (b.verdict === "check") || b.money.grant - a.money.grant)[0] || null;
}

/** The line in the brief. No company facts in it: solvers read it too. */
export function fundingHint(brief, challenge, track) {
  if (track === "open") return "No scheme on our list pays for a student hackathon.";
  const t = topicsOf(brief, challenge), names = [];
  if (t.energy) names.push("SEDA energy audit grant");
  if (track === "research") names.push("PPRN 2.0", ...(t.chips !== false ? ["CREST RDCI Grant"] : []), "double tax deduction for contract research");
  else names.push(...(t.automation ? ["SIRIM Smart Tech-Up", "MIDA Automation Capital Allowance"] : ["SIRIM Smart Tech-Up"]));
  return `May qualify for: ${names.join(", ")}. The company checks this once bids are in.`;
}

/**
 * Text of a model with every number nobody supplied replaced. `given`: everything the model was told.
 * -> { text, removed: ["25%", ...] }
 */
export function onlyGivenNumbers(text, given) {
  const RE = /(?:\bRM\s?|(?<![\w.,]))\d+(?:,\d{3})*(?:\.\d+)?(?:\s?(?:%|percent\b|million\b|k\b))?/gi;
  const key = (m) => { const n = parseFloat(m.replace(/^rm\s?/i, "").replace(/,/g, "")) * (/k$/i.test(m) ? 1e3 : /million$/i.test(m) ? 1e6 : 1); return [String(n), /%|percent$/i.test(m) ? "%" : ""]; };
  const known = new Set((String(given).match(RE) || []).flatMap((m) => { const [n, p] = key(m); return [n, n + p]; }));
  const removed = [];
  // names that carry a number are not claims: Industry 4.0, TRL 6, PPRN 2.0
  const out = String(text ?? "").replace(RE, (m, at, all) => {
    if (/(industry|trl|pprn|pemacu|section|iso|level)[\s-]*$/i.test(all.slice(Math.max(0, at - 14), at)) || known.has(key(m).join(""))) return m;
    removed.push(m.trim());
    return "[number to confirm]";
  });
  return { text: out, removed };
}
