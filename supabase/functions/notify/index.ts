// IndustryBridge · `notify` Edge Function (T1.5). Sends platform emails that need no AI.
//
//   POST /functions/v1/notify  { "type": "submission_receipt", "submission_id": "<uuid>" }
//   POST /functions/v1/notify  { "type": "new_programs" }
//   POST /functions/v1/notify  { "type": "reminders" }
//
// The first is called by the database trigger on new submissions, the other two by pg_cron once a day (all pg_net).
// It takes nothing but the id, re-reads everything with the service role and skips what was already sent (email_log,
// program_alerts, reminders.sent_at), so calling it again (or by hand) can never spam anyone.
// Deploy with --no-verify-jwt: the trigger sends no JWT, and the endpoint reveals nothing.
import { admin, esc, sendEmail } from '../_shared/email.ts';
import { type Due, newProgramsEmail } from '../_shared/new_programs.ts';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

Deno.serve(async req => {
  if (req.method !== 'POST') return json({ ok: false, error: 'POST only' }, 405);
  let body: { type?: string; submission_id?: string };
  try { body = await req.json(); } catch { return json({ ok: false, error: 'JSON body expected' }, 400); }

  if (body.type === 'submission_receipt') return json(await submissionReceipt(String(body.submission_id ?? '')));
  if (body.type === 'new_programs') return json(await newPrograms());
  if (body.type === 'reminders') return json(await reminders());
  return json({ ok: false, error: 'unknown type' }, 400);
});

async function submissionReceipt(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { ok: false, error: 'bad submission_id' };
  const db = admin();

  const { data: s, error } = await db.from('submissions')
    .select('id, title, round, receipt_code, submitted_at, app_url, video_url, team_id, program_id')
    .eq('id', id).maybeSingle();
  if (error || !s) return { ok: false, error: 'submission not found' };

  const [{ data: team }, { data: program }, { data: members }] = await Promise.all([
    db.from('teams').select('team_name').eq('id', s.team_id).maybeSingle(),
    db.from('programs').select('name, host_id').eq('id', s.program_id).maybeSingle(),
    db.from('team_members').select('user_id, profiles(email, full_name)').eq('team_id', s.team_id),
  ]);
  let hostEmail: string | undefined;
  if (program?.host_id) {
    const { data: host } = await db.from('profiles').select('email').eq('id', program.host_id).maybeSingle();
    hostEmail = host?.email ?? undefined;
  }

  const when = new Date(s.submitted_at).toLocaleString('en-MY', { timeZone: 'Asia/Kuala_Lumpur', dateStyle: 'medium', timeStyle: 'short' });
  const rows: [string, string][] = [
    ['Receipt', s.receipt_code], ['Project', s.title], ['Team', team?.team_name ?? '—'],
    ['Program', program?.name ?? '—'], ['Round', s.round], ['Received', `${when} (Malaysia time)`],
  ];
  const subject = `Submission received: ${s.title} (${s.receipt_code})`;
  const text = `Your team's project was received.\n\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n` +
    `Keep the receipt code: the organiser uses it if anything about your submission needs checking.\n— IndustryBridge`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:520px;color:#1b1f17">
    <h2 style="font-size:18px;margin:0 0 6px">Submission received</h2>
    <p style="margin:0 0 14px;color:#5f6658">Your team's project was received. Keep the receipt code: the organiser uses it if anything about your submission needs checking.</p>
    <table style="border-collapse:collapse;width:100%;font-size:14px">${rows.map(([k, v]) =>
      `<tr><td style="padding:6px 10px 6px 0;color:#5f6658;white-space:nowrap">${esc(k)}</td><td style="padding:6px 0;font-weight:${k === 'Receipt' ? 700 : 400}">${esc(v)}</td></tr>`).join('')}</table>
    <p style="margin:16px 0 0;font-size:12px;color:#8a9080">IndustryBridge · you get this because you are in team ${esc(team?.team_name ?? '')}.</p></div>`;

  const results = [];
  for (const m of (members ?? []) as { user_id: string; profiles: { email: string; full_name: string | null } | null }[]) {
    if (!m.profiles?.email) continue;
    results.push({
      member: m.user_id,
      ...(await sendEmail({
        to: m.profiles.email, toName: m.profiles.full_name ?? undefined, subject, html, text, kind: 'receipt',
        ref: `receipt:${s.id}:${m.user_id}`, cc: hostEmail ? [hostEmail] : [],
      }, db)),
    });
  }
  return { ok: true, receipt: s.receipt_code, results };
}

// ---------- "new competitions": one email per person with everything that opened since the last one ----------
async function newPrograms() {
  const db = admin();
  const { data, error } = await db.rpc('take_program_alerts', { p_limit: 40 });   // marks them as sent; a failed one is put back
  if (error) { console.error(error.message); return { ok: false, error: 'could not read who is due' }; }
  const { data: s } = await db.from('app_settings').select('value').eq('key', 'site_url').maybeSingle();
  const site = String(s?.value ?? 'https://neohxy.github.io/industrybridge-prototype/').replace(/\/?$/, '/');
  let sent = 0, failed = 0;
  for (const u of (data ?? []) as Due[]) {
    const res = await sendEmail({ to: u.email, toName: u.full_name ?? undefined, kind: 'new_programs',
      ref: `new_programs:${u.user_id}:${u.programs.map(p => p.id).sort().join(',')}`, ...newProgramsEmail(u, site) }, db);
    if (res.sent) sent++;
    else if (res.error) { failed++; await db.rpc('release_program_alerts', { p_user: u.user_id, p_programs: u.programs.map(p => p.id) }); }
  }
  return { ok: true, people: (data ?? []).length, sent, failed };
}

// ---------- "Remind me": one email per reminder on its day ----------
async function reminders() {
  const db = admin();
  const { data, error } = await db.rpc('take_due_reminders', { p_limit: 40 });   // marks them as sent; a failed one is put back
  if (error) { console.error(error.message); return { ok: false, error: 'could not read who is due' }; }
  const { data: s } = await db.from('app_settings').select('value').eq('key', 'site_url').maybeSingle();
  const site = String(s?.value ?? 'https://neohxy.github.io/industrybridge-prototype/').replace(/\/?$/, '/');
  let sent = 0, failed = 0;
  for (const r of (data ?? []) as { id: string; email: string; full_name: string | null; program_id: string; code: string | null; program: string; closes: string }[]) {
    const link = `${site}index.html#p-${(r.code ?? r.program_id).toLowerCase()}`;
    const day = new Date(r.closes + 'T00:00:00+08:00').toLocaleDateString('en-MY', { timeZone: 'Asia/Kuala_Lumpur', dateStyle: 'long' });
    const res = await sendEmail({
      to: r.email, toName: r.full_name ?? undefined, kind: 'reminder', ref: `reminder:${r.id}`,
      subject: `Reminder: registration for ${r.program} closes on ${day}`,
      text: `You asked us to remind you.\n\n${r.program}\nRegistration closes on ${day}.\n${link}\n\n— IndustryBridge`,
      html: `<div style="font-family:Arial,sans-serif;max-width:520px;color:#1b1f17"><p>You asked us to remind you.</p>
        <p><b>${esc(r.program)}</b><br>Registration closes on ${esc(day)}.</p><p><a href="${esc(link)}">Open the competition</a></p></div>`,
    }, db);
    if (res.sent) sent++;
    else if (res.error) { failed++; await db.rpc('release_reminder', { p_id: r.id }); }
  }
  return { ok: true, due: (data ?? []).length, sent, failed };
}
