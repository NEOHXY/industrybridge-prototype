/* IndustryBridge · agent graph, simple panel (T1.12 / #21, PLAN M33 part 1, sketch 2 in screens.html).
 *
 * Draws what the server logs today, and refreshes while it is open:
 *   jobs       one request (a queued job) → the root of a graph
 *   agent_runs every agent step (agent, status, job_class, note, input, output)
 *   ai_calls   every model attempt from llm(): provider, model, tokens, ms, cached, fallback, attempt, HTTP status, error
 * Live: a short poll (Realtime is not turned on for these tables yet).
 * Privacy: keys, sly_data, emails, phone numbers and tokens are hidden before anything is shown or copied.
 * Reads only. It never writes, and it never calls a model.
 *
 * Use:  const g = IB.agentGraph.mount(element, { client, scope: { recentMin: 30 } | { job: id } | { run: id }, pollMs: 3000 });
 *       g.setScope({ job: id }); g.stop();
 * The web component version (#32) can wrap this file.
 */
(() => {
  window.IB = window.IB || {};

  // ---------- privacy: hide secrets and personal fields anywhere in a JSON value ----------
  // key names only: `token`, `access_token` are hidden; counters like `tokens_in` are not
  const HIDE = /(e-?mail|sly_?data|api_?key|apikey|secret|password|passwd|(^|[_-])token$|bearer|authori[sz]ation|phone|mobile|contact|ic_?no|nric|cookie|session)/i;
  const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
  const KEYLIKE = /\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g;
  function redact(v, depth = 0) {
    if (depth > 8) return '[…]';
    if (Array.isArray(v)) return v.slice(0, 50).map(x => redact(x, depth + 1));
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[k] = HIDE.test(k) ? '[hidden]' : redact(x, depth + 1);
      return o;
    }
    if (typeof v === 'string') return v.replace(EMAIL, '[hidden email]').replace(KEYLIKE, '[hidden key]').slice(0, 4000);
    return v;
  }

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const t = iso => iso ? new Date(iso).getTime() : null;
  const hm = iso => iso ? new Date(iso).toLocaleTimeString('en-MY', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '–';
  const ms = n => n == null ? '–' : n < 1000 ? `${n} ms` : `${(n / 1000).toFixed(1)} s`;
  const tok = n => n == null ? '' : n >= 1000 ? `${(n / 1000).toFixed(1)}k tok` : `${n} tok`;
  const runMs = r => r.finished_at ? Math.max(0, t(r.finished_at) - t(r.started_at)) : Date.now() - t(r.started_at);

  // PLAN 8.7 limits for one request
  const LIMITS = { depth: 3, calls: 12, remote: 6, seconds: 60 };

  const CSS = `
.ag{font:13px/1.45 var(--font-body,Inter,system-ui,sans-serif);color:var(--fg,#121210);display:grid;gap:12px}
.ag-top{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.ag-live{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--muted,#7f7f78)}
.ag-live i{width:8px;height:8px;border-radius:50%;background:var(--ok,#3d8a55);box-shadow:0 0 0 0 rgba(61,138,85,.5);animation:agp 1.6s infinite}
.ag-live.off i{background:var(--dim,#a6a69f);animation:none}
@keyframes agp{0%{box-shadow:0 0 0 0 rgba(61,138,85,.45)}70%{box-shadow:0 0 0 8px rgba(61,138,85,0)}100%{box-shadow:0 0 0 0 rgba(61,138,85,0)}}
.ag-lim{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
.ag-lim div{border:1px solid var(--line,#e4e4df);border-radius:10px;padding:8px 10px;background:var(--surface,#fff)}
.ag-lim small{display:block;font-size:11px;color:var(--muted,#7f7f78);text-transform:uppercase;letter-spacing:.08em}
.ag-lim b{font-size:16px}.ag-lim .near b{color:var(--warn,#a86a12)}.ag-lim .over b{color:var(--bad,#b83a4b)}.ag-lim .na b{color:var(--dim,#a6a69f)}
.ag-wrap{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:12px;align-items:start}
@media (max-width:860px){.ag-wrap{grid-template-columns:1fr}}
.ag-canvas{border:1px solid var(--line,#e4e4df);border-radius:12px;background:var(--surface,#fff);overflow:auto;max-height:70vh}
.ag-canvas svg{display:block}
.ag-node rect{fill:var(--surface,#fff);stroke:var(--line-2,#d3d3cc);stroke-width:1.2}
.ag-node{cursor:pointer}.ag-node:focus{outline:none}.ag-node:focus rect,.ag-node.sel rect{stroke:var(--fg,#121210);stroke-width:2}
.ag-node text{font-size:12px;fill:var(--body-2,#3b3b36)}.ag-node text.h{font-weight:600;font-size:12.5px;fill:var(--fg,#121210)}
.ag-node.root rect{fill:var(--bg-2,#f7f7f4)}
.ag-node.agent rect{stroke:var(--moss-deep,#5c7a2c)}
.ag-node.model rect{fill:var(--surface-2,#fafaf8)}
.ag-node.fb rect{stroke:var(--warn,#a86a12);fill:var(--warn-soft,rgba(214,150,40,.12))}
.ag-node.bad rect{stroke:var(--bad,#b83a4b);fill:var(--bad-soft,rgba(184,58,75,.08))}
.ag-node.run rect{stroke-dasharray:4 3}
.ag-node.cache rect{stroke:var(--dim,#a6a69f)}
.ag-node.fresh rect{animation:agf 1.8s ease-out}
@keyframes agf{0%{fill:var(--ok-soft,rgba(61,138,85,.2));stroke:var(--ok,#3d8a55)}}
.ag-edge{fill:none;stroke:var(--line-2,#d3d3cc);stroke-width:1.4}
.ag-edge.fb{stroke:var(--warn,#a86a12);stroke-dasharray:5 4}.ag-edge.bad{stroke:var(--bad,#b83a4b)}
.ag-elabel{font-size:10.5px;fill:var(--warn,#a86a12)}
.ag-side{border:1px solid var(--line,#e4e4df);border-radius:12px;background:var(--surface,#fff);padding:12px;display:grid;gap:8px;max-height:70vh;overflow:auto}
.ag-side h4{margin:0;font-size:14px}.ag-side dl{display:grid;grid-template-columns:auto 1fr;gap:3px 10px;margin:0;font-size:12.5px}.ag-side dt{color:var(--muted,#7f7f78)}.ag-side dd{margin:0;word-break:break-word}
.ag-side pre{margin:0;max-height:200px;overflow:auto;background:var(--bg-2,#f7f7f4);border:1px solid var(--line,#e4e4df);border-radius:8px;padding:8px;font:11.5px/1.45 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-word}
.ag-btn{height:30px;padding:0 12px;border:1px solid var(--line-2,#d3d3cc);border-radius:8px;background:var(--surface,#fff);font:inherit;font-size:12.5px;cursor:pointer}
.ag-leg{display:flex;gap:14px;flex-wrap:wrap;font-size:12px;color:var(--muted,#7f7f78)}.ag-leg span{display:inline-flex;gap:6px;align-items:center}
.ag-leg i{width:14px;height:10px;border-radius:3px;border:1.5px solid var(--line-2,#d3d3cc);display:inline-block}
.ag-leg .a{border-color:var(--moss-deep,#5c7a2c)}.ag-leg .f{border-color:var(--warn,#a86a12);border-style:dashed}.ag-leg .x{border-color:var(--bad,#b83a4b)}.ag-leg .c{border-color:var(--dim,#a6a69f)}.ag-leg .n{opacity:.45;border-style:dotted}
.ag-tl{border:1px solid var(--line,#e4e4df);border-radius:12px;background:var(--surface,#fff);padding:10px 12px;display:grid;gap:4px}
.ag-tl-row{display:grid;grid-template-columns:150px 1fr 64px;gap:8px;align-items:center;font-size:11.5px}
.ag-tl-row span:first-child{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ag-tl-bar{position:relative;height:10px;background:var(--bg-2,#f7f7f4);border-radius:5px}
.ag-tl-bar b{position:absolute;top:0;height:10px;border-radius:5px;background:var(--moss,#7d9a45);min-width:3px}
.ag-tl-bar b.fb{background:var(--warn,#a86a12)}.ag-tl-bar b.bad{background:var(--bad,#b83a4b)}.ag-tl-bar b.model{background:var(--moss-pale,#c3d697)}.ag-tl-bar b.run{background:repeating-linear-gradient(90deg,var(--moss,#7d9a45) 0 6px,var(--moss-pale,#c3d697) 6px 10px)}
.ag-miss{border:1px dashed var(--line-2,#d3d3cc);border-radius:10px;padding:8px 12px;font-size:12.5px;color:var(--body-2,#3b3b36)}
.ag-miss summary{cursor:pointer;font-weight:600}.ag-miss ul{margin:6px 0 0;padding-left:18px}
.ag-empty{padding:34px 16px;text-align:center;color:var(--muted,#7f7f78)}
.ag-err{color:var(--bad,#b83a4b);font-size:12.5px}`;
  function addCss() { if (document.getElementById('ag-css')) return; const s = document.createElement('style'); s.id = 'ag-css'; s.textContent = CSS; document.head.appendChild(s); }

  // ---------- data ----------
  async function q(p) { const { data, error } = await p; if (error) throw error; return data || []; }
  async function softq(p) { try { return { rows: await q(p), denied: false }; } catch (e) { return { rows: [], denied: /permission|row-level|42501|JWT/i.test(e.message || ''), err: e.message }; } }

  async function load(db, scope) {
    let runs = [], calls = [], jobs = [], notes = [];
    if (scope.run) {
      const r = await softq(db.from('agent_runs').select('*').eq('id', scope.run));
      if (r.rows[0] && r.rows[0].job_id) return load(db, { job: r.rows[0].job_id });
      runs = r.rows;
      const c = runs.length ? await softq(db.from('ai_calls').select('*').eq('agent_run_id', scope.run).order('created_at')) : { rows: [] };
      calls = c.rows; if (c.denied) notes.push('calls');
    } else if (scope.job) {
      const [r, c, j] = await Promise.all([
        softq(db.from('agent_runs').select('*').eq('job_id', scope.job).order('started_at')),
        softq(db.from('ai_calls').select('*').eq('job_id', scope.job).order('created_at')),
        softq(db.from('jobs').select('id,kind,status,attempts,error,created_at,updated_at').eq('id', scope.job))]);
      runs = r.rows; calls = c.rows; jobs = j.rows;
      // calls logged with the run id but not the job id
      const ids = runs.map(x => x.id).filter(id => !calls.some(c2 => c2.agent_run_id === id));
      if (ids.length) { const more = await softq(db.from('ai_calls').select('*').in('agent_run_id', ids).order('created_at')); calls = calls.concat(more.rows.filter(m => !calls.some(c2 => c2.id === m.id))); }
      if (c.denied) notes.push('calls');
    } else {
      const since = new Date(Date.now() - (scope.recentMin || 30) * 6e4).toISOString();
      const [r, c] = await Promise.all([
        softq(db.from('agent_runs').select('*').gte('started_at', since).order('started_at', { ascending: false }).limit(150)),
        softq(db.from('ai_calls').select('*').gte('created_at', since).order('created_at', { ascending: false }).limit(400))]);
      runs = r.rows.reverse(); calls = c.rows.reverse();
      if (c.denied) notes.push('calls');
      const jobIds = [...new Set([...runs.map(x => x.job_id), ...calls.map(x => x.job_id)].filter(Boolean))];
      if (jobIds.length) jobs = (await softq(db.from('jobs').select('id,kind,status,attempts,error,created_at,updated_at').in('id', jobIds))).rows;
    }
    return { runs, calls, jobs, notes };
  }

  // ---------- model: requests (jobs) → agent runs → model attempts ----------
  function build(data) {
    const { jobs } = data;
    const runs = [...data.runs].sort((x, y) => t(x.started_at) - t(y.started_at));
    const calls = [...data.calls].sort((x, y) => t(x.created_at) - t(y.created_at) || (x.attempt || 1) - (y.attempt || 1));
    const groups = new Map();
    const groupOf = (jobId, fallbackKey) => {
      const key = jobId || fallbackKey;
      if (!groups.has(key)) groups.set(key, { key, job: jobs.find(j => j.id === jobId) || (jobId ? { id: jobId } : null), runs: [], loose: [] });
      return groups.get(key);
    };
    runs.forEach(r => groupOf(r.job_id, 'run:' + r.id).runs.push({ run: r, calls: [] }));
    calls.forEach(c => {
      for (const g of groups.values()) { const it = g.runs.find(x => x.run.id === c.agent_run_id); if (it) { it.calls.push(c); return; } }
      groupOf(c.job_id, c.agent_run_id ? 'run:' + c.agent_run_id : 'direct').loose.push(c);
    });
    const list = [...groups.values()];
    list.forEach(g => {
      const starts = [...g.runs.map(x => t(x.run.started_at)), ...g.loose.map(c => t(c.created_at)), ...g.runs.flatMap(x => x.calls.map(c => t(c.created_at)))].filter(Boolean);
      g.start = starts.length ? Math.min(...starts) : 0;
    });
    return list.sort((a, b) => a.start - b.start);
  }
  const isBadCall = c => !!c.error;
  const runClass = r => r.status === 'failed' || r.status === 'blocked' ? 'bad' : r.status === 'running' ? 'run' : '';

  // ---------- draw ----------
  const cut = (v, n) => { v = String(v ?? ''); n = Math.floor(n); return v.length > n ? v.slice(0, n - 1) + '…' : v; };
  const W = { col: [12, 200, 470], node: [160, 180, 200], h: 50, gap: 12 };
  function svgFor(groups, seen, sel) {
    let y = 14, nodes = '', edges = '';
    const node = (id, x, w, yy, cls, head, sub) => {
      const fresh = seen && !seen.has(id) ? ' fresh' : '';
      nodes += `<g class="ag-node ${cls}${fresh}${sel === id ? ' sel' : ''}" data-node="${esc(id)}" tabindex="0" role="button" aria-label="${esc(head)}"><rect x="${x}" y="${yy}" width="${w}" height="${W.h}" rx="9"/>
        <text class="h" x="${x + 10}" y="${yy + 20}">${esc(cut(head, w / 7.4))}</text><text x="${x + 10}" y="${yy + 37}">${esc(cut(sub, w / 6.4))}</text><title>${esc(head)} · ${esc(sub)}</title></g>`;
    };
    const edge = (x1, y1, x2, y2, cls, label) => {
      const mx = (x1 + x2) / 2;
      edges += `<path class="ag-edge ${cls || ''}" d="M${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}"/>`;
      if (label) edges += `<text class="ag-elabel" x="${mx}" y="${(y1 + y2) / 2 - 6}" text-anchor="middle">${esc(label)}</text>`;
    };
    groups.forEach(g => {
      const rows = g.runs.reduce((a, x) => a + Math.max(1, x.calls.length), 0) + g.loose.length || 1;
      const top = y, height = rows * (W.h + W.gap) - W.gap;
      const ry = top + height / 2 - W.h / 2, rid = 'g:' + g.key;
      const j = g.job;
      const rootHead = j ? (j.kind || 'request') : g.key === 'direct' ? 'direct llm() calls' : 'request';
      const rootSub = j ? `${j.status || ''}${j.attempts > 1 ? ' · try ' + j.attempts : ''} · ${hm(new Date(g.start).toISOString())}` : hm(g.start ? new Date(g.start).toISOString() : null);
      node(rid, W.col[0], W.node[0], ry, 'root' + (j && j.status === 'failed' ? ' bad' : ''), rootHead, rootSub);
      let yy = top;
      g.runs.forEach(({ run: r, calls }) => {
        const n = Math.max(1, calls.length), blockH = n * (W.h + W.gap) - W.gap, ay = yy + blockH / 2 - W.h / 2, aid = 'r:' + r.id;
        const tokens = calls.reduce((s, c) => s + (c.tokens_in || 0) + (c.tokens_out || 0), 0);
        node(aid, W.col[1], W.node[1], ay, 'agent ' + runClass(r), r.agent, `${r.status}${r.status === 'blocked' ? ' · ' + (r.note || '') : ''} · ${ms(runMs(r))}${tokens ? ' · ' + tok(tokens) : ''}`);
        edge(W.col[0] + W.node[0], ry + W.h / 2, W.col[1], ay + W.h / 2, runClass(r) === 'bad' ? 'bad' : '');
        let cy = yy;
        calls.forEach((c, i) => {
          const cls = isBadCall(c) ? 'bad' : c.fallback ? 'fb' : c.cached ? 'cache' : '';
          node('c:' + c.id, W.col[2], W.node[2], cy, 'model ' + cls, `${c.provider || '?'} · ${c.model || '?'}`, isBadCall(c) ? `${c.status ?? 'error'} · ${c.error}` : `${c.cached ? 'cache hit' : tok((c.tokens_in || 0) + (c.tokens_out || 0))} · ${ms(c.ms)}`);
          const prev = calls[i - 1];
          const label = c.fallback ? `${prev && prev.status != null ? (prev.status === 0 ? 'timeout' : prev.status) + ' → ' : ''}fallback` : '';
          edge(W.col[1] + W.node[1], ay + W.h / 2, W.col[2], cy + W.h / 2, cls === 'bad' ? 'bad' : c.fallback ? 'fb' : '', label);
          cy += W.h + W.gap;
        });
        yy += blockH + W.gap;
      });
      g.loose.forEach(c => {
        const cls = isBadCall(c) ? 'bad' : c.fallback ? 'fb' : c.cached ? 'cache' : '';
        node('c:' + c.id, W.col[2], W.node[2], yy, 'model ' + cls, `${c.provider || '?'} · ${c.model || '?'}`, isBadCall(c) ? `${c.status ?? 'error'} · ${c.error}` : `${c.agent || c.job_class || ''} · ${ms(c.ms)}`);
        edge(W.col[0] + W.node[0], ry + W.h / 2, W.col[2], yy + W.h / 2, cls === 'bad' ? 'bad' : c.fallback ? 'fb' : '', c.fallback ? 'fallback' : '');
        yy += W.h + W.gap;
      });
      y = top + height + 26;
    });
    const width = W.col[2] + W.node[2] + 16;
    return `<svg viewBox="0 0 ${width} ${y}" style="width:100%;height:auto;max-width:${width}px" role="img" aria-label="Agent graph">${edges}${nodes}</svg>`;
  }

  function limitsFor(groups, oneRequest) {
    if (!oneRequest) {
      const runs = groups.reduce((a, g) => a + g.runs.length, 0), calls = groups.reduce((a, g) => a + g.runs.reduce((s, x) => s + x.calls.length, 0) + g.loose.length, 0);
      return `<div><small>Requests</small><b>${groups.length}</b></div><div><small>Agent runs</small><b>${runs}</b></div><div><small>Model calls</small><b>${calls}</b></div><div><small>Fallbacks</small><b>${groups.reduce((a, g) => a + g.runs.reduce((s, x) => s + x.calls.filter(c => c.fallback).length, 0) + g.loose.filter(c => c.fallback).length, 0)}</b></div>`;
    }
    const g = groups[0] || { runs: [], loose: [] };
    const n = g.runs.length, ends = g.runs.map(x => x.run.finished_at ? t(x.run.finished_at) : Date.now()), secs = n ? Math.round((Math.max(...ends) - g.start) / 1000) : 0;
    const cell = (label, v, max) => `<div class="${v >= max ? 'over' : v >= max * .75 ? 'near' : ''}"><small>${label}</small><b>${v} / ${max}</b></div>`;
    return cell('Agent calls', n, LIMITS.calls) + cell('Time (s)', secs, LIMITS.seconds) +
      `<div class="na" title="Needs agent_runs.parent_run_id"><small>Depth</small><b>– / ${LIMITS.depth}</b></div><div class="na" title="Remote (peer) calls are not logged yet"><small>Remote</small><b>– / ${LIMITS.remote}</b></div>`;
  }

  function timelineFor(groups) {
    const items = [];
    groups.forEach(g => {
      g.runs.forEach(({ run: r, calls }) => {
        items.push({ label: r.agent, a: t(r.started_at), b: r.finished_at ? t(r.finished_at) : Date.now(), cls: runClass(r) || '', d: runMs(r) });
        calls.forEach(c => { const b = t(c.created_at), a = b - (c.ms || 0); items.push({ label: '  ' + (c.model || c.provider || 'model'), a, b, cls: isBadCall(c) ? 'bad' : c.fallback ? 'fb' : 'model', d: c.ms }); });
      });
      g.loose.forEach(c => { const b = t(c.created_at), a = b - (c.ms || 0); items.push({ label: c.model || c.provider || 'model', a, b, cls: isBadCall(c) ? 'bad' : c.fallback ? 'fb' : 'model', d: c.ms }); });
    });
    if (!items.length) return '';
    const lo = Math.min(...items.map(i => i.a)), hi = Math.max(...items.map(i => i.b), lo + 1);
    return `<div class="ag-tl" aria-label="Timeline">${items.slice(0, 60).map(i => `<div class="ag-tl-row"><span title="${esc(i.label.trim())}">${esc(i.label)}</span><div class="ag-tl-bar"><b class="${i.cls}" style="left:${((i.a - lo) / (hi - lo) * 100).toFixed(2)}%;width:${Math.max(.6, (i.b - i.a) / (hi - lo) * 100).toFixed(2)}%"></b></div><span>${ms(i.d)}</span></div>`).join('')}</div>`;
  }

  function detailFor(id, data) {
    if (!id) return '<p class="ag-empty" style="padding:16px 4px">Click a box to see its input, output and cost. Keys, sly_data and personal fields are always hidden.</p>';
    const [kind, key] = [id.slice(0, 2), id.slice(2)];
    let title = '', rows = [], payload = null;
    if (kind === 'r:') {
      const r = data.runs.find(x => x.id === key); if (!r) return '';
      const calls = data.calls.filter(c => c.agent_run_id === r.id);
      title = `${r.agent} · ${r.status}`;
      rows = [['Started', hm(r.started_at)], ['Took', ms(runMs(r))], ['Job class', r.job_class || '–'], ['Model calls', calls.length], ['Tokens', calls.reduce((s, c) => s + (c.tokens_in || 0) + (c.tokens_out || 0), 0)], ['Note', r.note || '–']];
      payload = { input: redact(r.input), output: redact(r.output) };
    } else if (kind === 'c:') {
      const c = data.calls.find(x => x.id === key); if (!c) return '';
      title = `${c.provider} · ${c.model}`;
      rows = [['Agent', c.agent || '–'], ['Job class', c.job_class || '–'], ['Attempt', c.attempt ?? 1], ['Fallback', c.fallback ? 'yes, not the first model' : 'no'], ['HTTP status', c.status == null ? '–' : c.status === 0 ? 'timeout / network' : c.status],
        ['Tokens in / out', `${c.tokens_in ?? '–'} / ${c.tokens_out ?? '–'}`], ['Time', ms(c.ms)], ['Cached', c.cached ? 'yes' : 'no'], ['Error', c.error || '–'], ['At', hm(c.created_at)]];
      payload = redact({ provider: c.provider, model: c.model, agent: c.agent, job_class: c.job_class, attempt: c.attempt, fallback: c.fallback, status: c.status, tokens_in: c.tokens_in, tokens_out: c.tokens_out, ms: c.ms, cached: c.cached, error: c.error });
    } else {
      const g = data.jobs.find(j => 'g:' + j.id === id);
      title = g ? `Request · ${g.kind}` : 'Request';
      rows = g ? [['Status', g.status], ['Tries', g.attempts], ['Created', hm(g.created_at)], ['Error', g.error || '–']] : [['Note', 'No job row (direct llm() calls, or jobs are admin-only).']];
      payload = g ? redact(g) : null;
    }
    return `<h4>${esc(title)}</h4><dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
      ${payload ? `<pre>${esc(JSON.stringify(payload, null, 2))}</pre><button class="ag-btn" type="button" data-ag-copy>Copy as JSON</button>` : ''}`;
  }

  const MISSING = [
    ['Who called whom', 'agent_runs has no parent_run_id, so every agent hangs off its request; depth cannot be counted.'],
    ['Tools and actions', 'MCP tool calls and actions (writes) are not logged in their own rows yet, so they cannot be drawn as tool / action boxes.'],
    ['Peers and remote calls', 'calls to other sites\' agents are not logged, so the Remote limit shows "–".'],
    ['Live updates', 'Realtime is not turned on for agent_runs / ai_calls; the panel polls every few seconds instead.'],
    ['Model call ↔ run link', 'ai_calls rows only join a run when llm() is given agent_run_id; calls without it show under "direct llm() calls".'],
    ['Server-side redaction', 'input / output JSON is hidden here on screen, but a rule or view that never stores sly_data, keys or emails would be safer.']
  ];

  // ---------- mount ----------
  function mount(el, opts = {}) {
    addCss();
    const st = { scope: opts.scope || { recentMin: 30 }, pollMs: opts.pollMs || 3000, data: { runs: [], calls: [], jobs: [], notes: [] }, seen: null, sel: null, timer: null, sig: '', err: '', at: null, live: true };
    const db = () => (opts.client || (window.IB.api && IB.api.client()));
    el.innerHTML = `<div class="ag"><div class="ag-top"><span class="ag-live" data-ag-live><i></i><span>Live</span></span><span class="ag-err" data-ag-err role="status"></span><span style="flex:1"></span>
        <button class="ag-btn" type="button" data-ag-pause>Pause</button><button class="ag-btn" type="button" data-ag-refresh>Refresh</button></div>
      <div class="ag-lim" data-ag-lim></div>
      <div class="ag-leg"><span><i class="a"></i>agent</span><span><i></i>model call</span><span><i class="f"></i>fallback</span><span><i class="c"></i>cache hit</span><span><i class="x"></i>failed / blocked</span><span title="Not logged yet"><i class="n"></i>tool · action · peer (not logged yet)</span></div>
      <div class="ag-wrap"><div class="ag-canvas" data-ag-canvas></div><aside class="ag-side" data-ag-side aria-live="polite"></aside></div>
      <div data-ag-tl></div>
      <details class="ag-miss"><summary>What the logs do not have yet</summary><ul>${MISSING.map(([a, b]) => `<li><b>${esc(a)}:</b> ${esc(b)}</li>`).join('')}</ul></details></div>`;
    const $ = s => el.querySelector(s);

    function draw() {
      const groups = build(st.data);
      const one = !!(st.scope.job || st.scope.run);
      $('[data-ag-lim]').innerHTML = limitsFor(groups, one);
      const empty = !st.data.runs.length && !st.data.calls.length;
      $('[data-ag-canvas]').innerHTML = empty ? `<div class="ag-empty">${st.err ? 'Could not load the logs.' : one ? 'No agent runs for this request yet. It updates by itself when they start.' : `No agent runs or model calls in the last ${st.scope.recentMin || 30} minutes. They appear here as soon as the server agents work.`}${st.data.notes.includes('calls') ? '<br>Model calls are visible to admins only.' : ''}</div>`
        : svgFor(groups, st.seen, st.sel);
      $('[data-ag-tl]').innerHTML = timelineFor(groups);
      $('[data-ag-side]').innerHTML = detailFor(st.sel, st.data) + (st.data.notes.includes('calls') && !empty ? '<p class="ag-err">Model calls are visible to admins only.</p>' : '');
      const live = $('[data-ag-live]'); live.classList.toggle('off', !st.live);
      live.lastElementChild.textContent = st.live ? `Live · updated ${st.at ? hm(new Date(st.at).toISOString()) : '…'}` : 'Paused';
      $('[data-ag-err]').textContent = st.err;
    }
    async function tick() {
      try {
        const client = db(); if (!client) throw new Error('Not connected to the database.');
        const d = await load(client, st.scope);
        const sig = JSON.stringify([d.runs.map(r => [r.id, r.status, r.finished_at]), d.calls.map(c => c.id), d.jobs.map(j => [j.id, j.status])]);
        const prevIds = st.seen === null ? null : new Set([...st.data.runs.map(r => 'r:' + r.id), ...st.data.calls.map(c => 'c:' + c.id), ...build(st.data).map(g => 'g:' + g.key)]);
        st.data = d; st.err = ''; st.at = Date.now();
        st.seen = prevIds;   // null on the first draw, so nothing flashes
        if (sig !== st.sig || prevIds === null) { st.sig = sig; draw(); st.seen = new Set([...st.data.runs.map(r => 'r:' + r.id), ...st.data.calls.map(c => 'c:' + c.id), ...build(st.data).map(g => 'g:' + g.key)]); }
        else { const live = $('[data-ag-live]'); live.lastElementChild.textContent = `Live · updated ${hm(new Date(st.at).toISOString())}`; }
      } catch (e) { st.err = e.message || String(e); draw(); }
    }
    function loop() { clearTimeout(st.timer); if (!st.live) return; st.timer = setTimeout(async () => { if (!document.hidden) await tick(); loop(); }, st.pollMs); }

    el.addEventListener('click', e => {
      const n = e.target.closest('[data-node]'); if (n) { st.sel = n.dataset.node; st.seen = null; draw(); st.seen = new Set([...st.data.runs.map(r => 'r:' + r.id), ...st.data.calls.map(c => 'c:' + c.id), ...build(st.data).map(g => 'g:' + g.key)]); return; }
      if (e.target.closest('[data-ag-refresh]')) { tick(); return; }
      if (e.target.closest('[data-ag-pause]')) { st.live = !st.live; e.target.closest('[data-ag-pause]').textContent = st.live ? 'Pause' : 'Resume'; draw(); if (st.live) { tick(); loop(); } return; }
      if (e.target.closest('[data-ag-copy]')) { const pre = el.querySelector('.ag-side pre'); if (pre) { try { navigator.clipboard.writeText(pre.textContent); } catch (err) {} e.target.textContent = 'Copied'; } }
    });
    el.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-node]')) { e.preventDefault(); e.target.dispatchEvent(new MouseEvent('click', { bubbles: true })); } });

    draw(); tick().then(loop);
    return {
      setScope(scope) { st.scope = scope; st.sel = null; st.seen = null; st.sig = ''; tick(); },
      refresh: tick,
      stop() { st.live = false; clearTimeout(st.timer); },
      get state() { return st; }
    };
  }

  window.IB.agentGraph = { mount, redact, build };
})();
