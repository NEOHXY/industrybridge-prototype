/* IndustryBridge · mentor, organiser and admin screens on Supabase (T2.9 / #31).
 * Loaded after the main script in index.html. Screens (from screens.html):
 *   S20 Mentor desk: invites, slots, review queue (tagged feedback).
 *   S23 Program management: my programs, submissions and scores, participants, mentors.
 *   S24 Sponsors and S25 Library: the sponsor charts and the organiser library read hackathon_library;
 *       the outreach board reads and writes sponsor_outreach.
 *   S33 Review queue (admin): scraped events, programs waiting for review, sources, mentor applications,
 *       claims, outreach drafts. Role requests have no table yet ("coming soon").
 *   S34 Agent run log (admin): agent_runs and their ai_calls.
 *   S36 Grant roles (admin): users from profile_cards, roles in user_roles (admin-only writes).
 * Team rules: other people come from `profile_cards` (no email); new accounts are student only and every
 * other role is given here by an admin. Nothing in this file calls an AI model: AI work runs on the server.
 */
(() => {
  if (typeof MEETUP !== 'undefined' && MEETUP) return;
  if (!window.IB || !IB.api) return;

  const db = () => IB.api.client();
  const T = { cards: {}, managed: [], mgCur: null, lib: false, mentor: undefined, rv: 'events', runs: [], runFilter: { agent: '', status: '' }, roleQ: '' };
  window.IB.staff = T;

  // ---------- helpers ----------
  const nice = e => /row-level security|permission denied|42501/i.test(e.message + ' ' + (e.code || '')) ? 'you do not have access to do this. Ask an admin if you need it.' : e.message;
  const q = async (p, what) => { const { data, error } = await p; if (error) throw new Error((what ? what + ': ' : '') + nice(error)); return data; };
  const soft = async (p, fallback = []) => { try { return await q(p); } catch (e) { console.warn(e.message); return fallback; } };
  const meId = () => ME && ME.id;
  const has = r => MY_ROLES.includes(r);
  const d = iso => { if (!iso) return '–'; const x = new Date(iso); return isNaN(x) ? '–' : `${x.getDate()} ${MON_S[x.getMonth()]} ${x.getFullYear()}`; };
  const dt = iso => { if (!iso) return '–'; const x = new Date(iso); return isNaN(x) ? '–' : `${d(iso)}, ${x.toLocaleTimeString('en-MY', { hour: '2-digit', minute: '2-digit' })}`; };
  const nameOf = id => (T.cards[id] && T.cards[id].full_name) || (ME && id === ME.id ? myName() : 'Unknown user');
  const empty = t => `<div class="empty">${t}</div>`;
  const soon = (what, why) => `<div class="card panel st-soon"><span class="badge warn">Coming soon</span><b>${esc(what)}</b><p class="muted">${why}</p></div>`;
  const badge = (s, map) => `<span class="badge ${map[s] || ''}">${esc(String(s).replace(/_/g, ' '))}</span>`;
  const ST = { pending: 'warn', new: 'warn', review: 'warn', requested: 'warn', invited: 'warn', submitted: 'warn', judging: 'warn', running: 'warn', open: 'ok',
    approved: 'ok', accepted: 'ok', published: 'ok', active: 'ok', done: 'ok', advanced: 'ok', winner: 'ok', booked: 'ok',
    rejected: 'bad', declined: 'bad', failed: 'bad', blocked: 'bad', cancelled: 'bad', duplicate: '', paused: '', held: '' };
  const cardsOf = async ids => { try { return await IB.api.cards(ids); } catch (e) { console.warn(e.message); return []; } };
  async function loadCards(ids) {
    const need = [...new Set(ids.filter(Boolean))].filter(id => !T.cards[id]);
    if (!need.length) return;
    (await cardsOf(need)).forEach(c => { T.cards[c.id] = c; });
  }
  const busy = (b, on, label) => { if (!b) return; b.disabled = on; if (label) b.textContent = label; };

  // ---------- page plumbing: new views, nav links, routing ----------
  const css = document.createElement('style');
  css.textContent = `
.st-grid{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(0,1fr);gap:16px;align-items:start}
@media (max-width:900px){.st-grid{grid-template-columns:1fr}}
.st-list{display:grid;gap:10px}
.st-row{display:flex;gap:12px;align-items:center;justify-content:space-between;padding:12px 14px;border:1px solid var(--line);border-radius:10px;background:var(--bg)}
.st-row>div{min-width:0}.st-row b{display:block;font-size:13.5px}.st-row small{display:block;color:var(--muted);font-size:12px;margin-top:2px}
.st-acts{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;flex-shrink:0}
.st-form{display:grid;gap:12px}.st-form .two{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.st-soon{display:grid;gap:6px;justify-items:start}.st-soon p{margin:0;font-size:13px}
.st-tools{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:12px}
.st-tools .text-input,.st-tools .field-select{height:38px;max-width:280px}
.st-json{max-height:260px;overflow:auto;background:var(--bg-2);border:1px solid var(--line);border-radius:8px;padding:10px;font:12px/1.5 var(--font-mono);white-space:pre-wrap;word-break:break-word}
.st-roles{display:flex;gap:6px;flex-wrap:wrap}
.st-role{height:28px;padding:0 10px;border:1px solid var(--line-2);border-radius:14px;font-size:12px;background:var(--bg);cursor:pointer}
.st-role.on{background:var(--ok-soft);border-color:var(--ok-line);color:var(--ok);font-weight:600}
.st-role[disabled]{opacity:.55;cursor:default}
.st-msg{font-size:12.5px;margin:0;color:var(--muted)}.st-msg.bad{color:var(--bad)}
.st-pick{display:flex;gap:10px;align-items:center;flex-wrap:wrap}`;
  document.head.appendChild(css);

  const head = (crumb, soft1, title, sub) => `<header class="phead"><div class="phead-main"><span class="eyebrow"><span>${crumb}</span></span>
    <h1 class="page-title"><span class="soft">${soft1}</span> ${title}</h1><p class="page-sub">${sub}</p></div></header>`;
  const NEW_VIEWS = {
    mentor: head('IB / Mentor desk', 'Mentor', 'desk', 'Your program invites, your free slots and the submissions waiting for your feedback.') + '<div id="md-body"></div>',
    'admin-review': head('IB / Admin', 'Review', 'queue', 'Everything that needs a person before it goes live: found events, sources, mentor applications, claims and outreach drafts.') + '<div id="rq-body"></div>',
    'admin-runs': head('IB / Admin', 'Agent', 'run log', 'Every agent run on the server, newest first. Open one to see its input, output and AI calls.') + '<div id="ar-body"></div>',
    'admin-roles': head('IB / Admin', 'Grant', 'roles', 'New accounts are students. Give other roles here; changes apply the next time the person signs in.') + '<div id="gr-body"></div>'
  };
  const anchor = $('#view-bridge-admin');
  Object.entries(NEW_VIEWS).forEach(([v, html]) => {
    const s = document.createElement('section'); s.className = 'view'; s.id = 'view-' + v; s.hidden = true;
    s.innerHTML = `<div class="wrap">${html}</div>`; anchor.after(s);
    VIEWS.push(v);
  });
  Object.assign(VIEW_ROLES, { mentor: ['mentor'], 'admin-review': ['admin'], 'admin-runs': ['admin'], 'admin-roles': ['admin'] });
  HOME.mentor = 'mentor';
  // nav: mentor and admin links; organisers (client) also get Sponsors
  const nav = $('.mainnav');
  const link = (v, label, roles) => { const a = document.createElement('a'); a.href = '#' + v; a.dataset.nav = v; a.dataset.role = roles; a.hidden = true; a.textContent = label; nav.appendChild(a); };
  link('mentor', 'Mentor desk', 'mentor'); link('admin-review', 'Review queue', 'admin'); link('admin-runs', 'Agent runs', 'admin'); link('admin-roles', 'Roles', 'admin');
  $('a[data-nav="discover"]')?.setAttribute('data-role', 'student client admin mentor');
  $('a[data-nav="sponsors"]')?.setAttribute('data-role', 'admin client');

  const RENDER = {
    mentor: () => renderMentor(), 'studio-manage': () => renderManageDB(), sponsors: () => loadSponsorsDB(),
    discover: () => { if (isOrg()) loadLibrary(); }, 'admin-review': () => renderReview(), 'admin-runs': () => renderRuns(), 'admin-roles': () => renderRoles()
  };
  const route0 = route;
  route = function (v) {
    route0(v);
    const cur = document.body.dataset.view;
    if (ME && RENDER[cur]) RENDER[cur]();
  };
  IB.api.onAuth(ev => { if (ev === 'SIGNED_OUT') { T.cards = {}; T.managed = []; T.mgCur = null; T.mentor = undefined; T.lib = false; } });
  // the page may already have signed someone in before this file ran: redraw the nav for the active role
  if (role) { setRole(role); route(); }

  // ---------- S25 / S24: library and sponsor charts from hackathon_library ----------
  function libRow(a, spEv) {
    let date = a.held_on;
    if (!date) { const y = (String(a.date_label || '').match(/(20\d\d)/) || [])[1] || '2024'; const m = MON_S.findIndex(x => new RegExp(x, 'i').test(a.date_label || '')); date = m >= 0 ? `${y}-${String(m + 1).padStart(2, '0')}` : y; }
    const [y, m, dd] = date.split('-'), year = +y, month = m ? +m - 1 : null, day = dd ? +dd : null;
    const when = day ? new Date(year, month, day) : month != null ? new Date(year, month, 1) : new Date(year, 0, 1);
    const sponsors = spEv.filter(x => x.hackathon_id === a.id).map(x => x.sponsors && x.sponsors.name).filter(Boolean);
    return { date, title: a.title, organiser: a.organiser || '', sponsors, type: a.kind || a.type || 'Hackathon', city: a.city || '', topic: a.topic || 'Other',
      participants: a.participants || '', prize: a.prize || '', winner: a.winner || '', src: a.source_url || '', year, month, day, when,
      sortKey: date.padEnd(10, '-00'), status: when > new Date() ? 'Upcoming' : 'Completed',
      host: (() => { try { return new URL(a.source_url).hostname.replace(/^www\d?\./, ''); } catch (e) { return ''; } })(), id: 'ar-' + (a.code || a.id) };
  }
  async function loadLibrary() {
    if (T.lib) return;
    T.lib = true;
    const [lib, spEv] = await Promise.all([soft(db().from('hackathon_library').select('*')), soft(db().from('sponsor_events').select('hackathon_id, sponsors(name)'))]);
    if (!lib.length) { T.lib = false; return; }
    HACKATHON_ARCHIVE.splice(0, HACKATHON_ARCHIVE.length, ...lib.map(a => libRow(a, spEv)));
    try { renderCards(); } catch (e) { console.warn(e); }
    try { renderSponsors(); } catch (e) { console.warn(e); }
  }

  // ---------- S24: the outreach board on sponsor_outreach ----------
  const STAGE_DB = { todo: 'to_contact', intro: 'intro_sent', talks: 'in_talks', committed: 'committed', later: 'not_now' };
  const STAGE_PAGE = Object.fromEntries(Object.entries(STAGE_DB).map(([a, b]) => [b, a]));
  async function loadManaged() {
    let p = db().from('programs').select('id,code,name,status,kind,format,deadline_registration,deadline_submission,ends_on,host_id,review_status').order('created_at', { ascending: false });
    if (!has('admin')) p = p.eq('host_id', meId());
    T.managed = await soft(p);
    if (!T.managed.find(x => x.id === T.mgCur)) T.mgCur = T.managed[0] ? T.managed[0].id : null;
    return T.managed;
  }
  async function loadSponsorsDB() {
    await loadLibrary();
    const rows = await soft(db().from('sponsor_outreach').select('id,stage,contact,message,sponsor_id,program_id,sponsors(name),programs(name)').order('updated_at', { ascending: false }));
    OUTREACH.splice(0, OUTREACH.length, ...rows.map(r => ({ sp: r.sponsors ? r.sponsors.name : 'Sponsor', ev: r.programs ? r.programs.name : '', stage: STAGE_PAGE[r.stage] || 'todo', contact: r.contact || '', dbId: r.id })));
    try { renderOutreach(); } catch (e) { console.warn(e); }
  }
  // stage change: save first (capture runs before the page's own handler, which then moves the card)
  $('#view-sponsors').addEventListener('change', async e => {
    const sel = e.target.closest('[data-sp-stage]'); if (!sel || !ME) return;
    const o = OUTREACH[+sel.dataset.spStage]; if (!o || !o.dbId) return;
    try { await q(db().from('sponsor_outreach').update({ stage: STAGE_DB[sel.value] }).eq('id', o.dbId), 'Outreach'); }
    catch (err) { toast(err.message); loadSponsorsDB(); }
  }, true);
  // "Add to my board" from a sponsor intro: it belongs to one of my programs
  $('#modal-body').addEventListener('click', async e => {
    const send = e.target.closest('#sp-send'); if (!send || !ME) return;
    e.preventDefault(); e.stopPropagation();
    const s = spByKey(send.dataset.k), contact = ($('#sp-contact') || {}).value || '', message = ($('#sp-msg') || {}).value || '';
    await loadManaged();
    const prog = T.managed.find(x => x.id === T.mgCur);
    if (!prog) { toast('Host a program first: outreach belongs to one of your programs.'); return; }
    try {
      const sp = await q(db().from('sponsors').select('id').eq('name', s.n).maybeSingle(), 'Sponsor');
      if (!sp) throw new Error(`${s.n} is not in the sponsor list yet.`);
      await q(db().from('sponsor_outreach').upsert({ sponsor_id: sp.id, program_id: prog.id, contact: contact.trim() || null, message: message || null, created_by: meId() }, { onConflict: 'sponsor_id,program_id' }), 'Outreach');
      closeModal(); toast(`${s.n} added to the outreach board for ${prog.name}`);
      try { spRefreshSuggest(); } catch (err) {}
      loadSponsorsDB();
    } catch (err) { toast(err.message); }
  }, true);

  // ---------- S23: program management ----------
  const mg = $('#view-studio-manage .wrap');
  const bin = document.createElement('div'); bin.id = 'mg-demo-bin'; bin.hidden = true;
  const mgBox = document.createElement('div'); mgBox.id = 'mg-db';
  let mgTab = 'submissions';
  async function renderManageDB() {
    if (!mg.contains(bin)) { [...mg.children].forEach(c => bin.appendChild(c)); mg.append(mgBox, bin); }
    mgBox.innerHTML = head('<a href="#studio-plan">Studio</a> / Manage programs', 'Manage', 'programs', 'Teams, submissions, scores and mentors for the programs you host.') + empty('Loading your programs…');
    await loadManaged();
    if (!T.managed.length) {
      mgBox.innerHTML = head('<a href="#studio-plan">Studio</a> / Manage programs', 'Manage', 'programs', 'Teams, submissions, scores and mentors for the programs you host.') +
        empty('You do not host a program yet. A program you create, or a listed event an admin lets you claim, shows up here.');
      return;
    }
    const p = T.managed.find(x => x.id === T.mgCur);
    const [teams, members, subs, invites] = await Promise.all([
      soft(db().from('teams').select('id,team_name,leader_id,created_at').eq('program_id', p.id)),
      soft(db().from('team_members').select('team_id,user_id,role').eq('program_id', p.id)),
      soft(db().from('submissions').select('id,team_id,round,title,description,app_url,video_url,status,submitted_at,receipt_code').eq('program_id', p.id).order('submitted_at', { ascending: false })),
      soft(db().from('mentor_invites').select('id,mentor_id,status,direction,message,created_at').eq('program_id', p.id))
    ]);
    await loadCards([...members.map(m => m.user_id), ...invites.map(i => i.mentor_id)]);
    const teamName = id => (teams.find(t => t.id === id) || {}).team_name || 'Team';
    const waiting = subs.filter(s => s.status === 'submitted').length;
    const opts = T.managed.map(x => `<option value="${x.id}"${x.id === p.id ? ' selected' : ''}>${esc(x.name)}${x.code ? ' · ' + esc(x.code) : ''}</option>`).join('');
    const tabs = [['submissions', 'Submissions'], ['participants', 'Participants'], ['mentors', 'Mentors'], ['outreach', 'Outreach']];
    let body = '';
    if (mgTab === 'submissions') {
      body = subs.length ? `<div class="table-scroll" style="border:1px solid var(--line);border-radius:10px"><table class="stable"><thead><tr><th>Team</th><th>Project</th><th>Submitted</th><th>Status</th><th>Action</th></tr></thead><tbody>
        ${subs.map(s => `<tr><td>${esc(teamName(s.team_id))}</td><td><b>${esc(s.title)}</b><br><small class="muted">${esc(s.round)} · ${esc(s.receipt_code)}</small></td><td>${dt(s.submitted_at)}</td>
          <td><select class="field-select" data-mg-status="${s.id}" aria-label="Status for ${esc(s.title)}" style="height:34px">${['submitted', 'judging', 'advanced', 'held', 'rejected', 'winner'].map(x => `<option${x === s.status ? ' selected' : ''}>${x}</option>`).join('')}</select></td>
          <td><button class="btn ghost sm" type="button" data-mg-score="${s.id}">Review &amp; score</button></td></tr>`).join('')}</tbody></table></div>`
        : empty('No submissions yet. Teams submit from their workspace.');
    } else if (mgTab === 'participants') {
      body = teams.length ? `<div class="st-list">${teams.map(t => { const ms = members.filter(m => m.team_id === t.id);
        return `<div class="st-row"><div><b>${esc(t.team_name)}</b><small>${ms.map(m => esc(nameOf(m.user_id)) + (m.role === 'leader' ? ' (leader)' : '')).join(', ') || 'No members'}</small></div><span class="mtag">${ms.length} member${ms.length === 1 ? '' : 's'}</span></div>`; }).join('')}</div>`
        : empty('No teams have registered yet.');
    } else if (mgTab === 'mentors') {
      const reqs = invites.filter(i => i.status === 'requested');
      body = `<div class="st-grid"><div class="st-list">${invites.length ? invites.map(i => `<div class="st-row"><div><b>${esc(nameOf(i.mentor_id))}</b><small>${i.direction === 'request' ? 'Asked to mentor' : 'Invited by you'} · ${d(i.created_at)}${i.message ? ' · ' + esc(i.message) : ''}</small></div>
          <div class="st-acts">${badge(i.status, ST)}${i.status === 'requested' ? `<button class="btn primary sm" type="button" data-mg-inv="${i.id}" data-to="accepted">Accept</button><button class="btn ghost sm" type="button" data-mg-inv="${i.id}" data-to="rejected">Decline</button>` : ''}</div></div>`).join('')
          : empty('No mentors yet. Invite a verified mentor.')}</div>
        <div class="card panel"><h3 class="panel-title" style="margin-bottom:10px">Invite a mentor</h3><p class="muted" style="font-size:12.5px;margin:0 0 10px">${reqs.length ? `${reqs.length} request${reqs.length > 1 ? 's' : ''} waiting on the left. ` : ''}Only mentors an admin verified are listed.</p>
          <div id="mg-mentor-pick">${empty('Loading mentors…')}</div></div></div>`;
    } else {
      body = `<div class="card panel st-soon"><b>Sponsor outreach</b><p class="muted">Your outreach board lists every sponsor you contact for your programs.</p><a class="btn primary sm" href="#sponsors" data-set-tab="sponsors:outreach">Open the outreach board</a></div>`;
    }
    mgBox.innerHTML = `<header class="phead"><div class="phead-main"><span class="eyebrow"><span><a href="#studio-plan">Studio</a> / Manage programs</span></span>
        <h1 class="page-title">${esc(p.name)}</h1>
        <div class="title-tags">${badge(p.status, { open: 'ok', draft: 'warn', closed: '', archived: '' })}${p.review_status !== 'approved' ? badge('review ' + p.review_status, { 'review pending': 'warn', 'review rejected': 'bad' }) : ''}<span class="mtag">${esc(p.kind)}</span>${p.format ? `<span class="mtag">${esc(p.format)}</span>` : ''}</div></div>
        <div class="phead-aside st-pick"><label class="muted" for="mg-prog" style="font-size:12.5px">Program</label><select class="field-select" id="mg-prog" style="height:38px;max-width:320px">${opts}</select></div></header>
      <div class="statrow"><div class="stat-c"><b>${teams.length}</b><span>Teams</span></div><div class="stat-c"><b>${subs.length}</b><span>Submissions</span></div>
        <div class="stat-c"><b>${waiting}</b><span>Awaiting review</span></div><div class="stat-c"><b>${p.deadline_submission ? d(p.deadline_submission).replace(/ \d{4}$/, '') : '–'}</b><span>Submission due</span></div></div>
      <div class="tabs" role="tablist">${tabs.map(([k, l]) => `<button type="button" role="tab" data-mg-tab="${k}" class="${k === mgTab ? 'on' : ''}" aria-selected="${k === mgTab}">${l}</button>`).join('')}</div>
      <div style="margin-top:16px">${body}</div>`;
    if (mgTab === 'mentors') mentorPicker(p, invites);
  }
  async function mentorPicker(p, invites) {
    const box = $('#mg-mentor-pick'); if (!box) return;
    const ms = (await soft(db().from('mentors').select('user_id,organization,expertise,mentor_type,verified').eq('verified', true))).filter(m => !invites.some(i => i.mentor_id === m.user_id));
    await loadCards(ms.map(m => m.user_id));
    box.innerHTML = ms.length ? `<div class="st-list">${ms.map(m => `<div class="st-row"><div><b>${esc(nameOf(m.user_id))}</b><small>${esc([m.organization, m.expertise].filter(Boolean).join(' · ') || m.mentor_type)}</small></div><button class="btn ghost sm" type="button" data-mg-invite="${m.user_id}">Invite</button></div>`).join('')}</div>`
      : empty('No more verified mentors to invite.');
  }
  mg.parentElement.addEventListener('change', async e => {
    if (e.target.id === 'mg-prog') { T.mgCur = e.target.value; renderManageDB(); return; }
    const s = e.target.closest('[data-mg-status]'); if (!s) return;
    try { await q(db().from('submissions').update({ status: s.value }).eq('id', s.dataset.mgStatus), 'Submission'); toast(`Status set to ${s.value}`); }
    catch (err) { toast(err.message); renderManageDB(); }
  });
  mg.parentElement.addEventListener('click', async e => {
    const t = e.target.closest('[data-mg-tab]'); if (t) { mgTab = t.dataset.mgTab; renderManageDB(); return; }
    const sc = e.target.closest('[data-mg-score]'); if (sc) { openScore(sc.dataset.mgScore); return; }
    const inv = e.target.closest('[data-mg-invite]');
    if (inv) {
      busy(inv, true, 'Inviting…');
      try { await q(db().from('mentor_invites').insert({ program_id: T.mgCur, mentor_id: inv.dataset.mgInvite, direction: 'invite', status: 'invited', created_by: meId() }), 'Invite'); toast('Invite sent'); renderManageDB(); }
      catch (err) { toast(err.message); busy(inv, false, 'Invite'); }
      return;
    }
    const r = e.target.closest('[data-mg-inv]');
    if (r) {
      busy(r, true);
      try { await q(db().from('mentor_invites').update({ status: r.dataset.to, responded_at: new Date().toISOString() }).eq('id', r.dataset.mgInv), 'Mentor request'); renderManageDB(); }
      catch (err) { toast(err.message); busy(r, false); }
    }
  });
  // review one submission: AI first pass (read only), human scores, mentor comments, my score
  async function openScore(id) {
    const [sub] = await soft(db().from('submissions').select('*').eq('id', id));
    if (!sub) { toast('Could not open this submission.'); return; }
    const [scores, comments] = await Promise.all([
      soft(db().from('scores').select('*').eq('submission_id', id).order('judged_at', { ascending: false })),
      soft(db().from('mentor_comments').select('*').eq('submission_id', id).order('created_at', { ascending: false }))]);
    await loadCards([...scores.map(s => s.judge_id), ...comments.map(c => c.author_id)]);
    const scoreRow = s => `<div class="st-row"><div><b>${s.source === 'ai' ? 'AI first pass' : esc(nameOf(s.judge_id))} · ${s.total}/30</b><small>Innovation ${s.innovation} · Creativity ${s.creativity} · Functionality ${s.functionality}${s.recommendation ? ' · ' + esc(s.recommendation) : ''}</small>${s.comments ? `<small>${esc(s.comments)}</small>` : ''}</div><small>${d(s.judged_at)}</small></div>`;
    const num = (k, l) => `<div class="field"><label for="sc-${k}">${l} (0–10)</label><input class="text-input" id="sc-${k}" type="number" min="0" max="10" step="1" required></div>`;
    openModal(`<h2 id="modal-title">${esc(sub.title)}</h2>
      <p class="muted" style="font-size:13px;margin:0">${esc(sub.round)} · ${esc(sub.receipt_code)} · ${dt(sub.submitted_at)}</p>
      ${sub.description ? `<p style="font-size:13.5px">${esc(sub.description)}</p>` : ''}
      <p style="font-size:13px;display:flex;gap:12px;flex-wrap:wrap">${sub.app_url ? `<a href="${esc(sub.app_url)}" target="_blank" rel="noopener">App or repo</a>` : ''}${sub.video_url ? `<a href="${esc(sub.video_url)}" target="_blank" rel="noopener">Demo video</a>` : ''}</p>
      <h3 style="font-size:14.5px">Scores</h3><div class="st-list">${scores.length ? scores.map(scoreRow).join('') : '<p class="muted" style="font-size:13px;margin:0">No scores yet. The AI first pass appears when the jury agents run (#16).</p>'}</div>
      <h3 style="font-size:14.5px">Mentor feedback</h3><div class="st-list">${comments.length ? comments.map(c => `<div class="st-row"><div><b>${esc(nameOf(c.author_id))}${c.tag ? ' · ' + esc(c.tag.replace('_', ' ')) : ''}</b><small>${esc(c.comment)}</small></div><small>${d(c.created_at)}</small></div>`).join('') : '<p class="muted" style="font-size:13px;margin:0">No mentor feedback yet.</p>'}</div>
      <form class="st-form" id="sc-form" novalidate><h3 style="font-size:14.5px;margin:6px 0 0">Your score</h3>
        <div class="two">${num('innovation', 'Innovation')}${num('creativity', 'Creativity')}${num('functionality', 'Functionality')}
          <div class="field"><label for="sc-rec">Recommendation</label><select class="field-select" id="sc-rec"><option value="">None</option><option>advance</option><option>hold</option><option>reject</option></select></div></div>
        <div class="field"><label for="sc-com">Comments for the team</label><textarea class="text-input" id="sc-com" rows="3" style="height:auto"></textarea></div>
        <p class="st-msg" id="sc-msg" role="status"></p>
        <div class="modal-actions"><button type="button" class="btn ghost" data-close>Close</button><button class="btn primary" type="submit">Save score</button></div></form>`, true);
    $('#sc-form').addEventListener('submit', async ev => {
      ev.preventDefault();
      const msg = $('#sc-msg'), v = k => $('#sc-' + k).value.trim(), vals = ['innovation', 'creativity', 'functionality'].map(k => Number(v(k)));
      if (vals.some((x, i) => v(['innovation', 'creativity', 'functionality'][i]) === '' || !Number.isInteger(x) || x < 0 || x > 10)) { msg.textContent = 'Give each part a whole number from 0 to 10.'; msg.classList.add('bad'); return; }
      const b = ev.submitter; busy(b, true, 'Saving…');
      try {
        await q(db().from('scores').insert({ submission_id: id, judge_id: meId(), source: 'human', innovation: vals[0], creativity: vals[1], functionality: vals[2], recommendation: $('#sc-rec').value || null, comments: v('com') || null }), 'Score');
        closeModal(); toast('Score saved'); renderManageDB();
      } catch (err) { msg.textContent = err.message; msg.classList.add('bad'); busy(b, false, 'Save score'); }
    });
  }

  // ---------- S20: mentor desk ----------
  async function renderMentor() {
    const box = $('#md-body'); box.innerHTML = empty('Loading your desk…');
    if (T.mentor === undefined) T.mentor = (await soft(db().from('mentors').select('*').eq('user_id', meId())))[0] || null;
    if (!T.mentor) {
      box.innerHTML = `<div class="card panel" style="max-width:560px"><h3 class="panel-title" style="margin-bottom:6px">Set up your mentor profile</h3>
        <p class="muted" style="font-size:13px;margin:0 0 12px">Organisers see this when they invite mentors. An admin verifies it before you appear in their list.</p>
        <form class="st-form" id="md-setup" novalidate><div class="field"><label for="md-org">Organisation</label><input class="text-input" id="md-org" placeholder="e.g. UTeM, Intel Penang"></div>
          <div class="field"><label for="md-exp">Expertise</label><input class="text-input" id="md-exp" placeholder="e.g. computer vision, product design"></div>
          <div class="field"><label for="md-type">Mentor type</label><select class="field-select" id="md-type"><option value="pro">Industry professional</option><option value="student">Student mentor</option></select></div>
          <p class="st-msg" id="md-msg" role="status"></p><div class="modal-actions"><button class="btn primary" type="submit">Save profile</button></div></form></div>`;
      return;
    }
    const me = meId();
    const [invites, slots, open] = await Promise.all([
      soft(db().from('mentor_invites').select('id,program_id,status,direction,message,created_at,programs(name,code,deadline_submission)').eq('mentor_id', me).order('created_at', { ascending: false })),
      soft(db().from('mentor_slots').select('*').eq('mentor_id', me).order('starts_at')),
      soft(db().from('programs').select('id,name,code').eq('status', 'open'))]);
    const mine = invites.filter(i => i.status === 'accepted').map(i => i.program_id);
    const subs = mine.length ? await soft(db().from('submissions').select('id,program_id,team_id,title,round,status,submitted_at,teams(team_name),programs(name)').in('program_id', mine).order('submitted_at', { ascending: false })) : [];
    const cIds = subs.map(s => s.id);
    const comments = cIds.length ? await soft(db().from('mentor_comments').select('submission_id,author_id').in('submission_id', cIds)) : [];
    const slotTeams = [...new Set(slots.map(s => s.team_id).filter(Boolean))];
    const teamNames = slotTeams.length ? Object.fromEntries((await soft(db().from('teams').select('id,team_name').in('id', slotTeams))).map(t => [t.id, t.team_name])) : {};
    const future = slots.filter(s => new Date(s.ends_at) > new Date() && s.status !== 'cancelled');
    const askable = open.filter(p => !invites.some(i => i.program_id === p.id));
    const progName = i => i.programs ? i.programs.name : 'Program';
    box.innerHTML = `<div class="statrow"><div class="stat-c"><b>${invites.filter(i => i.status === 'invited').length}</b><span>New invites</span></div><div class="stat-c"><b>${mine.length}</b><span>Programs you mentor</span></div>
        <div class="stat-c"><b>${future.filter(s => s.status === 'open').length}</b><span>Open slots</span></div><div class="stat-c"><b>${subs.filter(s => !comments.some(c => c.submission_id === s.id && c.author_id === me)).length}</b><span>Waiting for your feedback</span></div></div>
      ${T.mentor.verified ? '' : '<p class="statnote">Your mentor profile is waiting for an admin to verify it. Organisers can invite you after that.</p>'}
      <div class="st-grid" style="margin-top:12px"><div style="display:grid;gap:16px;min-width:0">
        <div class="card panel"><h3 class="panel-title" style="margin-bottom:10px">Review queue</h3><div class="st-list">${subs.length ? subs.map(s => { const done = comments.some(c => c.submission_id === s.id && c.author_id === me);
          return `<div class="st-row"><div><b>${esc(s.title)}</b><small>${esc(s.teams ? s.teams.team_name : 'Team')} · ${esc(s.programs ? s.programs.name : '')} · ${esc(s.round)} · ${d(s.submitted_at)}</small></div><div class="st-acts">${done ? '<span class="badge ok">Feedback sent</span>' : ''}<button class="btn ${done ? 'ghost' : 'primary'} sm" type="button" data-md-review="${s.id}">${done ? 'Add more' : 'Give feedback'}</button></div></div>`; }).join('')
          : empty(mine.length ? 'No submissions yet in the programs you mentor.' : 'Accept an invite to see that program\'s submissions here.')}</div>
          <p class="muted" style="font-size:12.5px;margin:10px 0 0">Numeric scores are given by the program's organiser and the jury panel. Mentors give tagged feedback the team sees in its workspace.</p></div>
        <div class="card panel"><h3 class="panel-title" style="margin-bottom:10px">Invites</h3><div class="st-list">${invites.length ? invites.map(i => `<div class="st-row"><div><b>${esc(progName(i))}</b><small>${i.direction === 'request' ? 'You asked to mentor' : 'The organiser invited you'} · ${d(i.created_at)}${i.message ? ' · ' + esc(i.message) : ''}</small></div>
            <div class="st-acts">${badge(i.status, ST)}${i.status === 'invited' ? `<button class="btn primary sm" type="button" data-md-inv="${i.id}" data-to="accepted">Accept</button><button class="btn ghost sm" type="button" data-md-inv="${i.id}" data-to="declined">Decline</button>` : ''}</div></div>`).join('') : empty('No invites yet.')}</div>
          ${askable.length && T.mentor.verified ? `<div class="st-pick" style="margin-top:12px"><select class="field-select" id="md-ask-prog" style="height:36px;max-width:300px" aria-label="Program to ask for">${askable.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select><button class="btn ghost sm" type="button" id="md-ask">Ask to mentor</button></div>` : ''}</div>
      </div>
      <div class="card panel"><h3 class="panel-title" style="margin-bottom:10px">Your slots</h3><div class="st-list">${future.length ? future.map(s => `<div class="st-row"><div><b>${dt(s.starts_at)}</b><small>${Math.round((new Date(s.ends_at) - new Date(s.starts_at)) / 6e4)} min · ${s.kind === 'in_person' ? 'In person' : 'Online'}${s.status === 'booked' ? ' · ' + esc(teamNames[s.team_id] || 'a team') + (s.topic ? ': ' + esc(s.topic) : '') : ''}</small></div>
          <div class="st-acts">${badge(s.status, ST)}${s.status !== 'cancelled' ? `<button class="btn ghost sm" type="button" data-md-cancel="${s.id}">Cancel</button>` : ''}</div></div>`).join('') : empty('No upcoming slots.')}</div>
        <form class="st-form" id="md-slot" novalidate style="margin-top:14px;border-top:1px solid var(--line);padding-top:14px"><b style="font-size:13.5px">Add a free slot</b>
          <div class="two"><div class="field"><label for="ms-day">Day</label><input class="text-input" id="ms-day" type="date" required></div><div class="field"><label for="ms-time">Start</label><input class="text-input" id="ms-time" type="time" value="14:00" required></div>
            <div class="field"><label for="ms-len">Length</label><select class="field-select" id="ms-len"><option value="30">30 min</option><option value="45">45 min</option><option value="60" selected>1 hour</option></select></div>
            <div class="field"><label for="ms-kind">Where</label><select class="field-select" id="ms-kind"><option value="online">Online</option><option value="in_person">In person</option></select></div></div>
          <div class="field"><label for="ms-prog">Program (optional)</label><select class="field-select" id="ms-prog"><option value="">Any program I mentor</option>${invites.filter(i => i.status === 'accepted').map(i => `<option value="${i.program_id}">${esc(progName(i))}</option>`).join('')}</select></div>
          <div class="field"><label for="ms-link">Meeting link (optional)</label><input class="text-input" id="ms-link" type="url" placeholder="https://meet.google.com/…"></div>
          <p class="st-msg" id="ms-msg" role="status"></p><div class="modal-actions"><button class="btn primary" type="submit">Add slot</button></div></form></div></div>`;
  }
  const md = $('#view-mentor');
  md.addEventListener('submit', async e => {
    e.preventDefault();
    if (e.target.id === 'md-setup') {
      const msg = $('#md-msg'), b = e.submitter; busy(b, true, 'Saving…');
      try {
        T.mentor = (await q(db().from('mentors').insert({ user_id: meId(), organization: $('#md-org').value.trim() || null, expertise: $('#md-exp').value.trim() || null, mentor_type: $('#md-type').value }).select('*'), 'Mentor profile'))[0];
        toast('Mentor profile saved'); renderMentor();
      } catch (err) { msg.textContent = err.message; msg.classList.add('bad'); busy(b, false, 'Save profile'); }
    }
    if (e.target.id === 'md-slot') {
      const msg = $('#ms-msg'), day = $('#ms-day').value, time = $('#ms-time').value;
      if (!day || !time) { msg.textContent = 'Pick a day and a start time.'; msg.classList.add('bad'); return; }
      const start = new Date(`${day}T${time}`), end = new Date(start.getTime() + Number($('#ms-len').value) * 6e4);
      if (start < new Date()) { msg.textContent = 'Pick a time in the future.'; msg.classList.add('bad'); return; }
      const b = e.submitter; busy(b, true, 'Adding…');
      try {
        await q(db().from('mentor_slots').insert({ mentor_id: meId(), program_id: $('#ms-prog').value || null, starts_at: start.toISOString(), ends_at: end.toISOString(), kind: $('#ms-kind').value, meeting_link: $('#ms-link').value.trim() || null }), 'Slot');
        toast('Slot added'); renderMentor();
      } catch (err) { msg.textContent = err.message; msg.classList.add('bad'); busy(b, false, 'Add slot'); }
    }
  });
  md.addEventListener('click', async e => {
    const inv = e.target.closest('[data-md-inv]');
    if (inv) { busy(inv, true); try { await q(db().from('mentor_invites').update({ status: inv.dataset.to, responded_at: new Date().toISOString() }).eq('id', inv.dataset.mdInv), 'Invite'); toast(inv.dataset.to === 'accepted' ? 'Invite accepted' : 'Invite declined'); renderMentor(); } catch (err) { toast(err.message); busy(inv, false); } return; }
    const c = e.target.closest('[data-md-cancel]');
    if (c) { busy(c, true); try { await q(db().from('mentor_slots').update({ status: 'cancelled' }).eq('id', c.dataset.mdCancel), 'Slot'); toast('Slot cancelled'); renderMentor(); } catch (err) { toast(err.message); busy(c, false); } return; }
    if (e.target.closest('#md-ask')) {
      const b = e.target.closest('#md-ask'); busy(b, true);
      try { await q(db().from('mentor_invites').insert({ program_id: $('#md-ask-prog').value, mentor_id: meId(), direction: 'request', status: 'requested', created_by: meId() }), 'Request'); toast('Request sent to the organiser'); renderMentor(); }
      catch (err) { toast(err.message); busy(b, false); }
      return;
    }
    const r = e.target.closest('[data-md-review]'); if (r) openFeedback(r.dataset.mdReview);
  });
  async function openFeedback(id) {
    const [sub] = await soft(db().from('submissions').select('*').eq('id', id));
    if (!sub) { toast('Could not open this submission.'); return; }
    const comments = await soft(db().from('mentor_comments').select('*').eq('submission_id', id).order('created_at', { ascending: false }));
    await loadCards(comments.map(c => c.author_id));
    openModal(`<h2 id="modal-title">${esc(sub.title)}</h2><p class="muted" style="font-size:13px;margin:0">${esc(sub.round)} · ${dt(sub.submitted_at)}</p>
      ${sub.description ? `<p style="font-size:13.5px">${esc(sub.description)}</p>` : ''}
      <p style="font-size:13px;display:flex;gap:12px;flex-wrap:wrap">${sub.app_url ? `<a href="${esc(sub.app_url)}" target="_blank" rel="noopener">App or repo</a>` : ''}${sub.video_url ? `<a href="${esc(sub.video_url)}" target="_blank" rel="noopener">Demo video</a>` : ''}</p>
      <div class="st-list">${comments.map(c => `<div class="st-row"><div><b>${esc(nameOf(c.author_id))}${c.tag ? ' · ' + esc(c.tag.replace('_', ' ')) : ''}</b><small>${esc(c.comment)}</small></div><small>${d(c.created_at)}</small></div>`).join('')}</div>
      <form class="st-form" id="fb-form" novalidate><div class="field"><label for="fb-tag">Type</label><select class="field-select" id="fb-tag"><option value="strength">Strength</option><option value="needs_work" selected>Needs work</option><option value="question">Question</option><option value="next_step">Next step</option></select></div>
        <div class="field"><label for="fb-text">Feedback</label><textarea class="text-input" id="fb-text" rows="4" style="height:auto" placeholder="What should the team keep, fix or try next?"></textarea></div>
        <div class="field"><label for="fb-link">Meeting link (optional)</label><input class="text-input" id="fb-link" type="url"></div>
        <p class="st-msg" id="fb-msg" role="status"></p><div class="modal-actions"><button type="button" class="btn ghost" data-close>Close</button><button class="btn primary" type="submit">Send feedback</button></div></form>`, true);
    $('#fb-form').addEventListener('submit', async ev => {
      ev.preventDefault();
      const msg = $('#fb-msg'), text = $('#fb-text').value.trim();
      if (!text) { msg.textContent = 'Write a few words of feedback first.'; msg.classList.add('bad'); return; }
      const b = ev.submitter; busy(b, true, 'Sending…');
      try { await q(db().from('mentor_comments').insert({ submission_id: id, author_id: meId(), author_role: 'mentor', comment: text, tag: $('#fb-tag').value, meeting_link: $('#fb-link').value.trim() || null }), 'Feedback'); closeModal(); toast('Feedback sent to the team'); renderMentor(); }
      catch (err) { msg.textContent = err.message; msg.classList.add('bad'); busy(b, false, 'Send feedback'); }
    });
  }

  // ---------- S33: admin review queue ----------
  const RQ_TABS = [['events', 'Found events'], ['sources', 'Sources'], ['mentors', 'Mentor applications'], ['claims', 'Claims'], ['outreach', 'Outreach drafts'], ['roles', 'Role requests']];
  async function renderReview() {
    const box = $('#rq-body'); box.innerHTML = empty('Loading the queue…');
    const tab = T.rv;
    let body = '';
    if (tab === 'events') {
      const [items, progs] = await Promise.all([
        soft(db().from('scraped_items').select('id,url,title,confidence,status,program_id,created_at,sources(label,kind)').in('status', ['new', 'review']).order('created_at', { ascending: false }).limit(100)),
        soft(db().from('programs').select('id,code,name,source_url,source_platform,confidence,created_at').eq('review_status', 'pending').order('created_at', { ascending: false }))]);
      body = `<div class="card panel"><h3 class="panel-title" style="margin-bottom:10px">Programs waiting for review</h3><div class="st-list">${progs.length ? progs.map(p => `<div class="st-row"><div><b>${esc(p.name)}</b><small>${esc(p.source_platform || 'found online')}${p.confidence != null ? ' · confidence ' + Math.round(p.confidence * 100) + '%' : ''} · ${d(p.created_at)}${p.source_url ? ` · <a href="${esc(p.source_url)}" target="_blank" rel="noopener">source</a>` : ''}</small></div>
          <div class="st-acts"><button class="btn primary sm" type="button" data-rq-prog="${p.id}" data-to="approved">Publish</button><button class="btn ghost sm" type="button" data-rq-prog="${p.id}" data-to="rejected">Reject</button></div></div>`).join('') : empty('Nothing waiting.')}</div></div>
        <div class="card panel" style="margin-top:16px"><h3 class="panel-title" style="margin-bottom:10px">Scraped items</h3><div class="st-list">${items.length ? items.map(i => `<div class="st-row"><div><b>${esc(i.title || i.url)}</b><small>${esc(i.sources ? (i.sources.label || i.sources.kind) : 'source')}${i.confidence != null ? ' · confidence ' + Math.round(i.confidence * 100) + '%' : ''} · ${d(i.created_at)} · <a href="${esc(i.url)}" target="_blank" rel="noopener">open</a>${i.program_id ? '' : ' · no draft program yet'}</small></div>
          <div class="st-acts">${badge(i.status, ST)}${i.program_id ? `<button class="btn primary sm" type="button" data-rq-item="${i.id}" data-prog="${i.program_id}" data-to="published">Publish</button>` : ''}<button class="btn ghost sm" type="button" data-rq-item="${i.id}" data-to="duplicate">Duplicate</button><button class="btn ghost sm" type="button" data-rq-item="${i.id}" data-to="rejected">Reject</button></div></div>`).join('') : empty('No new items. Event Scout adds them when it runs.')}</div></div>`;
    } else if (tab === 'sources') {
      const src = await soft(db().from('sources').select('*').order('created_at', { ascending: false }));
      body = `<div class="st-grid"><div class="st-list">${src.length ? src.map(s => `<div class="st-row"><div><b>${esc(s.label || s.url)}</b><small>${esc(s.kind)} · <a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.url)}</a></small></div>
          <div class="st-acts">${badge(s.status, ST)}${s.status !== 'active' ? `<button class="btn primary sm" type="button" data-rq-src="${s.id}" data-to="active">Activate</button>` : `<button class="btn ghost sm" type="button" data-rq-src="${s.id}" data-to="paused">Pause</button>`}</div></div>`).join('') : empty('No sources yet.')}</div>
        <form class="card panel st-form" id="rq-src-form" novalidate><b style="font-size:14px">Add a source</b>
          <div class="field"><label for="src-kind">Kind</label><select class="field-select" id="src-kind">${['devpost', 'luma', 'web', 'rss', 'instagram'].map(k => `<option>${k}</option>`).join('')}</select></div>
          <div class="field"><label for="src-url">URL</label><input class="text-input" id="src-url" type="url" placeholder="https://"></div>
          <div class="field"><label for="src-label">Label</label><input class="text-input" id="src-label" placeholder="e.g. Devpost Malaysia"></div>
          <p class="st-msg" id="src-msg" role="status"></p><div class="modal-actions"><button class="btn primary" type="submit">Add source</button></div></form></div>`;
    } else if (tab === 'mentors') {
      const apps = await soft(db().from('mentor_applications').select('*').eq('status', 'pending').order('created_at'));
      await loadCards(apps.map(a => a.user_id));
      body = `<div class="st-list">${apps.length ? apps.map(a => `<div class="st-row"><div><b>${esc(nameOf(a.user_id))}</b><small>${esc([a.position, a.company].filter(Boolean).join(' at ') || 'No company given')} · ${d(a.created_at)}${a.linkedin_url ? ` · <a href="${esc(a.linkedin_url)}" target="_blank" rel="noopener">LinkedIn</a>` : ''}${a.cv_path ? ' · CV uploaded' : ''}</small></div>
        <div class="st-acts"><button class="btn primary sm" type="button" data-rq-app="${a.id}" data-to="approved">Approve</button><button class="btn ghost sm" type="button" data-rq-app="${a.id}" data-to="rejected">Reject</button></div></div>`).join('') : empty('No mentor applications waiting.')}</div>
        <p class="muted" style="font-size:12.5px">Approving makes the person a verified mentor and gives them the mentor role.</p>`;
    } else if (tab === 'claims') {
      const cl = await soft(db().from('claim_requests').select('*, programs(name)').eq('status', 'pending').order('created_at'));
      await loadCards(cl.map(c => c.user_id));
      body = `<div class="st-list">${cl.length ? cl.map(c => `<div class="st-row"><div><b>${esc(nameOf(c.user_id))} claims ${esc(c.programs ? c.programs.name : 'a program')}</b><small>${esc(c.organisation || 'No organisation given')}${c.official_email ? ' · ' + esc(c.official_email) : ''}${c.proof_url ? ` · <a href="${esc(c.proof_url)}" target="_blank" rel="noopener">proof</a>` : ''} · ${d(c.created_at)}</small>${c.message ? `<small>${esc(c.message)}</small>` : ''}</div>
        <div class="st-acts"><button class="btn primary sm" type="button" data-rq-claim="${c.id}" data-prog="${c.program_id}" data-user="${c.user_id}" data-to="approved">Approve</button><button class="btn ghost sm" type="button" data-rq-claim="${c.id}" data-to="rejected">Reject</button></div></div>`).join('') : empty('No claims waiting.')}</div>
        <p class="muted" style="font-size:12.5px">Approving records who claimed the program. Handing over hosting (host_id) is a separate decision.</p>`;
    } else if (tab === 'outreach') {
      const od = await soft(db().from('sponsor_outreach').select('id,stage,message,contact,created_by,updated_at,sponsors(name),programs(name)').eq('stage', 'to_contact').order('updated_at', { ascending: false }));
      await loadCards(od.map(o => o.created_by));
      body = `<div class="st-list">${od.length ? od.map(o => `<div class="st-row"><div><b>${esc(o.sponsors ? o.sponsors.name : 'Sponsor')} · ${esc(o.programs ? o.programs.name : '')}</b><small>By ${esc(nameOf(o.created_by))} · ${d(o.updated_at)}${o.contact ? ' · ' + esc(o.contact) : ''}</small>${o.message ? `<small>${esc(o.message.slice(0, 220))}${o.message.length > 220 ? '…' : ''}</small>` : '<small>No message drafted yet.</small>'}</div>${badge('to contact', {})}</div>`).join('') : empty('No outreach drafts waiting.')}</div>`;
    } else {
      body = soon('Role requests', 'People will ask for the mentor, client, expert or partner role from the role menu (S02) and the request lands here. This needs a <code>role_requests</code> table, which does not exist yet. Until then, give roles in <a href="#admin-roles">Grant roles</a>.');
    }
    box.innerHTML = `<div class="tabs" role="tablist">${RQ_TABS.map(([k, l]) => `<button type="button" role="tab" data-rq-tab="${k}" class="${k === tab ? 'on' : ''}" aria-selected="${k === tab}">${l}</button>`).join('')}</div><div style="margin-top:16px">${body}</div>`;
  }
  const rq = $('#view-admin-review');
  const stamp = () => ({ reviewed_by: meId(), reviewed_at: new Date().toISOString() });
  rq.addEventListener('click', async e => {
    const t = e.target.closest('[data-rq-tab]'); if (t) { T.rv = t.dataset.rqTab; renderReview(); return; }
    const b = e.target.closest('[data-rq-prog],[data-rq-item],[data-rq-src],[data-rq-app],[data-rq-claim]'); if (!b) return;
    busy(b, true);
    try {
      const to = b.dataset.to;
      if (b.dataset.rqProg) await q(db().from('programs').update({ review_status: to }).eq('id', b.dataset.rqProg), 'Program');
      if (b.dataset.rqItem) {
        if (to === 'published') await q(db().from('programs').update({ review_status: 'approved' }).eq('id', b.dataset.prog), 'Program');
        await q(db().from('scraped_items').update({ status: to }).eq('id', b.dataset.rqItem), 'Scraped item');
      }
      if (b.dataset.rqSrc) await q(db().from('sources').update({ status: to }).eq('id', b.dataset.rqSrc), 'Source');
      if (b.dataset.rqApp) {
        let note = null;
        if (to === 'rejected') { note = prompt('Reason for rejecting (the applicant may see it):', ''); if (note === null) { busy(b, false); return; } }
        const [app] = await q(db().from('mentor_applications').update({ status: to, review_note: note || null, ...stamp() }).eq('id', b.dataset.rqApp).select('*'), 'Application');
        if (to === 'approved' && app) {
          const m = { user_id: app.user_id, verified: true, verified_by: meId(), verified_at: new Date().toISOString() };
          if (app.company) m.organization = app.company;   // keep what the mentor typed if the application has none
          await q(db().from('mentors').upsert(m, { onConflict: 'user_id' }), 'Mentor');
          await q(db().from('user_roles').upsert({ user_id: app.user_id, role: 'mentor' }, { onConflict: 'user_id,role', ignoreDuplicates: true }), 'Mentor role');
        }
      }
      if (b.dataset.rqClaim) {
        let note = null;
        if (to === 'rejected') { note = prompt('Reason for rejecting the claim:', ''); if (note === null) { busy(b, false); return; } }
        await q(db().from('claim_requests').update({ status: to, review_note: note || null, ...stamp() }).eq('id', b.dataset.rqClaim), 'Claim');
        if (to === 'approved') await q(db().from('programs').update({ claimed_by: b.dataset.user }).eq('id', b.dataset.prog), 'Program');
      }
      toast('Saved'); renderReview();
    } catch (err) { toast(err.message); busy(b, false); }
  });
  rq.addEventListener('submit', async e => {
    if (e.target.id !== 'rq-src-form') return;
    e.preventDefault();
    const msg = $('#src-msg'), url = $('#src-url').value.trim();
    try { new URL(url); } catch (err) { msg.textContent = 'Enter a full URL, starting with https://'; msg.classList.add('bad'); return; }
    const b = e.submitter; busy(b, true, 'Adding…');
    try { await q(db().from('sources').insert({ kind: $('#src-kind').value, url, label: $('#src-label').value.trim() || null, status: 'active' }), 'Source'); toast('Source added'); renderReview(); }
    catch (err) { msg.textContent = err.message; msg.classList.add('bad'); busy(b, false, 'Add source'); }
  });

  // ---------- S34: agent run log ----------
  async function renderRuns(reload = true) {
    const box = $('#ar-body');
    if (reload) {
      box.innerHTML = empty('Loading runs…');
      T.runs = await soft(db().from('agent_runs').select('id,agent,status,note,program_id,challenge_id,started_at,finished_at,is_demo').order('started_at', { ascending: false }).limit(200));
    }
    const f = T.runFilter, agents = [...new Set(T.runs.map(r => r.agent))].sort();
    const rows = T.runs.filter(r => (!f.agent || r.agent === f.agent) && (!f.status || r.status === f.status));
    const ms = r => r.finished_at ? Math.max(0, new Date(r.finished_at) - new Date(r.started_at)) : null;
    const dur = r => { const m = ms(r); return m == null ? '–' : m < 1000 ? m + ' ms' : (m / 1000).toFixed(1) + ' s'; };
    box.innerHTML = `<div class="st-tools"><select class="field-select" id="ar-agent" aria-label="Agent"><option value="">All agents</option>${agents.map(a => `<option${a === f.agent ? ' selected' : ''}>${esc(a)}</option>`).join('')}</select>
        <select class="field-select" id="ar-status" aria-label="Status"><option value="">All statuses</option>${['running', 'done', 'failed', 'blocked'].map(s => `<option${s === f.status ? ' selected' : ''}>${s}</option>`).join('')}</select>
        <button class="btn ghost sm" type="button" id="ar-reload">Refresh</button><span class="muted" style="font-size:12.5px">${rows.length} of ${T.runs.length} runs${T.runs.length === 200 ? ' (newest 200)' : ''}</span></div>
      ${rows.length ? `<div class="table-scroll" style="border:1px solid var(--line);border-radius:10px"><table class="stable"><thead><tr><th>Started</th><th>Agent</th><th>Status</th><th>Note</th><th>Took</th><th aria-label="Open"></th></tr></thead><tbody>
        ${rows.map(r => `<tr><td>${dt(r.started_at)}</td><td><b>${esc(r.agent)}</b>${r.is_demo ? ' <span class="mtag">demo</span>' : ''}</td><td>${badge(r.status, ST)}</td><td>${esc((r.note || '').slice(0, 90))}</td><td>${dur(r)}</td><td><button class="btn ghost sm" type="button" data-ar-open="${r.id}">Open</button></td></tr>`).join('')}</tbody></table></div>`
        : empty(T.runs.length ? 'No runs match these filters.' : 'No agent runs yet. They appear here when the server agents start working.')}`;
  }
  const ar = $('#view-admin-runs');
  ar.addEventListener('change', e => {
    if (e.target.id === 'ar-agent') { T.runFilter.agent = e.target.value; renderRuns(false); }
    if (e.target.id === 'ar-status') { T.runFilter.status = e.target.value; renderRuns(false); }
  });
  ar.addEventListener('click', async e => {
    if (e.target.closest('#ar-reload')) { renderRuns(); return; }
    const o = e.target.closest('[data-ar-open]'); if (!o) return;
    const [run] = await soft(db().from('agent_runs').select('*').eq('id', o.dataset.arOpen));
    if (!run) { toast('Could not open this run.'); return; }
    const calls = await soft(db().from('ai_calls').select('*').eq('agent_run_id', run.id).order('created_at'));
    const json = v => v == null ? '<p class="muted" style="font-size:13px;margin:0">Nothing recorded.</p>' : `<pre class="st-json">${esc(JSON.stringify(v, null, 2))}</pre>`;
    openModal(`<h2 id="modal-title">${esc(run.agent)} ${badge(run.status, ST)}</h2>
      <p class="muted" style="font-size:13px;margin:0">${dt(run.started_at)}${run.finished_at ? ' → ' + dt(run.finished_at) : ''}${run.program_id ? ' · program run' : ''}${run.challenge_id ? ' · Bridge Match challenge' : ''}</p>
      ${run.note ? `<p style="font-size:13.5px">${esc(run.note)}</p>` : ''}
      <h3 style="font-size:14px">Input</h3>${json(run.input)}<h3 style="font-size:14px">Output</h3>${json(run.output)}
      <h3 style="font-size:14px">AI calls</h3>${calls.length ? `<div class="table-scroll"><table class="stable" style="min-width:520px"><thead><tr><th>Provider</th><th>Model</th><th>Tokens in / out</th><th>Time</th><th>Cached</th><th>Error</th></tr></thead><tbody>
        ${calls.map(c => `<tr><td>${esc(c.provider || '–')}</td><td>${esc(c.model || '–')}</td><td>${c.tokens_in ?? '–'} / ${c.tokens_out ?? '–'}</td><td>${c.ms != null ? c.ms + ' ms' : '–'}</td><td>${c.cached ? 'yes' : 'no'}</td><td>${esc(c.error || '')}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted" style="font-size:13px;margin:0">No AI calls recorded for this run.</p>'}
      <div class="modal-actions"><button class="btn ghost" type="button" disabled title="The agent graph comes with #21">Open in agent graph · coming soon</button><button class="btn primary" type="button" data-close>Done</button></div>`, true);
  });

  // ---------- S36: grant roles ----------
  const GRANTABLE = ['mentor', 'client', 'expert', 'partner', 'admin'];
  const LABEL = { mentor: 'Mentor', client: 'Client / organiser', expert: 'Expert', partner: 'Partner', admin: 'Admin' };
  async function renderRoles() {
    const box = $('#gr-body'); box.innerHTML = empty('Loading people…');
    const [cards, roles] = await Promise.all([cardsOf(), soft(db().from('user_roles').select('user_id,role'))]);
    cards.forEach(c => { T.cards[c.id] = c; });
    T.roleMap = {}; roles.forEach(r => { (T.roleMap[r.user_id] = T.roleMap[r.user_id] || new Set()).add(r.role); });
    T.people = cards.sort((a, b) => String(a.full_name || '').localeCompare(String(b.full_name || '')));
    box.innerHTML = `<div class="st-tools"><input class="text-input" id="gr-q" type="search" placeholder="Search by name or university" aria-label="Search people" value="${esc(T.roleQ)}"><span class="muted" id="gr-count" style="font-size:12.5px"></span></div>
      <div id="gr-list"></div>
      <div style="margin-top:16px">${soon('Role requests', 'When people can ask for a role from the role menu (S02), their requests show here to approve or decline. This needs a <code>role_requests</code> table, which does not exist yet.')}</div>`;
    drawRoles();
  }
  function drawRoles() {
    const qq = T.roleQ.trim().toLowerCase();
    const list = (T.people || []).filter(p => !qq || [p.full_name, p.university, p.title].some(x => String(x || '').toLowerCase().includes(qq)));
    const shown = list.slice(0, 100);
    $('#gr-count').textContent = `${list.length} ${list.length === 1 ? 'person' : 'people'}${list.length > 100 ? ' · showing the first 100, search to narrow' : ''}`;
    $('#gr-list').innerHTML = shown.length ? `<div class="st-list">${shown.map(p => { const rs = T.roleMap[p.id] || new Set();
      return `<div class="st-row"><div><b>${esc(p.full_name || 'No name yet')}${p.id === meId() ? ' (you)' : ''}${p.is_demo ? ' <span class="mtag">demo</span>' : ''}</b><small>${esc([p.title, p.university].filter(Boolean).join(' · ') || '–')}</small></div>
        <div class="st-roles"><span class="st-role on" title="Every account is a student">Student</span>${GRANTABLE.map(r => `<button type="button" class="st-role${rs.has(r) ? ' on' : ''}" data-gr-user="${p.id}" data-gr-role="${r}" aria-pressed="${rs.has(r)}" ${r === 'admin' && p.id === meId() ? 'disabled title="You cannot remove your own admin role"' : ''}>${LABEL[r]}</button>`).join('')}</div></div>`; }).join('')}</div>`
      : empty('Nobody matches this search.');
  }
  const gr = $('#view-admin-roles');
  gr.addEventListener('input', e => { if (e.target.id === 'gr-q') { T.roleQ = e.target.value; drawRoles(); } });
  gr.addEventListener('click', async e => {
    const b = e.target.closest('[data-gr-role]'); if (!b || b.disabled) return;
    const uid = b.dataset.grUser, r = b.dataset.grRole, rs = T.roleMap[uid] || (T.roleMap[uid] = new Set()), on = rs.has(r), who = nameOf(uid);
    if (r === 'admin' && !on && !confirm(`Give ${who} the admin role? Admins can see and change everything, including other people's roles.`)) return;
    if (on && !confirm(`Remove the ${LABEL[r]} role from ${who}?`)) return;
    b.disabled = true;
    try {
      if (on) await q(db().from('user_roles').delete().eq('user_id', uid).eq('role', r), 'Roles');
      else await q(db().from('user_roles').insert({ user_id: uid, role: r }), 'Roles');
      on ? rs.delete(r) : rs.add(r);
      toast(on ? `${LABEL[r]} role removed from ${who}` : `${who} is now ${r === 'admin' ? 'an' : 'a'} ${LABEL[r]}`);
      drawRoles();
    } catch (err) { toast(err.message); b.disabled = false; }
  });
})();
