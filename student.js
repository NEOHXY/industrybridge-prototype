/* IndustryBridge · student screens on Supabase (T1.9 / #18).
 * Loaded after the main script in index.html. Once someone signs in, the demo data (programs, workshops, the
 * "AI Forge" team, the made-up leaderboard and archive) is replaced by rows from Supabase through IB.api.
 * Screens (from screens.html): S08 Discover, S09 competition detail (register, remind, save), S10 My programs,
 * S11 team workspace (tasks, submit, mentor feedback, AI score), S12 learning modules, S15 leaderboard,
 * S16 certificates and event photos.
 * Team rules: other people come from `profile_cards`; nothing here writes roles.
 * Not built here (other tickets): team cards and team-up in the Meetup Hall (#20, #25), the AI jury that writes
 * AI scores (#16), certificate issuing and PDFs (organiser side, #31 / M17).
 */
(function () {
  if (typeof MEETUP !== 'undefined' && MEETUP) return;   // meetup mode moves to the new API in #25
  const api = IB.api, db = () => api.client();
  const S = { on: false, loading: null, progs: [], byDb: {}, teams: [], members: {}, saved: new Set(), reminders: {},
              records: [], certs: [], cards: {}, tasks: [], cur: null, ws: {} };
  window.IB.student = S;

  // ---------- small helpers ----------
  // Readable errors: RLS refusals become a plain sentence instead of the Postgres text.
  const nice = e => /row-level security|permission denied|42501/i.test(e.message + ' ' + (e.code || '')) ? 'you do not have access to do this. Sign in again, or ask your team leader or an admin.' : e.message;
  const q = async (p, what) => { const { data, error } = await p; if (error) throw new Error((what ? what + ': ' : '') + nice(error)); return data; };
  const soft = async (p, fallback = []) => { try { return await q(p); } catch (e) { console.warn(e.message); return fallback; } };
  const ds = iso => { if (!iso) return null; const [y, m, d] = iso.slice(0, 10).split('-'); return `${+d} ${MON_S[+m - 1]} ${y}`; };
  const isoDay = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const rm = n => n ? 'RM' + Number(n).toLocaleString('en-MY') : 'No cash prize';
  const nameOf = id => (S.cards[id] && S.cards[id].full_name) || (ME && id === ME.id ? myName() : 'Team member');
  const meId = () => ME && ME.id;

  // A look (poster colours and line art) per theme, reusing the page's existing artwork.
  const LOOKS = [[/industry|manufactur|factory/i, 'smart', 'p-smart'], [/sustain|climate|green|energy|campus/i, 'green', 'p-green'],
    [/fintech|finance|bank/i, 'fintech', 'p-fintech'], [/health/i, 'health', 'p-health'], [/tour|mobility|city|transport/i, 'mobility', 'p-mobility'],
    [/halal|supply|agri|food/i, 'halal', 'p-agri'], [/cyber|security/i, 'cyber', 'p-cyber'], [/retail|shop|kopitiam/i, 'retail', 'p-mobility'],
    [/ai|data/i, 'data', 'p-data']];
  function lookOf(r) { const t = [r.theme, r.sponsor_topic, r.name].join(' '); for (const [re, k, p] of LOOKS) if (re.test(t)) return [k, p]; return ['data', 'p-data']; }
  function linesOf(title) {
    const w = title.split(' '); if (w.length <= 2) return w;
    const out = []; let cur = '';
    w.forEach(x => { if ((cur + ' ' + x).trim().length > 12 && cur) { out.push(cur); cur = x; } else cur = (cur + ' ' + x).trim(); });
    if (cur) out.push(cur); return out.slice(0, 3);
  }
  const FORMAT = { online: 'Online', physical: 'In person', hybrid: 'Hybrid' };

  // Turn a `programs` row into the shape the existing cards, filters and event page draw.
  function toPage(r, teamCount) {
    const id = r.code ? r.code.toLowerCase() : r.id, [k, poster] = lookOf(r);
    ARTMAP[id] = ARTMAP[k]; SC_KEY[id] = SC_KEY[k]; POSTER_OF[id] = POSTER_OF[k]; HOSTS[id] = r.host_org || 'IndustryBridge';
    const reg = ds(r.deadline_registration) || ds(r.deadline_submission) || '31 Dec 2099';
    const end = ds(r.deadline_submission) || reg;
    const mine = S.teams.find(t => t.program_id === r.id);
    return {
      id, dbId: r.id, code: r.code, kind: /hack/i.test(r.name) ? 'Hackathon' : 'Challenge', title: r.name, lines: linesOf(r.name),
      sub: String(r.theme || '').toUpperCase(), tags: [r.theme, r.sponsor_topic2].filter(Boolean), prize: rm(r.prize_pool_rm),
      deadline: reg, ends: end, demoTime: '11:59 PM', apply: reg.split(' ').slice(0, 2).join(' ').toUpperCase(),
      team: r.min_team_size && r.max_team_size ? `Teams of ${r.min_team_size}–${r.max_team_size}` : 'Solo or team',
      format: (FORMAT[r.format] || r.format || 'Online') + (r.venue ? ' · ' + r.venue : ''), poster, logo: 'sparkle',
      blurb: r.description || '', tracks: r.tracks || [], skills: r.skills || [], exclusive: r.exclusive, dbStatus: r.status,
      teamsIn: teamCount, teams: teamCount, photos: r.photos_url, host: r.host_org, hostId: r.host_id,
      enrolled: !!mine, myTeam: mine || null, saved: S.saved.has(r.id), notify: !!S.reminders[r.id],
    };
  }

  // ---------- load everything the student screens need ----------
  async function load() {
    const me = meId();
    const [progs, teamRows, saved, rem, lib, spEv] = await Promise.all([
      q(db().from('programs').select('*').order('deadline_registration', { ascending: true }), 'Programs'),
      soft(db().from('teams').select('id,program_id,team_name,leader_id,status')),
      soft(db().from('saved_programs').select('program_id').eq('user_id', me)),
      soft(db().from('reminders').select('id,program_id,remind_on').eq('user_id', me)),
      soft(db().from('hackathon_library').select('*')),
      soft(db().from('sponsor_events').select('hackathon_id,sponsors(name)')),
    ]);
    const myTm = await soft(db().from('team_members').select('team_id,program_id,role,position').eq('user_id', me));
    const myTeamIds = myTm.map(m => m.team_id);
    S.teams = teamRows.filter(t => myTeamIds.includes(t.id)).map(t => ({ ...t, myRole: (myTm.find(m => m.team_id === t.id) || {}).role }));
    S.saved = new Set(saved.map(s => s.program_id));
    S.reminders = Object.fromEntries(rem.map(r => [r.program_id, r]));
    const count = {}; teamRows.forEach(t => { count[t.program_id] = (count[t.program_id] || 0) + 1; });

    // teammates of all my teams, read from profile_cards (no email)
    const tm = myTeamIds.length ? await soft(db().from('team_members').select('team_id,user_id,role,position').in('team_id', myTeamIds)) : [];
    S.members = {}; tm.forEach(m => (S.members[m.team_id] = S.members[m.team_id] || []).push(m));
    const ids = [...new Set(tm.map(m => m.user_id))];
    const cards = ids.length ? await soft(api.cards(ids)) : [];
    cards.forEach(c => { S.cards[c.id] = c; if (c.avatar_id && SPRITES[c.avatar_id] && c.full_name) CAST[c.full_name] = c.avatar_id; });

    S.records = await soft(db().from('hall_records').select('*').eq('user_id', me));
    S.certs = await soft(db().from('certificates').select('*').eq('user_id', me));
    S.tasks = myTeamIds.length ? await soft(db().from('tasks').select('*').in('team_id', myTeamIds)) : [];

    // swap the demo arrays for real rows (they are `const`, so change them in place)
    S.progs = progs.map(r => toPage(r, count[r.id] || 0));
    S.byDb = Object.fromEntries(S.progs.map(p => [p.dbId, p]));
    programs.splice(0, programs.length, ...S.progs);
    WORKSHOPS.splice(0, WORKSHOPS.length);
    ALL.splice(0, ALL.length, ...S.progs);
    if (lib.length) HACKATHON_ARCHIVE.splice(0, HACKATHON_ARCHIVE.length, ...lib.map(a => libRow(a, spEv)));
    PEOPLE.student.name = myName();
    S.on = true;
  }

  // `hackathon_library` row → the archive's row shape
  function libRow(a, spEv) {
    let date = a.held_on;
    if (!date) { const y = (String(a.date_label || '').match(/(20\d\d)/) || [])[1] || '2024'; const m = MON_S.findIndex(x => new RegExp(x, 'i').test(a.date_label || '')); date = m >= 0 ? `${y}-${String(m + 1).padStart(2, '0')}` : y; }
    const [y, m, d] = date.split('-'), year = +y, month = m ? +m - 1 : null, day = d ? +d : null;
    const when = day ? new Date(year, month, day) : month != null ? new Date(year, month, 1) : new Date(year, 0, 1);
    const sponsors = spEv.filter(x => x.hackathon_id === a.id).map(x => x.sponsors && x.sponsors.name).filter(Boolean);
    return { date, title: a.title, organiser: a.organiser || '', sponsors, type: a.kind || a.type || 'Hackathon', city: a.city || '', topic: a.topic || 'Other',
      participants: a.participants || '', prize: a.prize || '', winner: a.winner || '', src: a.source_url || '', year, month, day, when,
      sortKey: date.padEnd(10, '-00'), status: when > new Date() ? 'Upcoming' : 'Completed',
      host: (() => { try { return new URL(a.source_url).hostname.replace(/^www\d?\./, ''); } catch (e) { return ''; } })(), id: 'ar-' + (a.code || a.id) };
  }

  async function refresh(msg) {
    try { await load(); }
    catch (e) { toast(e.message); return; }
    if (S.cur && !ALL.some(p => p.id === S.cur && p.enrolled)) S.cur = null;
    renderCards(); renderBoard(); renderPlanner();
    const el = $('#archive'); if (el) { delete el.dataset.ready; renderArchive(); }
    if (S.cur) renderWorkspace();
    route();
    if (msg) toast(msg);
  }

  // Start once the user is signed in (wrap the login step from #17).
  const enterAs0 = enterAs;
  enterAs = function (first) {
    enterAs0(first);
    if (ME && role) { S.loading = refresh(); }
  };
  // Until the real rows arrive, show nothing rather than the old made-up programs.
  programs.splice(0); WORKSHOPS.splice(0); ALL.splice(0);

  // "Next up" on Discover: the page's version points at demo programs (the organiser one looks for the
  // demo id 'smart' and fails on real data). Use my real programs instead.
  nextTarget = function () {
    const share = id => `<button class="btn ghost icon" type="button" data-share="${id}" aria-label="Share">${I('share')}</button>`;
    const now = new Date();
    if (isOrg()) {
      const h = programs.filter(p => p.hostId && p.hostId === meId() && p.endsAt > now).sort((a, b) => a.endsAt - b.endsAt)[0];
      return h ? { id: h.id, at: h.endsAt, label: 'Your next milestone', title: `${h.title} · submissions close`, meta: `${fmtDate(h.endsAt)} · ${h.format}`,
        actions: `<a class="btn primary" href="#studio-manage">Manage program ${I('arrow', 'sm')}</a><button class="btn ghost" type="button" data-view-program="${h.id}">View as students see it</button>${share(h.id)}` } : null;
    }
    const e = programs.filter(p => p.enrolled && p.endsAt > now).sort((a, b) => a.endsAt - b.endsAt)[0];
    if (e) return { id: e.id, at: e.endsAt, label: 'Your next deadline', title: `${e.title} · submission due`, meta: `${fmtDate(e.endsAt)} · ${e.format} · ${e.myTeam ? e.myTeam.team_name : ''}`,
      actions: `<button class="btn primary" type="button" data-ws-open="${e.id}">Open workspace ${I('arrow', 'sm')}</button>${share(e.id)}` };
    const c = programs.filter(p => p.status === 'open' && !p.enrolled && p.closes > now).sort((a, b) => a.closes - b.closes)[0];
    return c ? { id: c.id, at: c.closes, label: 'Next registration deadline', title: c.title, meta: `Registration closes ${fmtDate(c.closes)}, 11:59 PM MYT · ${c.format} · ${c.prize}`,
      actions: `<button class="btn primary" type="button" data-register="${c.id}">Register team ${I('arrow', 'sm')}</button><button class="btn ghost" type="button" data-view-program="${c.id}">View program</button>${share(c.id)}` } : null;
  };

  // ---------- S09: save, remind, register ----------
  // Saving: the page flips p.saved; this capture listener writes the change first.
  ['#view-discover', '#view-programs', '#view-event'].forEach(sel => $(sel) && $(sel).addEventListener('click', async e => {
    const b = e.target.closest('[data-bookmark]'); if (!b || !S.on) return;
    const p = ALL.find(x => x.id === b.dataset.bookmark); if (!p) return;
    const want = !p.saved;
    try {
      if (want) await q(db().from('saved_programs').insert({ user_id: meId(), program_id: p.dbId }), 'Saving');
      else await q(db().from('saved_programs').delete().eq('user_id', meId()).eq('program_id', p.dbId), 'Saving');
      want ? S.saved.add(p.dbId) : S.saved.delete(p.dbId);
    } catch (err) { p.saved = !want; renderCards(); renderMyHome(); toast(err.message); }
  }, true));

  async function toggleReminder(p) {
    try {
      if (S.reminders[p.dbId]) {
        await q(db().from('reminders').delete().eq('id', S.reminders[p.dbId].id), 'Reminder');
        delete S.reminders[p.dbId]; p.notify = false; toast(`Reminder removed for ${p.title}`);
      } else {
        const on = new Date(Math.max(dayStart(new Date()).getTime(), p.closes.getTime() - 3 * 864e5));
        const row = await q(db().from('reminders').insert({ user_id: meId(), program_id: p.dbId, remind_on: isoDay(on) }).select('id,program_id,remind_on').single(), 'Reminder');
        S.reminders[p.dbId] = row; p.notify = true; toast(`We'll remind you on ${fmtDate(on)}, before sign-ups close.`);
      }
      renderCards();
    } catch (err) { toast(err.message); }
  }

  registerFor = function (id) {
    const p = ALL.find(x => x.id === id); if (!p) return;
    if (!S.on) { toast('Sign in to register.'); return; }
    if (p.enrolled) { closeModal(); openWorkspace(p.id); return; }
    if (!p.open) { openProgram(id); return; }
    openModal(`<div><span class="eyebrow">Register</span><h2 id="modal-title">${esc(p.title)}</h2><div class="tags" style="padding:0;margin-top:2px">${p.kind} · ${esc(p.team)} · ${esc(p.format)}</div></div>
      <div class="field"><label for="reg-name">Team name <small class="muted">(optional, you can change it later)</small></label><input class="text-input" id="reg-name" maxlength="60" placeholder="${esc(myName())} (solo)"></div>
      <p class="muted" style="font-size:13px;margin:0">You register first and lead the team. Teammates join you from the Meetup Hall${p.exclusive ? '. This program is exclusive: you cannot be in another exclusive program with overlapping dates.' : '.'}</p>
      <p class="reg-note" id="reg-note" role="status"></p>
      <div class="modal-actions"><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn primary" type="button" data-db-reg="${p.id}" autofocus>Register ${I('arrow', 'sm')}</button></div>`);
  };
  document.addEventListener('click', async e => {
    const b = e.target.closest('[data-db-reg]'); if (!b) return;
    const p = ALL.find(x => x.id === b.dataset.dbReg), name = ($('#reg-name') || {}).value || '';
    b.disabled = true; $('#reg-note').textContent = 'Registering…'; $('#reg-note').classList.remove('bad');
    try {
      const teamId = await q(db().rpc('register_solo', { p_program: p.dbId }), 'Registration');
      if (name.trim()) await soft(db().from('teams').update({ team_name: name.trim() }).eq('id', teamId), null);
      closeModal(); await refresh(`You're registered for ${p.title}.`);
    } catch (err) { $('#reg-note').textContent = err.message.replace(/^Registration: /, ''); $('#reg-note').classList.add('bad'); b.disabled = false; }
  });

  // Event page: real teams, a reminder button and the right next step.
  const renderEvent0 = renderEvent;
  renderEvent = function () {
    renderEvent0();
    if (!S.on) return;
    const p = ALL.find(x => x.id === curEvent); if (!p) return;
    loadTeamsOf(p);
    const cta = $('#ev-xp .ev-cta'), note = $('#ev-xp .ev-note');
    if (p.enrolled && cta) {
      cta.querySelector('a.btn.primary')?.setAttribute('data-ws-open', p.id);
      if (note) note.textContent = `${p.myTeam.team_name} is registered.`;
    }
    if (cta && p.status === 'open' && !p.enrolled) cta.insertAdjacentHTML('beforeend', `<button class="btn ghost" type="button" data-remind="${p.id}">${I('bell', 'sm')}${p.notify ? 'Reminder set' : 'Remind me'}</button>`);
  };
  async function loadTeamsOf(p) {
    const box = $('#ev-teams'); if (!box) return;
    const rows = await soft(db().from('teams').select('id,team_name,status').eq('program_id', p.dbId));
    if (curEvent !== p.id) return;
    const n = rows.length;
    $('#ev-teams-tab').textContent = `Teams${n ? ` (${n})` : ''}`;
    box.innerHTML = `<h3>Registered teams · ${n}</h3>${n ? `<div class="ev-teams">${rows.map(t => `<div class="ev-team${p.myTeam && p.myTeam.id === t.id ? ' mine' : ''}">${avatar(t.team_name, 34)}<div><b>${esc(t.team_name)}</b><small>${p.myTeam && p.myTeam.id === t.id ? 'Your team' : esc(t.status)}</small></div></div>`).join('')}</div>` : '<p class="muted" style="font-size:14px">No teams yet. Be the first.</p>'}
      <a class="btn ghost" href="#hall" data-hall-ev="${p.id}" style="margin-top:16px">${I('users', 'sm')}Find teammates in the Meetup Hall</a>`;
  }
  document.addEventListener('click', e => {
    const r = e.target.closest('[data-remind]'); if (r) { const p = ALL.find(x => x.id === r.dataset.remind); if (p) toggleReminder(p).then(() => renderEvent()); return; }
    const w = e.target.closest('[data-ws-open]'); if (w && S.on) { e.preventDefault(); e.stopPropagation(); closeModal(); openWorkspace(w.dataset.wsOpen); }
  }, true);

  // Cards: "Open workspace" opens that program's own workspace
  const goFor0 = goFor;
  goFor = function (p, cls = 'pcard-go') {
    if (S.on && p.enrolled && p.status !== 'past') return `<button class="${cls}" type="button" data-ws-open="${p.id}">Open workspace ${cls === 'pcard-go' ? I('arrow') : I('arrow', 'sm')}</button>`;
    return goFor0(p, cls);
  };

  // ---------- S10: My programs ----------
  renderMyProgs = function () {
    if (!S.on) { $('#myprogs').innerHTML = ''; renderMyHome(); return; }
    const mine = S.progs.filter(p => p.enrolled);
    $('#myprogs').innerHTML = `<span class="mp-label">Your programs</span>` + mine.map(p => `<button class="mp${p.id === S.cur ? ' on' : ''}" type="button" data-ws-open="${p.id}"${p.id === S.cur ? ' aria-current="page"' : ''}><span class="pcard-logo mini ${p.poster}" aria-hidden="true">${I(p.logo)}</span><span><b>${esc(p.title)}</b><small>${esc(p.myTeam.team_name)}</small></span></button>`).join('')
      + `<a class="mp add" href="#programs" data-set-tab="mph:all">${I('plus')}<span><b>Find a program</b><small>${S.progs.filter(p => p.status === 'open' && !p.enrolled).length} open now</small></span></a>`;
    renderMyHome();
  };
  renderMyHome = function () {
    if (!$('#mph-progress')) return;
    const logo = p => `<span class="pcard-logo mini ${p.poster}" aria-hidden="true">${I(p.logo || 'sparkle')}</span>`;
    const mine = S.progs.filter(p => p.enrolled && p.status !== 'past');
    const rows = mine.map(p => {
      const t = S.tasks.filter(x => x.team_id === p.myTeam.id), done = t.filter(x => x.status === 'done').length, pct = t.length ? Math.round(done / t.length * 100) : 0;
      return `<article class="mrow"><div class="mrow-main"><div class="mrow-org">${logo(p)}${esc(p.host || 'IndustryBridge')}</div>
        <h3><button class="link-title" type="button" data-ws-open="${p.id}">${esc(p.title)}</button></h3>
        <p class="mrow-meta">${p.kind} · ${esc(p.myTeam.team_name)} · ${t.length ? `${done} of ${t.length} tasks done` : 'no tasks yet'} · Submit by ${fmtDate(p.endsAt)}</p>
        <div class="bar"><i style="width:${pct}%"></i></div></div>
        <div class="mrow-next"><div><b>${p.status === 'open' ? 'Sign-ups close ' + relDay(p.closes) : 'Building now'}</b><small>${I('calendar', 'sm')}Submission due ${shortDate(p.endsAt)} · ${relDay(p.endsAt)}</small></div>
        <button class="btn primary sm" type="button" data-ws-open="${p.id}">Open workspace</button></div></article>`;
    });
    $('#mph-progress').innerHTML = (rows.join('') || `<div class="empty">You have not joined a program yet.</div>`)
      + `<button class="mrow-add" type="button" data-set-tab="mph:all">${I('plus')}<span><b>Find a program</b><small>${ALL.filter(p => p.open && !p.enrolled).length} open to join now</small></span></button>`;
    const saved = ALL.filter(p => p.saved);
    $('#mph-saved').innerHTML = saved.length ? `<div class="plist">${saved.map(rowHTML).join('')}</div>`
      : `<div class="empty">Nothing saved yet. Tap the bookmark on any program in <button class="link-btn" type="button" data-set-tab="mph:all">All programs</button> to keep it here.</div>`;
    const done = myRecord();
    $('#mph-completed').innerHTML = done.map(x => `<article class="mrow">
      <div class="mrow-main"><div class="mrow-org"><span class="pcard-logo mini p-smart" aria-hidden="true">${I('trophy')}</span>${esc(x.organiser)}</div><h3>${esc(x.title)}</h3>
        <p class="mrow-meta">${esc(x.type)}${x.project ? ' · ' + esc(x.project) : ''}${x.date ? ' · Finished ' + fmtDate(new Date(x.date)) : ''}</p></div>
      <div class="mrow-next"><div><b><span class="badge ${x.me === 'Winner' ? 'ok' : x.me === 'Finalist' ? 'accent' : ''}">${x.me}</span></b><small>${x.cert ? `Certificate ${esc(x.cert.verify_code)}` : 'Certificate not issued yet'}</small></div>
        <div style="display:flex;gap:6px;flex-wrap:wrap"><button class="btn primary sm" type="button" data-cert="${x.id}"${x.cert && x.cert.stage === 'issued' ? '' : ' disabled'}>${I('file', 'sm')}Certificate</button><button class="btn ghost sm" type="button" data-photos="${x.id}">${I('eye', 'sm')}Event photos</button></div></div>
      </article>`).join('') || `<div class="empty">Finished programs show up here with your result.</div>`;
    const set = (k, n) => { const el = $('#mph-n-' + k); if (el) el.textContent = n; };
    set('progress', rows.length); set('saved', saved.length); set('completed', done.length); set('all', ALL.length);
    const tDone = S.tasks.filter(t => t.status === 'done').length;
    $('#mstats').innerHTML = [[(ME && ME.xp_points) || 0, 'XP'], [S.teams.length, 'Programs joined'], [tDone, 'Tasks done'], [S.records.length, 'Finished']]
      .map(([b, s]) => `<div><b>${b}</b><small>${s}</small></div>`).join('');
  };

  // ---------- S16: your record, certificates, photos ----------
  const RESULT = { winner: 'Winner', finalist: 'Finalist', participant: 'Joined' };
  myRecord = function () {
    if (!S.on) return [];
    return S.records.map(r => {
      const p = r.program_id && S.byDb[r.program_id], end = p ? p.endsAt : null;
      return { id: 'mr-' + r.id, title: r.program_name, organiser: (p && p.host) || 'IndustryBridge', type: p ? p.kind : 'Program', format: p ? p.format : '',
        date: end ? end.toISOString().slice(0, 10) : '', year: end ? end.getFullYear() : '', me: RESULT[r.result] || 'Joined', project: r.project,
        photos: r.photos_url || (p && p.photos) || '', programId: r.program_id, cert: S.certs.find(c => c.program_id === r.program_id) || null, teams: p ? p.teams : 0 };
    });
  };
  async function certUrl(c) {
    if (!c || !c.file_path) return null;
    const { data, error } = await db().storage.from('certificates').createSignedUrl(c.file_path, 300);
    return error ? null : data.signedUrl;
  }
  showCert = async function (ev) {
    const url = await certUrl(ev.cert);
    openModal(`<div><span class="eyebrow">Certificate</span><h2 id="modal-title">${esc(ev.title)}</h2>
      <p class="muted" style="font-size:12.5px;margin:2px 0 0">${ev.me} · Verify code ${esc(ev.cert ? ev.cert.verify_code : '—')}</p></div>
      ${url ? `<p>Your certificate is ready.</p>` : `<p class="muted">The organiser has issued your certificate, but the file is not uploaded yet.</p>`}
      <div class="modal-actions"><button class="btn ghost" type="button" data-close>Close</button>${url ? `<a class="btn primary" href="${esc(url)}" target="_blank" rel="noopener">${I('save', 'sm')}Download</a>` : ''}</div>`);
  };
  downloadCert = showCert;
  openPhotos = async function (ev) {
    const media = ev.programId ? await soft(db().from('event_media').select('photo_path,caption').eq('program_id', ev.programId).limit(12)) : [];
    const pics = [];
    for (const m of media) { const { data } = await db().storage.from('event-photos').createSignedUrl(m.photo_path, 600); if (data) pics.push([data.signedUrl, m.caption || '']); }
    openModal(`<div><span class="eyebrow">Event photos</span><h2 id="modal-title">${esc(ev.title)}</h2></div>
      ${pics.length ? `<div class="ph-grid">${pics.map(([u, c]) => `<figure><img src="${esc(u)}" alt="${esc(c)}" loading="lazy" style="width:100%;border-radius:8px"><figcaption>${esc(c)}</figcaption></figure>`).join('')}</div>` : `<p class="muted">No photos uploaded for this event yet.</p>`}
      <div class="modal-actions"><button class="btn ghost" type="button" data-close>Close</button>${ev.photos ? `<a class="btn primary" href="${esc(ev.photos)}" target="_blank" rel="noopener">Open the full album ${I('external', 'sm')}</a>` : ''}</div>`, true);
  };

  // ---------- S11 / S12: team workspace ----------
  // The old demo workspace stays in the page, hidden, so the old code that still draws it never breaks.
  const ws = $('#mp-ws');
  if (ws) {
    $$('[data-panel^="programs:"]', ws).forEach(p => { p.dataset.panel = p.dataset.panel.replace('programs:', 'programs-demo:'); p.hidden = true; });
    const bin = document.createElement('div'); bin.hidden = true; bin.id = 'ws-demo-bin';
    const head = ws.querySelector('.phead'), stat = ws.querySelector('.statrow'), tabs = ws.querySelector('[data-tabs="programs"]');
    head.before(Object.assign(document.createElement('div'), { id: 'ws-head' }));
    bin.append(head, stat); ws.append(bin);
    ['overview', 'learning', 'resources', 'discussions', 'submissions', 'feedback'].forEach(n => {
      const d = document.createElement('div'); d.dataset.panel = 'programs:' + n; d.id = 'ws-' + n; d.hidden = n !== 'overview'; ws.append(d);
    });
    tabs.querySelector('[data-tab="discussions"]').textContent = 'Team';
  }

  function openWorkspace(id) {
    const p = ALL.find(x => x.id === id); if (!p || !p.enrolled) { toast('Register for this program first.'); return; }
    S.cur = id; go('programs'); setTab('programs', 'overview'); renderMyProgs(); renderWorkspace();
  }
  window.IB.openWorkspace = openWorkspace;

  async function renderWorkspace() {
    const p = ALL.find(x => x.id === S.cur); if (!p || !$('#ws-head')) return;
    const t = p.myTeam, members = S.members[t.id] || [], tasks = S.tasks.filter(x => x.team_id === t.id), done = tasks.filter(x => x.status === 'done').length;
    $('#ws-head').innerHTML = `<header class="phead"><div class="phead-main">
        <span class="eyebrow"><span><a href="#discover">IB</a> / <a href="#programs">My programs</a></span></span>
        <h1 class="page-title" style="font-size:clamp(30px,4.4vw,44px)">${esc(p.title)}</h1>
        <div class="title-tags"><span class="mtag ink">Enrolled</span><span class="mtag">${esc(t.team_name)}</span><span class="mtag">${p.kind}</span><span class="mtag">${esc(p.format)}</span></div>
      </div><div class="phead-aside"><button class="btn primary" type="button" data-set-tab="programs:submissions">Submit ${I('arrow', 'sm')}</button></div></header>
      <div class="statrow">
        <div class="stat-c"><b>${tasks.length ? Math.round(done / tasks.length * 100) : 0}<small>%</small></b><span>Tasks done</span><div class="bar"><i style="width:${tasks.length ? done / tasks.length * 100 : 0}%"></i></div></div>
        <div class="stat-c"><b>${members.length}</b><span>Team members</span></div>
        <div class="stat-c"><b>${shortDate(p.closes)}</b><span>Sign-ups close · ${relDay(p.closes)}</span></div>
        <div class="stat-c"><b>${shortDate(p.endsAt)}</b><span>Submission due · ${relDay(p.endsAt)}</span></div>
      </div>`;
    // Overview: about, team (profile_cards), key dates
    $('#ws-overview').innerHTML = `<div class="grid-2" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(320px,100%),1fr));gap:20px">
      <section class="card" style="padding:22px"><h2 style="font-size:18px">About this ${p.kind.toLowerCase()}</h2><p class="muted">${esc(p.blurb)}</p>
        ${p.tracks.length ? `<h3 class="panel-title" style="margin-top:14px">Tracks</h3><div class="title-tags">${p.tracks.map(x => `<span class="mtag">${esc(x)}</span>`).join('')}</div>` : ''}</section>
      <section class="card" style="padding:22px"><h3 class="panel-title" style="margin-bottom:10px">Your team · ${esc(t.team_name)}</h3>
        ${members.map(m => `<div class="ev-team" style="margin-bottom:8px">${avatar(nameOf(m.user_id), 34)}<div><b>${esc(nameOf(m.user_id))}${m.user_id === meId() ? ' (you)' : ''}</b><small>${esc(m.position || m.role || '')}</small></div></div>`).join('')}
        ${t.leader_id === meId() ? `<button class="btn ghost sm" type="button" data-rename-team="${t.id}">Rename team</button>` : ''}
        <a class="btn ghost sm" href="#hall" data-hall-ev="${p.id}">${I('users', 'sm')}Find teammates</a></section>
      <section class="card" style="padding:22px"><h3 class="panel-title">Key dates</h3>
        ${[['Sign-ups close', p.closes], ['Submission due', p.endsAt]].map(([k, d]) => `<div class="d" style="display:flex;justify-content:space-between;padding:6px 0"><span>${k}</span><b>${fmtDate(d)}</b></div>`).join('')}
        <a class="btn ghost sm" href="#planner" style="margin-top:10px">${I('calendar', 'sm')}Plan tasks in the Planner</a></section></div>`;
    $('#ws-discussions').innerHTML = `<div class="empty">Team chat moves to Meetup Hall rooms when the hall is connected to the new backend (#25).</div>`;
    $('#ws-learning').innerHTML = $('#ws-resources').innerHTML = $('#ws-submissions').innerHTML = $('#ws-feedback').innerHTML = `<p class="muted">Loading…</p>`;
    const [mods, res, subs] = await Promise.all([
      soft(db().from('modules').select('*').eq('program_id', p.dbId).order('order_num')),
      soft(db().from('program_resources').select('*').eq('program_id', p.dbId).order('sort_order')),
      soft(db().from('submissions').select('*').eq('team_id', t.id).order('submitted_at', { ascending: false })),
    ]);
    if (S.cur !== p.id) return;
    // S12 learning modules
    $('#ws-learning').innerHTML = mods.length ? `<h2 style="font-size:18px;margin-bottom:12px">Learning path</h2>` + mods.map((m, i) => `<div class="module open"><div class="module-head"><span class="mstate cur">${i + 1}</span><span class="mnum" aria-hidden="true">​</span>
        <div class="mtitle"><b>${esc(m.title)}</b><small>${m.duration_min ? m.duration_min + ' min' : ''}${m.category ? ' · ' + esc(m.category) : ''}${m.is_locked ? ' · Locked' : ''}</small></div>
        ${m.video_url && !m.is_locked ? `<a class="btn primary sm" href="${esc(m.video_url)}" target="_blank" rel="noopener">Open ${I('external', 'sm')}</a>` : ''}</div>
        ${m.description ? `<div class="module-body"><p class="muted" style="font-size:13px">${esc(m.description)}</p></div>` : ''}</div>`).join('')
      : `<div class="empty">The organiser has not added learning modules to this program yet.</div>`;
    $('#ws-resources').innerHTML = res.length ? `<h2 style="font-size:18px;margin-bottom:14px">Resources</h2><div class="res-grid">${res.map(r => `<a class="res" ${r.url ? `href="${esc(r.url)}" target="_blank" rel="noopener"` : ''}><span class="ico">${I('file')}</span><div><b>${esc(r.title)}</b><small>${esc(r.note || r.kind || '')}</small></div>${I('external', 'sm')}</a>`).join('')}</div>`
      : `<div class="empty">No resources yet.</div>`;
    // S11 submit
    $('#ws-submissions').innerHTML = `<section class="card" style="padding:22px;display:grid;gap:12px"><h2 style="font-size:18px">Submit your project</h2>
        <form id="ws-sub-form" style="display:grid;gap:12px" novalidate>
          <div class="field"><label for="ws-sub-title">Project title</label><input class="text-input" id="ws-sub-title" maxlength="120" required></div>
          <div class="field"><label for="ws-sub-desc">What it does (problem, users, how AI is used)</label><textarea class="textarea" id="ws-sub-desc" rows="5"></textarea></div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px">
            <div class="field"><label for="ws-sub-app">App or repo link</label><input class="text-input" id="ws-sub-app" type="url" placeholder="https://"></div>
            <div class="field"><label for="ws-sub-video">Demo video link</label><input class="text-input" id="ws-sub-video" type="url" placeholder="https://"></div>
            <div class="field"><label for="ws-sub-round">Round</label><input class="text-input" id="ws-sub-round" value="Round 1"></div>
          </div>
          <p class="reg-note" id="ws-sub-note" role="status"></p>
          <div class="modal-actions" style="justify-content:flex-start"><button class="btn primary" type="submit">${I('check', 'sm')}Submit</button></div>
        </form></section>
      <h3 class="panel-title" style="margin:20px 0 10px">Your team's submissions</h3>
      ${subs.length ? `<div class="plist">${subs.map(s => `<article class="mrow"><div class="mrow-main"><h3>${esc(s.title)}</h3><p class="mrow-meta">${esc(s.round)} · ${fmtDate(new Date(s.submitted_at))} · by ${esc(nameOf(s.submitted_by))}</p>
          ${s.app_url ? `<a class="link-btn" href="${esc(s.app_url)}" target="_blank" rel="noopener">App</a> ` : ''}${s.video_url ? `<a class="link-btn" href="${esc(s.video_url)}" target="_blank" rel="noopener">Video</a>` : ''}</div>
          <div class="mrow-next"><div><b><span class="badge">${esc(s.status)}</span></b><small>Receipt ${esc(s.receipt_code)}</small></div></div></article>`).join('')}</div>` : '<div class="empty">Nothing submitted yet.</div>'}`;
    // S11 mentor feedback and AI score
    const subIds = subs.map(s => s.id);
    const [comments, scores] = subIds.length ? await Promise.all([
      soft(db().from('mentor_comments').select('*').in('submission_id', subIds).order('created_at', { ascending: false })),
      soft(db().from('scores').select('*').in('submission_id', subIds).order('judged_at', { ascending: false })),
    ]) : [[], []];
    if (S.cur !== p.id) return;
    const authorIds = [...new Set(comments.map(c => c.author_id).filter(Boolean))].filter(x => !S.cards[x]);
    if (authorIds.length) (await soft(api.cards(authorIds))).forEach(c => { S.cards[c.id] = c; });
    const title = id => (subs.find(s => s.id === id) || {}).title || 'Submission';
    const ai = scores.filter(s => s.source === 'ai'), human = scores.filter(s => s.source === 'human');
    const scoreCard = s => `<div class="card" style="padding:16px"><div style="display:flex;justify-content:space-between;gap:10px"><b>${esc(title(s.submission_id))}</b><span class="badge ${s.source === 'ai' ? 'accent' : 'ok'}">${s.source === 'ai' ? 'AI first pass' : 'Judge'}</span></div>
      <div class="ev-facts" style="margin-top:10px">${[['Innovation', s.innovation], ['Creativity', s.creativity], ['Functionality', s.functionality], ['Total', s.total + ' / 30']].map(([k, v]) => `<div><small>${k}</small><b>${v}</b></div>`).join('')}</div>
      ${s.comments ? `<p class="muted" style="font-size:13px;margin-top:8px">${esc(s.comments)}</p>` : ''}${s.recommendation ? `<small class="muted">Recommendation: ${esc(s.recommendation)}</small>` : ''}</div>`;
    $('#ws-feedback').innerHTML = `<h2 style="font-size:18px;margin-bottom:12px">Scores</h2>
      ${ai.length ? `<p class="muted" style="font-size:12.5px">AI scores are a first pass and advisory; a human judge gives the final score.</p>${ai.map(scoreCard).join('')}` : `<div class="empty">No AI score yet. The AI jury scores submissions when the organiser runs it.</div>`}
      ${human.map(scoreCard).join('')}
      <h2 style="font-size:18px;margin:22px 0 12px">Mentor feedback</h2>
      ${comments.length ? comments.map(c => `<div class="msg">${avatar(nameOf(c.author_id), 36)}<div><b>${esc(nameOf(c.author_id))}</b> <small class="muted">${esc(c.author_role || '')} · ${fmtDate(new Date(c.created_at))}${c.tag ? ' · ' + esc(c.tag.replace('_', ' ')) : ''}</small><p>${esc(c.comment)}</p>${c.meeting_link ? `<a class="link-btn" href="${esc(c.meeting_link)}" target="_blank" rel="noopener">Meeting link</a>` : ''}</div></div>`).join('') : '<div class="empty">No mentor feedback yet.</div>'}`;
  }

  document.addEventListener('submit', async e => {
    if (e.target.id !== 'ws-sub-form') return;
    e.preventDefault();
    const p = ALL.find(x => x.id === S.cur), note = $('#ws-sub-note'), val = id => $(id).value.trim();
    if (!val('#ws-sub-title')) { note.textContent = 'Give your project a title.'; note.classList.add('bad'); return; }
    const btn = e.target.querySelector('button[type="submit"]'); btn.disabled = true; note.textContent = 'Submitting…'; note.classList.remove('bad');
    try {
      const row = await q(db().from('submissions').insert({ team_id: p.myTeam.id, program_id: p.dbId, submitted_by: meId(), title: val('#ws-sub-title'),
        description: val('#ws-sub-desc') || null, app_url: val('#ws-sub-app') || null, video_url: val('#ws-sub-video') || null, round: val('#ws-sub-round') || 'Round 1' }).select('receipt_code').single(), 'Submitting');
      toast(`Submitted. Receipt ${row.receipt_code}`); renderWorkspace(); setTab('programs', 'submissions');
    } catch (err) { note.textContent = err.message; note.classList.add('bad'); btn.disabled = false; }
  });
  document.addEventListener('click', async e => {
    const b = e.target.closest('[data-rename-team]'); if (!b) return;
    const t = S.teams.find(x => x.id === b.dataset.renameTeam), name = prompt('New team name', t.team_name);
    if (!name || !name.trim() || name.trim() === t.team_name) return;
    try { await q(db().from('teams').update({ team_name: name.trim() }).eq('id', t.id), 'Renaming'); await refresh('Team renamed'); } catch (err) { toast(err.message); }
  });
  // Older "open workspace" links carry no program: open the current one, else your first program
  document.addEventListener('click', e => {
    const a = e.target.closest('a[data-set-tab^="programs:"]'); if (!a || !S.on || S.cur) return;
    const first = S.progs.find(x => x.enrolled); if (!first) return;
    e.preventDefault(); e.stopPropagation(); closeModal(); openWorkspace(first.id);
  }, true);

  // ---------- S11: tasks in the Planner ----------
  const hourOf = t => { if (!t) return 9; const [h, m] = String(t).split(':'); return +h + (+m >= 30 ? .5 : 0); };
  const COLORS = ['purple', 'blue', 'green', 'pink', 'violet'];
  const renderPlanner0 = renderPlanner;
  renderPlanner = function () {
    if (S.on) {
      const w0 = weekStart(0), progIx = id => Math.max(0, S.progs.findIndex(p => p.dbId === id));
      planner.events.splice(0, planner.events.length, ...S.tasks.filter(t => t.due_date).map((t, i) => {
        const d = new Date(t.due_date + 'T00:00:00'), week = Math.floor((dayStart(d) - w0) / (7 * 864e5)), start = Math.min(Math.max(hourOf(t.start_hour), START), END - 1);
        return { id: i + 1, dbId: t.id, week, day: (d.getDay() + 6) % 7, start, dur: Math.max(.5, Math.min(+t.hours || 1, END - start)), title: t.title,
          who: t.assigned_to ? nameOf(t.assigned_to) : 'Unassigned', color: COLORS[progIx(t.program_id) % COLORS.length], done: t.status === 'done' };
      }));
      planner.baseHours = 0;
    }
    renderPlanner0();
    if (S.on) plannerSide();
  };
  // The side column and the "Next submission" stat were hard-coded demo text. Draw them from my programs.
  function plannerSide() {
    const now = Date.now(), next = S.progs.filter(p => p.enrolled && p.endsAt && +p.endsAt >= now).sort((a, b) => a.endsAt - b.endsAt)[0];
    const st = $('#st-pdue'); if (st && st.previousElementSibling) st.previousElementSibling.textContent = next ? shortDate(next.endsAt) : '–';
    const side = $('#view-planner .side-col'); if (!side) return;
    const open = S.progs.filter(p => p.status === 'open' && !p.enrolled).length;
    // Keep the demo panels in the page (its own code still writes to #sub-checklist), just hidden.
    [...side.children].forEach(c => { if (c.id !== 'db-plan-side') c.hidden = true; });
    let box = $('#db-plan-side'); if (!box) { box = document.createElement('div'); box.id = 'db-plan-side'; side.prepend(box); }
    box.innerHTML = next
      ? `<div class="card panel"><h3 class="panel-title" style="margin-bottom:12px">Next submission</h3>
          <div class="sub-card"><div class="thumb" style="width:62px;height:62px"></div><div><div class="eyebrow">${esc(next.title)}</div><h4>${esc(next.myTeam.team_name)}</h4><div class="muted" style="font-size:12.5px">Due ${fmtDate(next.endsAt)} · ${relDay(next.endsAt)}</div></div></div>
          <button class="btn primary block lg" type="button" data-ws-open="${next.id}" style="margin-top:12px;justify-content:space-between">Open workspace ${I('chev-right')}</button></div>`
      : `<div class="card panel"><h3 class="panel-title" style="margin-bottom:12px">Next submission</h3>
          <div class="empty">No submission due. Join a program and its deadlines show up here.</div>
          <a class="btn primary block lg" href="#programs" style="margin-top:12px;justify-content:space-between">${open} open to join ${I('chev-right')}</a></div>`;
  }
  $('#cal-list').addEventListener('click', async e => {
    const b = e.target.closest('[data-done]'); if (!b || !S.on) return;
    const ev = planner.events.find(x => x.id == b.dataset.done); if (!ev || !ev.dbId) return;
    const status = ev.done ? 'todo' : 'done';   // the page flips ev.done right after this
    try {
      await q(db().from('tasks').update({ status, completed_at: status === 'done' ? new Date().toISOString() : null }).eq('id', ev.dbId), 'Task');
      const t = S.tasks.find(x => x.id === ev.dbId); if (t) t.status = status;
    } catch (err) { toast(err.message); setTimeout(renderPlanner); }
  }, true);
  // Add task: the old button only added to the demo list. Replace it with one that saves.
  const addBtn = $('#add-task');
  if (addBtn) {
    const nb = addBtn.cloneNode(true); addBtn.replaceWith(nb);
    nb.addEventListener('click', () => {
      if (!S.on) return;
      const mine = S.progs.filter(p => p.enrolled);
      if (!mine.length) { toast('Join a program first: tasks belong to your team.'); return; }
      const startOpts = []; for (let h = START; h < END; h += .5) startOpts.push(`<option value="${h}"${h === 14 ? ' selected' : ''}>${fmtH(h)}</option>`);
      const ws0 = weekStart(planner.week), dayOpts = DAYS.map((d, i) => { const x = new Date(ws0); x.setDate(ws0.getDate() + i); return `<option value="${isoDay(x)}"${i === 2 ? ' selected' : ''}>${d} ${x.getDate()} ${MON_S[x.getMonth()]}</option>`; });
      const memberOpts = p => (S.members[p.myTeam.id] || []).map(m => `<option value="${m.user_id}"${m.user_id === meId() ? ' selected' : ''}>${esc(nameOf(m.user_id))}</option>`).join('');
      openModal(`<h2 id="modal-title">Add task</h2>
        <form id="db-task-form" style="display:grid;gap:14px" novalidate>
          <div class="field"><label for="dt-title">Task</label><input class="text-input" id="dt-title" placeholder="e.g. Draft problem statement" autofocus></div>
          <div class="field"><label for="dt-prog">Program</label><select class="field-select" id="dt-prog">${mine.map(p => `<option value="${p.id}"${p.id === S.cur ? ' selected' : ''}>${esc(p.title)} · ${esc(p.myTeam.team_name)}</option>`).join('')}</select></div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px">
            <div class="field"><label for="dt-day">Day</label><select class="field-select" id="dt-day">${dayOpts.join('')}</select></div>
            <div class="field"><label for="dt-start">Start</label><select class="field-select" id="dt-start">${startOpts.join('')}</select></div>
            <div class="field"><label for="dt-dur">Duration</label><select class="field-select" id="dt-dur"><option value="1">1 hour</option><option value="2" selected>2 hours</option><option value="3">3 hours</option></select></div>
            <div class="field"><label for="dt-who">Owner</label><select class="field-select" id="dt-who">${memberOpts(mine.find(p => p.id === S.cur) || mine[0])}</select></div>
          </div>
          <p class="reg-note" id="dt-note" role="status"></p>
          <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn primary" type="submit">${I('plus', 'sm')}Add task</button></div>
        </form>`);
      $('#dt-prog').addEventListener('change', e => { $('#dt-who').innerHTML = memberOpts(ALL.find(x => x.id === e.target.value)); });
      $('#db-task-form').addEventListener('submit', async ev => {
        ev.preventDefault();
        const title = $('#dt-title').value.trim(), p = ALL.find(x => x.id === $('#dt-prog').value), note = $('#dt-note');
        if (!title) { note.textContent = 'Give the task a name so your team knows what it is.'; note.classList.add('bad'); return; }
        const h = +$('#dt-start').value;
        try {
          const row = await q(db().from('tasks').insert({ team_id: p.myTeam.id, program_id: p.dbId, title, due_date: $('#dt-day').value,
            start_hour: `${String(Math.floor(h)).padStart(2, '0')}:${h % 1 ? '30' : '00'}`, hours: +$('#dt-dur').value, assigned_to: $('#dt-who').value || null }).select('*').single(), 'Adding the task');
          S.tasks.push(row); closeModal(); renderPlanner(); toast(`Added “${title}”`);
        } catch (err) { note.textContent = err.message; note.classList.add('bad'); }
      });
    });
  }

  // ---------- S15: leaderboard per program ----------
  const renderBoard0 = renderBoard;
  renderBoard = async function () {
    if (!S.on) return renderBoard0();
    let fieldSel = $('#lb-field'); const whoSel = () => $('#lb-who');
    if (!fieldSel.dataset.db) {
      // the old selects still call the demo function they were given; swap them for clean copies
      ['#lb-season', '#lb-field', '#lb-who'].forEach(sel => { const o = $(sel), n = o.cloneNode(true); n.dataset.db = 1; o.replaceWith(n); n.addEventListener('change', () => renderBoard()); });
      fieldSel = $('#lb-field'); fieldSel.setAttribute('aria-label', 'Program');
      fieldSel.innerHTML = `<option value="all">All programs</option>` + S.progs.map(p => `<option value="${p.dbId}">${esc(p.title)}</option>`).join('');
      $('#lb-season').hidden = true;
    }
    fieldSel = $('#lb-field'); const prog = fieldSel.value, who = whoSel().value;
    let tq = db().from('team_members').select('team_id,program_id,user_id');
    if (prog !== 'all') tq = tq.eq('program_id', prog);
    const [tm, teams] = await Promise.all([soft(tq), soft(prog === 'all' ? db().from('teams').select('id,team_name,program_id') : db().from('teams').select('id,team_name,program_id').eq('program_id', prog))]);
    const ids = [...new Set(tm.map(m => m.user_id))];
    const cards = ids.length ? await soft(api.cards(ids)) : [];
    cards.forEach(c => { S.cards[c.id] = c; if (c.avatar_id && SPRITES[c.avatar_id] && c.full_name) CAST[c.full_name] = c.avatar_id; });
    const xp = id => (S.cards[id] && S.cards[id].xp_points) || 0;
    const rows = who === 'teams'
      ? teams.map(t => { const ms = tm.filter(m => m.team_id === t.id); return { n: t.team_name, x: ms.reduce((a, m) => a + xp(m.user_id), 0), p: ms.length, me: S.teams.some(x => x.id === t.id) }; })
      : cards.map(c => ({ n: c.full_name || 'Student', x: c.xp_points || 0, p: tm.filter(m => m.user_id === c.id).length, me: c.id === meId() }));
    rows.sort((a, b) => b.x - a.x || a.n.localeCompare(b.n));
    const pod = (r, cls, rank) => r ? `<div class="pod ${cls}">${rank === 1 ? `<svg class="pod-crown"><use href="#i-crown"/></svg>` : ''}<div class="pod-tag"><b>${esc(r.n)}</b><span class="num">${r.x.toLocaleString('en-MY')} XP</span></div>${avatar(r.n, rank === 1 ? 72 : 62)}<div class="pod-block">${rank}</div></div>` : '';
    $('#podium').innerHTML = pod(rows[1], 'second', 2) + pod(rows[0], 'first', 1) + pod(rows[2], 'third', 3);
    $('#lb-col').textContent = who === 'teams' ? 'Team' : 'Student';
    $('#lb-st-count').textContent = rows.length; $('#lb-st-count-l').textContent = who === 'teams' ? 'Teams ranked' : 'Students ranked';
    $('#lb-st-top').textContent = rows[0] ? rows[0].x.toLocaleString('en-MY') : '0';
    $('#lb-st-proj').textContent = (who === 'teams' ? rows.length : new Set(tm.map(m => m.team_id)).size);
    const myIx = rows.findIndex(r => r.me);
    $('#lb-st-team').textContent = myIx >= 0 ? '#' + (myIx + 1) : '–';
    $('#lb-st-team').nextElementSibling.textContent = who === 'teams' ? 'Your team' : 'Your rank';
    $('#lb-note').textContent = `XP from verified work · ${prog === 'all' ? 'all programs' : esc(fieldSel.selectedOptions[0].textContent)} · read ${fmtDate(new Date())}`;
    $('#lb-rows').innerHTML = rows.slice(3).map((r, i) => `<tr${r.me ? ' class="me-row"' : ''}><td class="r">${i + 4}</td><td><div class="who">${headAvatar(r.n, 42)}${esc(r.n)}${r.me ? ' <span class="mtag accent" style="font-size:10px;padding:1px 5px">You</span>' : ''}</div></td><td class="c num">${r.p}</td><td class="x num">${r.x.toLocaleString('en-MY')} XP</td></tr>`).join('')
      || `<tr><td colspan="4" class="muted" style="padding:14px">${rows.length ? 'Everyone is on the podium.' : 'Nobody has joined this program yet.'}</td></tr>`;
  };
})();
