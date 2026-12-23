// IndustryBridge · the "new competitions" email. Pure text building, no I/O: `notify` reads who is due and sends it.
export type Program = {
  id: string; code: string | null; name: string; host_org: string | null; theme: string | null; format: string | null;
  deadline_registration: string | null; prize_pool_rm: number | null;
};
export type Due = { user_id: string; email: string; full_name: string | null; programs: Program[] };

const FORMAT: Record<string, string> = { online: 'Online', physical: 'In person', hybrid: 'Hybrid' };
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

export function newProgramsEmail(u: Pick<Due, 'full_name' | 'programs'>, site: string) {
  const day = (d: string) => new Date(d + 'T00:00:00Z').toLocaleDateString('en-MY', { timeZone: 'UTC', dateStyle: 'medium' });
  const link = (p: Program) => `${site}index.html#p-${encodeURIComponent((p.code ?? p.id).toLowerCase())}`;
  const facts = (p: Program) => [p.host_org, p.format ? FORMAT[p.format] ?? p.format : null,
    p.prize_pool_rm ? `RM ${Number(p.prize_pool_rm).toLocaleString('en-MY')} in prizes` : null,
    p.deadline_registration ? `register by ${day(p.deadline_registration)}` : null].filter(Boolean).join(' · ');
  const n = u.programs.length, first = (u.full_name ?? '').split(' ')[0];
  return {
    subject: n === 1 ? `New competition: ${u.programs[0].name}` : `${n} new competitions on IndustryBridge`,
    text: `${first ? `Hi ${first},\n\n` : ''}${n === 1 ? 'A competition has' : `${n} competitions have`} just opened for registration.\n\n` +
      u.programs.map(p => `${p.name}\n${facts(p)}\n${link(p)}`).join('\n\n') +
      `\n\nYou asked for these emails. Change or stop them in your account menu, under Competition emails: ${site}\n— IndustryBridge`,
    html: `<div style="font-family:Arial,sans-serif;max-width:520px;color:#1b1f17">
    <h2 style="font-size:18px;margin:0 0 6px">${n === 1 ? 'A new competition' : `${n} new competitions`}</h2>
    <p style="margin:0 0 14px;color:#5f6658">${first ? `Hi ${esc(first)}, ` : ''}registration has just opened.</p>
    ${u.programs.map(p => `<p style="margin:0 0 14px;font-size:14px"><a href="${esc(link(p))}" style="color:#4d6a22;font-weight:700">${esc(p.name)}</a><br><span style="color:#5f6658">${esc(facts(p))}</span></p>`).join('')}
    <p style="margin:16px 0 0;font-size:12px;color:#8a9080">You asked for these emails. Change or stop them in your account menu on <a href="${esc(site)}">IndustryBridge</a>, under Competition emails.</p></div>`,
  };
}
