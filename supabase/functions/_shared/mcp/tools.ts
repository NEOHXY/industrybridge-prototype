// IndustryBridge · the three read-only MCP servers (T1.4, #13, PLAN.md 8.7 "Base: networks and MCP").
//   ib-data      programs, people, teams, rooms, submissions, past-hackathon library
//   ib-match     experts (pgvector), partners, challenges, bids, counter-offers
//   ib-research  OpenAlex papers, company search on the web (Gemini with Google Search grounding)
// ib-data and ib-match call public.mcp_* functions with the caller's key, so RLS decides what each caller sees
// (migration 20261212200100_mcp_tools.sql). ib-research only reads public outside sources.
import { M } from '../llm/config.ts';
import { int, type McpServer, str, strList, type Tool, type ToolCtx, ToolError, viaRpc } from './server.ts';

const ID = 'uuid or readable code';
const limit = int('How many results (1–50, default 10).');

/** A tool returning one record: "not found" becomes a clear message instead of null. */
function one(fn: string, what: string, map?: Record<string, string>) {
  const call = viaRpc(fn, map);
  return async (args: Record<string, unknown>, ctx: ToolCtx) => {
    const r = await call(args, ctx);
    if (r === null || r === undefined) throw new ToolError(`No ${what} found that you can see. Check the id or code, or log in.`);
    return r;
  };
}

// ---------------------------------------------------------------- ib-data
const dataTools: Tool[] = [
  {
    name: 'search_programs', title: 'Search programs',
    description: 'Find hackathons, challenges and workshops in the public catalogue by words in the name, theme, tracks, skills or venue. Empty query lists the next deadlines first.',
    inputSchema: { type: 'object', properties: {
      query: str('Words to look for, e.g. "AI healthcare Melaka".'),
      kind: { type: 'string', enum: ['hackathon', 'challenge', 'workshop'], description: 'Only this kind.' },
      status: { type: 'string', enum: ['open', 'closed', 'archived'], description: 'Only this status (open = taking sign-ups).' },
      limit } },
    call: viaRpc('mcp_search_programs'),
  },
  {
    name: 'get_program', title: 'Get a program',
    description: 'One program with dates, prize, team size rules, modules and how many teams and open rooms it has.',
    inputSchema: { type: 'object', properties: { program: str(`Program ${ID}, e.g. "P001".`) }, required: ['program'] },
    call: one('mcp_get_program', 'program'),
  },
  {
    name: 'get_profile', title: 'Get a profile',
    description: 'Without user_id: the logged-in caller\'s own profile with roles. With user_id: that person\'s public card (no email). Needs login.',
    inputSchema: { type: 'object', properties: { user_id: str('The person\'s user id (uuid). Leave out for yourself.') } },
    call: one('mcp_get_profile', 'profile', { user_id: 'p_user' }),
  },
  {
    name: 'find_teammates', title: 'Find teammates',
    description: 'People signed up for a program who are still on their own, best skill match first. Without skills it matches what the caller is looking for. Needs login.',
    inputSchema: { type: 'object', properties: {
      program: str(`Program ${ID}.`), skills: strList('Skills the team needs, e.g. ["Python", "UI design"].'), limit,
    }, required: ['program'] },
    call: viaRpc('mcp_find_teammates'),
  },
  {
    name: 'list_rooms', title: 'List team rooms',
    description: 'Meetup Hall rooms of a program: what each room needs, how many members and pending requests. Needs login.',
    inputSchema: { type: 'object', properties: { program: str(`Program ${ID}.`) }, required: ['program'] },
    call: viaRpc('mcp_list_rooms'),
  },
  {
    name: 'get_team', title: 'Get a team',
    description: 'A team with its members and skills: by team id/code, or your own team in a program (give only program). Needs login.',
    inputSchema: { type: 'object', properties: { team: str(`Team ${ID}.`), program: str(`Program ${ID}: your own team there.`) } },
    call: async (args, ctx) => {
      if (!args.team && !args.program) throw new ToolError('Give "team", or "program" for your own team.');
      return one('mcp_get_team', 'team')(args, ctx);
    },
  },
  {
    name: 'get_submission', title: 'Get a submission',
    description: 'A submission by id or receipt code (IB-…). Only its team, the program host, its mentors and admins can see it.',
    inputSchema: { type: 'object', properties: { submission: str('Submission uuid or receipt code.') }, required: ['submission'] },
    call: one('mcp_get_submission', 'submission'),
  },
  {
    name: 'search_library', title: 'Search past hackathons',
    description: 'Past Malaysian hackathons and competitions (organiser, city, topic, sponsors, prize, winner) for grounding plans and sponsor ideas.',
    inputSchema: { type: 'object', properties: {
      query: str('Words to look for, e.g. "fintech Penang".'), kind: str('e.g. "Hackathon", "Competition", "Innovation challenge".'), limit,
    } },
    call: viaRpc('mcp_search_library'),
  },
];

// ---------------------------------------------------------------- ib-match
const matchTools: Tool[] = [
  {
    name: 'search_experts', title: 'Search experts',
    description: 'Find university experts by meaning (vector search on their fields and publications), falling back to keywords when no embedding model is free. Contact emails are never returned.',
    inputSchema: { type: 'object', properties: {
      query: str('What the expert should know, e.g. "computer vision for solder joint inspection".'),
      confidential: { type: 'boolean', description: 'true if the query holds confidential challenge text: it is then never sent to a model that trains on data.' },
      limit,
    }, required: ['query'] },
    call: async (args, ctx) => {
      const query = String(args.query);
      let vec: { column: string; vector: number[] } | null = null;
      try { vec = ctx.embed ? await ctx.embed(query, args.confidential === true) : null; } catch { vec = null; }
      const v = vec ? `[${vec.vector.join(',')}]` : null;
      return ctx.rpc('mcp_search_experts', {
        p_query: query, p_limit: args.limit ?? 10,
        ...(vec?.column === 'embedding' ? { p_vec: v } : vec?.column === 'embedding_bge' ? { p_vec_bge: v } : {}),
      });
    },
  },
  {
    name: 'search_partners', title: 'Search partners',
    description: 'Find Malaysian solution companies (services, clients, past projects) by words, optionally in one state.',
    inputSchema: { type: 'object', properties: {
      query: str('e.g. "machine vision factory automation".'), state: str('Malaysian state, e.g. "Penang".'), limit,
    } },
    call: viaRpc('mcp_search_partners'),
  },
  {
    name: 'get_challenge', title: 'Get a challenge',
    description: 'An industry challenge with its AI brief. The client side also gets the market range. Needs login; others only see public challenges past briefing.',
    inputSchema: { type: 'object', properties: { challenge: str(`Challenge ${ID}, e.g. "CH001".`) }, required: ['challenge'] },
    call: one('mcp_get_challenge', 'challenge'),
  },
  {
    name: 'list_proposals', title: 'List bids',
    description: 'Bids on a challenge. Sealed: the client sees every bid, a solver only their own. Needs login.',
    inputSchema: { type: 'object', properties: { challenge: str(`Challenge ${ID}.`) }, required: ['challenge'] },
    call: viaRpc('mcp_list_proposals'),
  },
  {
    name: 'get_offers', title: 'Get counter-offers',
    description: 'Counter-offers the caller sent (client) or received (solver), optionally for one challenge. Needs login.',
    inputSchema: { type: 'object', properties: { challenge: str(`Challenge ${ID} (optional).`) } },
    call: viaRpc('mcp_get_offers'),
  },
];

// ---------------------------------------------------------------- ib-research
const year = new Date().getUTCFullYear();

/** OpenAlex works search (free). OPENALEX_API_KEY is optional. */
export async function searchPapers(args: Record<string, unknown>, ctx: ToolCtx) {
  const n = Math.min(Math.max(Number(args.limit ?? 10), 1), 50);
  const filters = [];
  if (args.from_year) filters.push(`from_publication_date:${Number(args.from_year)}-01-01`);
  if (args.malaysia === true) filters.push('institutions.country_code:MY');
  const u = new URL('https://api.openalex.org/works');
  u.searchParams.set('search', String(args.query));
  u.searchParams.set('per-page', String(n));
  u.searchParams.set('select', 'id,doi,display_name,publication_year,cited_by_count,authorships,primary_location');
  if (filters.length) u.searchParams.set('filter', filters.join(','));
  const key = ctx.env('OPENALEX_API_KEY');
  if (key) u.searchParams.set('api_key', key);
  const res = await ctx.fetch(u, { headers: { accept: 'application/json', 'user-agent': 'IndustryBridge/1.0' }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    const why = res.status === 429 && !key ? ' (no OPENALEX_API_KEY: the shared free budget is used up)' : '';
    throw new ToolError(`OpenAlex answered ${res.status}${why}. Try again later.`);
  }
  const data = await res.json();
  // deno-lint-ignore no-explicit-any
  return (data.results ?? []).map((w: any) => ({
    title: w.display_name, year: w.publication_year, citations: w.cited_by_count, doi: w.doi, openalex_id: w.id,
    venue: w.primary_location?.source?.display_name ?? null,
    // deno-lint-ignore no-explicit-any
    authors: (w.authorships ?? []).slice(0, 5).map((a: any) => ({
      name: a.author?.display_name, institutions: (a.institutions ?? []).map((i: { display_name: string }) => i.display_name),
    })),
  }));
}

/** Gemini with Google Search grounding: public company facts with their source links. */
export async function searchCompaniesWeb(args: Record<string, unknown>, ctx: ToolCtx) {
  const key = ctx.env('GEMINI_API_KEY');
  if (!key) throw new ToolError('Web search is not set up (no GEMINI_API_KEY).');
  const where = args.state ? ` in ${args.state}, Malaysia` : ' in Malaysia';
  const n = Math.min(Math.max(Number(args.limit ?? 5), 1), 10);
  const prompt = `Find up to ${n} real companies${where} that match: ${String(args.query)}.
Use web search. Reply with JSON only: {"companies":[{"name":"","website":"","state":"","what_they_do":"","why_relevant":""}]}.
Only companies the search results support; leave a field empty if unknown.`;
  const models = [M.gemFlash.model, M.gemLite.model];   // celine's config: the ids llm-ping checked
  let last = '';
  for (const model of models) {
    const t0 = Date.now();
    const res = await ctx.fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST', signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], tools: [{ google_search: {} }] }),
    });
    const body = await res.json().catch(() => ({}));
    await ctx.logAi?.({ job_class: 'ib:search', provider: 'gemini', model, ms: Date.now() - t0, cached: false, fallback: model !== models[0],
      attempt: 1, status: res.status, agent: 'mcp.search_companies_web', error: res.ok ? null : String(body?.error?.message ?? res.status).slice(0, 300),
      tokens_in: body?.usageMetadata?.promptTokenCount ?? null, tokens_out: body?.usageMetadata?.candidatesTokenCount ?? null }).catch(() => {});
    if (!res.ok) { last = `${model} ${res.status}: ${String(body?.error?.message ?? '').slice(0, 160)}`; continue; }
    const cand = body.candidates?.[0];
    const text = (cand?.content?.parts ?? []).map((p: { text?: string }) => p.text ?? '').join('');
    const m = text.match(/\{[\s\S]*\}/);
    let companies: unknown[] = [];
    try { companies = m ? (JSON.parse(m[0]).companies ?? []) : []; } catch { companies = []; }
    const sources = (cand?.groundingMetadata?.groundingChunks ?? [])
      .map((c: { web?: { uri?: string; title?: string } }) => c.web).filter(Boolean)
      .map((w: { uri?: string; title?: string }) => ({ title: w.title, url: w.uri }));
    return { model, companies, sources, ...(companies.length ? {} : { note: text.slice(0, 1500) }) };
  }
  throw new ToolError(`Web search is busy (${last}). Try again later.`);
}

const researchTools: Tool[] = [
  {
    name: 'search_papers', title: 'Search papers',
    description: 'Scholarly papers from OpenAlex (free): title, year, citations, venue, authors and their institutions.',
    inputSchema: { type: 'object', properties: {
      query: str('Topic, e.g. "automated optical inspection deep learning".'),
      from_year: int('Only papers from this year on.', 1900, year),
      malaysia: { type: 'boolean', description: 'Only papers with an author at a Malaysian institution.' },
      limit,
    }, required: ['query'] },
    call: searchPapers,
  },
  {
    name: 'search_companies_web', title: 'Search companies on the web',
    description: 'Malaysian companies found by web search (Gemini with Google Search grounding), with source links. Public information only: never put confidential challenge text in the query.',
    inputSchema: { type: 'object', properties: {
      query: str('What the company should do, e.g. "PCB assembly AOI machine vision".'),
      state: str('Malaysian state, e.g. "Melaka".'), limit: int('How many companies (1–10, default 5).', 1, 10),
    }, required: ['query'] },
    call: searchCompaniesWeb,
  },
];

const VERSION = '1.0.0';
export const IB_DATA: McpServer = { name: 'ib-data', version: VERSION, tools: dataTools,
  instructions: 'IndustryBridge programs, people, teams, rooms, submissions and past hackathons. Read only; what you see follows the caller\'s login.' };
export const IB_MATCH: McpServer = { name: 'ib-match', version: VERSION, tools: matchTools,
  instructions: 'IndustryBridge Bridge Match: experts, partners, challenges and sealed bids. Read only; bids follow the caller\'s login.' };
export const IB_RESEARCH: McpServer = { name: 'ib-research', version: VERSION, tools: researchTools,
  instructions: 'Outside public sources: OpenAlex papers and web company search. Do not send confidential text.' };
