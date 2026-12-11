/* IndustryBridge · frontend data layer (T1.8 / M20).
 * One small wrapper around supabase-js. Pages call IB.api.* and never talk to localStorage for data.
 * Needs, in this order: supabase-js (UMD), supabase-config.js (public URL + publishable key), this file.
 *
 * Team rules this file follows:
 *  1. Other people's info is read from the `profile_cards` view (no email). `profiles` is only read for the
 *     signed-in user's own row.
 *  2. A new login is a `student` only. Other roles are granted by an admin, so there is no function here that
 *     adds a role: `roles()` only reads them.
 */
(function () {
  const C = window.IB_SUPABASE;
  const ROLE_ORDER = ['student', 'client', 'mentor', 'expert', 'partner', 'admin'];
  let sb = null;

  function client() {
    if (sb) return sb;
    if (!window.supabase || !C || !C.url || !C.key) throw new Error('Could not load the sign-in service. Check your connection and refresh.');
    sb = window.supabase.createClient(C.url, C.key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
    return sb;
  }

  // One readable message for every failure; never a silent fallback to demo data.
  function fail(error, what) {
    const msg = (error && (error.message || error.error_description)) || String(error || 'Something went wrong.');
    if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) return new Error('Could not reach IndustryBridge. Check your connection and try again.');
    if (/JWT|not authenticated|permission denied|row-level security/i.test(msg)) return new Error((what ? what + ': ' : '') + 'you do not have access to this. Sign in again, or ask an admin.');
    return new Error((what ? what + ': ' : '') + msg);
  }
  async function run(promise, what) {
    const { data, error } = await promise;
    if (error) throw fail(error, what);
    return data;
  }

  // Where Google and the email link come back to: this page, without the hash or query.
  const back = () => location.origin + location.pathname;

  const api = {
    /** The raw supabase-js client, for later tickets that need a call this file does not wrap yet. */
    client,

    /** Current session or null. */
    async session() {
      const data = await run(client().auth.getSession(), 'Sign-in');
      return data.session || null;
    },

    /** Calls fn(event, session) on sign-in, sign-out and token refresh. Returns an unsubscribe function. */
    onAuth(fn) {
      const { data } = client().auth.onAuthStateChange((event, session) => fn(event, session));
      return () => data.subscription.unsubscribe();
    },

    async signInGoogle() {
      await run(client().auth.signInWithOAuth({ provider: 'google', options: { redirectTo: back() } }), 'Google sign-in');
    },

    async signInEmail(email) {
      email = String(email || '').trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Please enter a valid email address.');
      await run(client().auth.signInWithOtp({ email, options: { emailRedirectTo: back() } }), 'Email sign-in');
    },

    async signOut() {
      await run(client().auth.signOut(), 'Sign-out');
    },

    /** The signed-in user's own profile row (the only place this app reads `profiles`). */
    async me() {
      const s = await api.session();
      if (!s) return null;
      const row = await run(client().from('profiles').select('*').eq('id', s.user.id).maybeSingle(), 'Your profile');
      // The sign-up trigger creates the row; if it is missing, fall back to what the login itself says.
      return row || { id: s.user.id, email: s.user.email, full_name: s.user.user_metadata?.full_name || s.user.user_metadata?.name || null, avatar_id: null };
    },

    /** Roles the signed-in user holds (read only). Always filtered to the user's own id: an admin can read everyone's. */
    async roles() {
      const s = await api.session();
      if (!s) return [];
      const rows = await run(client().from('user_roles').select('role').eq('user_id', s.user.id), 'Your roles');
      const have = rows.map(r => r.role);
      return ROLE_ORDER.filter(r => have.includes(r));
    },

    /** Change fields of your own profile (only the columns RLS lets a user update). Returns the new row. */
    async updateMe(fields) {
      const s = await api.session();
      if (!s) throw new Error('Please sign in first.');
      return run(client().from('profiles').update(fields).eq('id', s.user.id).select('*').single(), 'Saving your profile');
    },

    /** Pick a pixel character (S03). Fails clearly if that character is not in the `avatars` table yet. */
    async setAvatar(key) {
      try { return await api.updateMe({ avatar_id: key }); }
      catch (e) {
        if (/foreign key|avatars/i.test(e.message)) throw new Error('This character is not in the avatars list yet. Ask an admin to load the avatars.');
        throw e;
      }
    },

    /** Other people, from `profile_cards` (no email). ids: optional list of profile ids. */
    async cards(ids) {
      let q = client().from('profile_cards').select('*');
      if (ids && ids.length) q = q.in('id', ids);
      return run(q, 'People');
    },

    /** Characters other people already use, so no two accounts look the same: { avatar_id: full_name }. */
    async takenAvatars() {
      const s = await api.session();
      const rows = await run(client().from('profile_cards').select('id,full_name,avatar_id').not('avatar_id', 'is', null), 'Characters');
      const out = {};
      rows.forEach(r => { if (!s || r.id !== s.user.id) out[r.avatar_id] = r.full_name || 'Someone'; });
      return out;
    },

    /** Characters that can be picked (rows in `avatars`). */
    async avatarList() {
      return run(client().from('avatars').select('id,name'), 'Characters');
    },
  };

  window.IB = window.IB || {};
  window.IB.api = api;
})();
