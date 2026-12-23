// T1.4 (#13) test: "an MCP client lists and calls every tool under RLS".
// The MCP servers (supabase/functions/_shared/mcp/*.ts) run here in Node against a fresh database + demo seed (PGlite).
// Each tools/call runs as the caller's database role (anon, or authenticated with that user's id), the same way the
// Edge Function passes the caller's key to PostgREST, so RLS decides what comes back. Outside APIs are stubbed.
// Runs in Node 22.6+ (type stripping).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshDb, reporter } from './_setup.mjs';
import { handleMcp, ToolError } from '../functions/_shared/mcp/server.ts';
import { IB_DATA, IB_MATCH, IB_RESEARCH } from '../functions/_shared/mcp/tools.ts';
import { serverWeb } from '../functions/_shared/web/server.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
execFileSync(process.execPath, [path.join(here, '..', 'seed', 'build-seed.mjs')], { stdio: 'ignore' });
const db = await freshDb(process.argv[2] ?? path.join(here, '..', 'migrations'));
await db.exec(fs.readFileSync(path.join(here, '..', 'seed', 'seed.sql'), 'utf8'));
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];
const uid = async email => (await one(`select id from profiles where email = $1`, [email + '@demo.industrybridge.test'])).id;
const U = {};
for (const e of ['s01', 's02', 's03', 's08', 'c01', 'o01']) U[e] = await uid(e);

// ---------- test data the seed does not have ----------
const vec = i => `[${Array.from({ length: 768 }, (_, k) => (k === i ? 1 : 0)).join(',')}]`;
const ex = async code => (await one(`select id from experts where code = $1`, [code])).id;
const DX01 = await ex('DX01'), EX004 = await ex('EX004'), EX008 = await ex('EX008');
for (const [id, i] of [[DX01, 1], [EX004, 2], [EX008, 3]]) {
  await db.query(`insert into expert_embeddings (expert_id, embedding, model, fingerprint) values ($1, $2, 'test', 'x')
                  on conflict (expert_id) do update set embedding = excluded.embedding`, [id, vec(i)]);
}
await db.query(`update experts set hidden = true where id = $1`, [EX008]);       // hidden: never found
await db.query(`update experts set claimed_by = $1 where id = $2`, [U.s08, DX01]); // s08 plays the DX01 expert
const CH = (await one(`select id from challenges where code = 'CH001'`)).id;
const cand = (await one(`insert into candidates (challenge_id, solver_type, expert_id, rank) values ($1, 'expert', $2, 1) returning id`, [CH, DX01])).id;
await db.query(`insert into proposals (challenge_id, candidate_id, approach, weeks, cost_rm, bid_round, status, counter_price, counter_terms, counter_status)
                values ($1, $2, 'Semi-supervised AOI second opinion', 12, 60000, 1, 'submitted', 52000, 'by milestone', 'pending')`, [CH, cand]);
await db.query(`insert into programs (code, name, kind, status, host_id, review_status, theme) values ('PDRAFT', 'Secret AI draft', 'hackathon', 'draft', $1, 'approved', 'AI')`, [U.o01]);

// ---------- the database side of ToolCtx, as a given caller ----------
function ctxAs(who, extra = {}) {
  return {
    env: n => extra.env?.[n], fetch: extra.fetch ?? (() => { throw new Error('no network in tests'); }),
    embed: extra.embed, web: extra.web,
    async rpc(fn, args) {
      const keys = Object.keys(args);
      const sql = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`;
      await db.exec(`set role ${who === 'anon' ? 'anon' : 'authenticated'}`);
      await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [who === 'anon' ? '' : U[who]]);
      try { return (await db.query(sql, keys.map(k => args[k]))).rows[0].r; }
      catch (e) { if (e.code === 'P0001') throw new ToolError(e.message); throw e; }
      finally { await db.exec(`reset role`); await db.query(`select set_config('request.jwt.claim.sub', '', false)`); }
    },
  };
}

// ---------- a tiny MCP client over handleMcp ----------
let nextId = 1;
async function rpc(server, method, params, who = 'anon', extra) {
  const req = new Request('https://x.supabase.co/functions/v1/' + server.name, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', origin: 'https://neohxy.github.io' },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, ...(params ? { params } : {}) }),
  });
  const res = await handleMcp(server, req, () => ctxAs(who, extra));
  return { status: res.status, headers: res.headers, body: res.status === 202 ? null : await res.json() };
}
async function call(server, name, args, who = 'anon', extra) {
  const r = (await rpc(server, 'tools/call', { name, arguments: args }, who, extra)).body.result;
  return { isError: r.isError, text: r.content[0].text, data: r.isError ? null : r.structuredContent.result };
}
const called = new Set();
const use = async (server, name, args, who, extra) => { called.add(server.name + '/' + name); return call(server, name, args, who, extra); };

// ---------- protocol ----------
for (const s of [IB_DATA, IB_MATCH, IB_RESEARCH]) {
  const init = await rpc(s, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  check(`${s.name}: initialize answers with its name, tools capability and the asked protocol version`,
    init.body.result.serverInfo.name === s.name && init.body.result.capabilities.tools && init.body.result.protocolVersion === '2025-06-18');
}
const note = await handleMcp(IB_DATA, new Request('https://x/', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) }), () => ctxAs('anon'));
check('a notification gets 202 and no body', note.status === 202);
check('an unknown protocol version gets a supported one', (await rpc(IB_DATA, 'initialize', { protocolVersion: '1999-01-01' })).body.result.protocolVersion === '2025-06-18');
check('ping answers {}', JSON.stringify((await rpc(IB_DATA, 'ping')).body.result) === '{}');
check('unknown method → -32601', (await rpc(IB_DATA, 'resources/list')).body.error.code === -32601);
check('unknown tool → -32602', (await rpc(IB_DATA, 'tools/call', { name: 'drop_tables', arguments: {} })).body.error.code === -32602);
check('missing required argument → tool error, not a crash', (await call(IB_DATA, 'get_program', {})).isError);
check('wrong argument type → tool error', (await call(IB_DATA, 'search_programs', { limit: 'ten' })).isError);
check('unknown argument → tool error', (await call(IB_DATA, 'search_programs', { sql: 'x' })).isError);
check('CORS: our site is allowed', (await rpc(IB_DATA, 'ping')).headers.get('access-control-allow-origin') === 'https://neohxy.github.io');
const batch = await handleMcp(IB_DATA, new Request('https://x/', { method: 'POST', body: JSON.stringify([
  { jsonrpc: '2.0', id: 'a', method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 'b', method: 'ping' }]) }), () => ctxAs('anon'));
check('a batch gets one answer per request (not per notification)', (await batch.json()).length === 2);

// ---------- tools/list: exactly the tools in PLAN.md 8.7 ----------
const want = {
  'ib-data': ['search_programs', 'get_program', 'get_profile', 'find_teammates', 'list_rooms', 'get_team', 'get_submission', 'search_library'],
  'ib-match': ['search_experts', 'search_partners', 'get_challenge', 'list_proposals', 'get_offers'],
  'ib-research': ['search_papers', 'search_companies_web', 'read_company_page'],
};
for (const s of [IB_DATA, IB_MATCH, IB_RESEARCH]) {
  const tools = (await rpc(s, 'tools/list')).body.result.tools;
  check(`${s.name}: tools/list = ${want[s.name].join(', ')}`, JSON.stringify(tools.map(t => t.name)) === JSON.stringify(want[s.name]));
  check(`${s.name}: every tool has a description, an object schema and readOnlyHint`,
    tools.every(t => t.description && t.inputSchema.type === 'object' && t.annotations.readOnlyHint === true));
}

// ---------- ib-data under RLS ----------
let r = await use(IB_DATA, 'search_programs', { query: 'AI' }, 'anon');
check(`search_programs (visitor): finds programs (${r.data?.length}) and never the draft`, r.data.length > 0 && !r.data.some(p => p.code === 'PDRAFT'));
check('search_programs: a short word matches whole words only ("AI" is not in "maintenance")',
  (await one(`select public.mcp_hits('Predictive maintenance', 'AI') a, public.mcp_hits('AI for smart factories', 'AI') b,
              public.mcp_hits('Solder joints', 'solder AI') c`)).a === 0 && (await one(`select public.mcp_hits('AI for smart factories', 'AI') b`)).b === 1);
r = await call(IB_DATA, 'search_programs', { query: 'AI' }, 'o01');
check('search_programs (its host): the draft shows', r.data.some(p => p.code === 'PDRAFT'));
r = await call(IB_DATA, 'search_programs', { status: 'open', limit: 2 }, 'anon');
check('search_programs: status filter and limit', r.data.length === 2 && r.data.every(p => p.status === 'open'));
r = await use(IB_DATA, 'get_program', { program: 'P001' }, 'anon');
check('get_program P001 (visitor): dates and modules, no host id', r.data?.name && r.data.modules.length > 0 && !('host_id' in r.data));
check('get_program P001: a visitor counts 0 teams (teams are for logged-in people), S01 counts 12',
  r.data.teams === 0 && (await call(IB_DATA, 'get_program', { program: 'P001' }, 's01')).data.teams === 12);
check('get_program PDRAFT (visitor): not found', (await call(IB_DATA, 'get_program', { program: 'PDRAFT' }, 'anon')).isError);
r = await use(IB_DATA, 'get_profile', {}, 'anon');
check('get_profile (visitor): needs login', r.isError && /log in/i.test(r.text));
r = await call(IB_DATA, 'get_profile', {}, 's01');
check('get_profile (S01, self): own email and the student role', r.data?.email?.startsWith('s01@') && r.data.roles.includes('student'));
r = await call(IB_DATA, 'get_profile', { user_id: U.s02 }, 's01');
check('get_profile (S01 looks at S02): public card, no email', r.data?.full_name && !('email' in r.data));
r = await use(IB_DATA, 'find_teammates', { program: 'P001' }, 's01');
check(`find_teammates (S01, P001): 10 of the other 11 solo students (limit 10), no emails`, r.data?.length === 10 && !r.data.some(p => p.user_id === U.s01) && !r.data.some(p => 'email' in p));
check('find_teammates: best match first (matches what S01 is looking for)', r.data[0].match >= r.data[r.data.length - 1].match && r.data[0].match > 0);
r = await call(IB_DATA, 'find_teammates', { program: 'P001', skills: ['React'], limit: 3 }, 's01');
check('find_teammates with skills: S03 (React) first', r.data[0].user_id === U.s03);
check('find_teammates (visitor): needs login', (await call(IB_DATA, 'find_teammates', { program: 'P001' }, 'anon')).isError);
r = await use(IB_DATA, 'list_rooms', { program: 'P001' }, 's01');
check(`list_rooms (S01, P001): ${r.data?.length} room(s) with member counts`, r.data?.length >= 1 && typeof r.data[0].members === 'number');
check('list_rooms (visitor): empty (rooms are for logged-in people)', (await call(IB_DATA, 'list_rooms', { program: 'P001' }, 'anon')).data.length === 0);
r = await use(IB_DATA, 'get_team', { program: 'P001' }, 's01');
check('get_team (S01, own team in P001): S01 is the member', r.data?.members?.some(m => m.user_id === U.s01));
r = await call(IB_DATA, 'get_team', { team: 'T-P005-1' }, 's01');
check('get_team by code: T-P005-1 has 3 members', r.data?.members?.length === 3);
const receipt = (await one(`select s.receipt_code from submissions s join teams t on t.id = s.team_id where t.code = 'T-P005-1'`)).receipt_code;
r = await use(IB_DATA, 'get_submission', { submission: receipt }, 's08');
check('get_submission (S08, its team, by receipt code): visible with team and program name', r.data?.receipt_code === receipt && r.data.team && !('submitted_by' in r.data));
check('get_submission (S01, another team): not visible', (await call(IB_DATA, 'get_submission', { submission: receipt }, 's01')).isError);
check('get_submission (visitor): not visible', (await call(IB_DATA, 'get_submission', { submission: receipt }, 'anon')).isError);
r = await use(IB_DATA, 'search_library', { query: 'Kuala Lumpur' }, 'anon');
check(`search_library "Kuala Lumpur" (visitor): ${r.data?.length} past events, all in KL`, r.data.length > 0 && r.data.every(x => /kuala lumpur/i.test(JSON.stringify(x))));

// ---------- ib-match under RLS ----------
const embedAs = i => async () => ({ column: 'embedding', vector: JSON.parse(vec(i)) });
r = await use(IB_MATCH, 'search_experts', { query: 'solder joint inspection' }, 'anon', { embed: embedAs(2) });
check('search_experts (vector): the closest expert comes first', r.data?.[0]?.id === EX004 && r.data[0].method === 'vector' && r.data[0].similarity === 1);
check('search_experts: vector matches first, then keyword matches without a vector; the hidden one never',
  r.data.slice(0, 2).every(x => x.method === 'vector') && r.data.slice(2).every(x => x.method === 'keyword' && x.keyword_hits > 0)
  && !r.data.some(x => x.id === EX008));
// a confidential brief is embedded with bge-m3 (embedding_bge) but the experts only have Gemini vectors:
// the Matchmaker must still get experts (by keywords), not an empty list
r = await call(IB_MATCH, 'search_experts', { query: 'solder joint inspection' }, 'anon',
  { embed: async () => ({ column: 'embedding_bge', vector: Array.from({ length: 1024 }, (_, k) => (k === 0 ? 1 : 0)) }) });
check(`search_experts (bge vector, no expert has one): keyword matches still come back (${r.data?.length})`,
  r.data.length > 0 && r.data.every(x => x.method === 'keyword' && x.keyword_hits > 0));
check('search_experts: no contact emails', !JSON.stringify(r.data).includes('@'));
r = await call(IB_MATCH, 'search_experts', { query: 'face recognition' }, 'anon', { embed: embedAs(3) });
check('search_experts: the hidden expert stays hidden even on an exact vector match', !r.data.some(x => x.id === EX008));
r = await call(IB_MATCH, 'search_experts', { query: 'soldering' }, 'anon', { embed: async () => { throw new Error('quota'); } });
check(`search_experts (no model free): keyword fallback finds soldering experts (${r.data?.length})`, r.data.length >= 2 && r.data.every(x => x.method === 'keyword'));
let confidentialSeen = null;
await call(IB_MATCH, 'search_experts', { query: 'x', confidential: true }, 'anon', { embed: async (t, c) => { confidentialSeen = c; return null; } });
check('search_experts: confidential is passed to the embedder', confidentialSeen === true);
r = await use(IB_MATCH, 'search_partners', { query: 'vision', state: 'Penang' }, 'anon');
check(`search_partners "vision" in Penang (visitor): ${r.data?.length} partner(s), all in Penang, with projects`, r.data.length > 0 && r.data.every(p => p.state === 'Penang' && Array.isArray(p.projects)));
r = await use(IB_MATCH, 'get_challenge', { challenge: 'CH001' }, 'c01');
check('get_challenge (client C01): brief and the client flag', r.data?.code === 'CH001' && r.data.is_client === true && !('owner_id' in r.data));
check('get_challenge (student): an invite-only draft is not visible', (await call(IB_MATCH, 'get_challenge', { challenge: 'CH001' }, 's01')).isError);
check('get_challenge (the solver who bid): the full challenge stays with the client (solvers use the Bid Room link)',
  (await call(IB_MATCH, 'get_challenge', { challenge: 'CH001' }, 's08')).isError);
check('get_challenge (visitor): not visible', (await call(IB_MATCH, 'get_challenge', { challenge: 'CH001' }, 'anon')).isError);
r = await use(IB_MATCH, 'list_proposals', { challenge: 'CH001' }, 'c01');
check('list_proposals (client): sees the bid with the solver name', r.data?.length === 1 && r.data[0].cost_rm == 60000 && r.data[0].solver.includes('Lim'));
r = await call(IB_MATCH, 'list_proposals', { challenge: 'CH001' }, 's08');
check('list_proposals (the solver who bid): sees their own bid', r.data?.length === 1);
check('list_proposals (another student): sealed, sees nothing', (await call(IB_MATCH, 'list_proposals', { challenge: 'CH001' }, 's01')).data.length === 0);
r = await use(IB_MATCH, 'get_offers', {}, 's08');
check('get_offers (solver): the counter-offer RM 52,000 by milestone', r.data?.length === 1 && r.data[0].counter_price == 52000 && r.data[0].challenge === 'CH001');
check('get_offers (client, CH001): the counter they sent', (await call(IB_MATCH, 'get_offers', { challenge: 'CH001' }, 'c01')).data.length === 1);
check('get_offers (another student): nothing', (await call(IB_MATCH, 'get_offers', {}, 's01')).data.length === 0);

// ---------- ib-research (outside APIs stubbed) ----------
let asked = null;
const openalex = async u => { asked = new URL(u); return new Response(JSON.stringify({ results: [{ id: 'W1', doi: 'https://doi.org/10/x', display_name: 'AOI with deep learning',
  publication_year: 2024, cited_by_count: 12, primary_location: { source: { display_name: 'IEEE Access' } },
  authorships: [{ author: { display_name: 'A. Researcher' }, institutions: [{ display_name: 'Universiti Teknikal Malaysia Melaka' }] }] }] })); };
r = await use(IB_RESEARCH, 'search_papers', { query: 'AOI deep learning', from_year: 2020, malaysia: true, limit: 5 }, 'anon', { fetch: openalex });
check('search_papers: maps OpenAlex works (title, year, citations, venue, authors)', r.data?.[0]?.title === 'AOI with deep learning' && r.data[0].venue === 'IEEE Access' && r.data[0].authors[0].institutions[0].includes('Melaka'));
check('search_papers: sends search, per-page and the year + Malaysia filters', asked.searchParams.get('search') === 'AOI deep learning'
  && asked.searchParams.get('per-page') === '5' && asked.searchParams.get('filter') === 'from_publication_date:2020-01-01,institutions.country_code:MY');
check('search_papers: OpenAlex down → a clear tool error', (await call(IB_RESEARCH, 'search_papers', { query: 'x' }, 'anon', { fetch: async () => new Response('', { status: 503 }) })).isError);
// the web tools: a model with its provider's search, then the company's own page (the rules are tested in functions/tests/web.test.ts)
const logged = [], cache = new Map();
const store = { countCalls: async () => 0, logCall: async r => { logged.push(r); }, getCache: async h => cache.get(h) ?? null, putCache: async (h, c, v) => { cache.set(h, v); } };
const outside = async (u, init) => {
  if (new URL(u).hostname.endsWith('lensa.com.my')) return new Response('<title>Lensa</title><p>Lensa Automation Sdn Bhd builds inspection cells in Melaka. Write to sales@lensa.com.my or call 06-123 4567.</p>', { headers: { 'content-type': 'text/html' } });
  asked = { u: String(u), body: JSON.parse(init.body) };
  return Response.json({ usage: { prompt_tokens: 50, completion_tokens: 40 }, choices: [{ message: {
    content: '{"companies":[{"name":"Lensa Automation","website":"https://lensa.com.my","state":"Melaka","what":"machine vision"},{"name":"Made Up Sdn Bhd","website":"https://made-up.com.my","state":"","what":""}]}',
    executed_tools: [{ type: 'browser_search', search_results: { results: [{ title: 'Lensa', url: 'https://www.lensa.com.my/about', content: '' }] } }] } }] });
};
const web = serverWeb({ env: n => n === 'GROQ_API_KEY' ? 'test-key' : n === 'WORKER_SECRET' ? 's' : undefined, store, agent: 'web:test', fetch: outside });
r = await use(IB_RESEARCH, 'search_companies_web', { query: 'AOI machine vision', state: 'Melaka' }, 'anon', { web });
check('search_companies_web: only companies whose site the search returned, with the sources', r.data?.companies?.length === 1 && r.data.companies[0].name === 'Lensa Automation' && r.data.sources[0].url === 'https://www.lensa.com.my/about');
check('search_companies_web: the provider\'s own search tool, the key in a header', asked.body.tools?.[0]?.type === 'browser_search' && !asked.u.includes('test-key'));
check('search_companies_web: the call is logged for the AI quota (ai_calls)', logged.length === 1 && logged[0].provider === 'groq' && logged[0].tokens_in === 50 && logged[0].agent === 'web:test');
const page = r.data.results[0];
r = await use(IB_RESEARCH, 'read_company_page', { url: page.url, ticket: page.ticket }, 'anon', { web });
check('read_company_page: the text without the email address and the phone number', /builds inspection cells in Melaka/.test(r.data.text) && !/@|123 ?4567/.test(r.data.text));
check('read_company_page: a site that no search returned → a clear tool error', (await call(IB_RESEARCH, 'read_company_page', { url: 'https://example.com.my/', ticket: page.ticket }, 'anon', { web })).isError);
check('search_companies_web: not set up → a clear tool error', (await call(IB_RESEARCH, 'search_companies_web', { query: 'x' }, 'anon')).isError);

// ---------- every tool was called ----------
const all = Object.entries(want).flatMap(([s, ts]) => ts.map(t => s + '/' + t));
const missed = all.filter(t => !called.has(t));
check(`every tool (${all.length}) was called at least once${missed.length ? ' — missed: ' + missed.join(', ') : ''}`, !missed.length);

done();
