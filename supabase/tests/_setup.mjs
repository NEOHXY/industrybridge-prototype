// Shared test setup: an empty in-memory Postgres (PGlite) prepared like a fresh Supabase project
// (auth schema with the auth.users columns the seed writes, auth.uid(), API roles, default grants),
// then every migration in order.
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import fs from 'node:fs';
import path from 'node:path';

export async function freshDb(migrationsDir, { migrate = true } = {}) {
  const db = new PGlite({ extensions: { vector } });
  await db.exec(`
    create schema if not exists auth;
    create schema if not exists extensions;
    create table if not exists auth.users (
      id uuid primary key, instance_id uuid, aud text, role text, email text,
      raw_app_meta_data jsonb default '{}', raw_user_meta_data jsonb default '{}',
      email_confirmed_at timestamptz, created_at timestamptz, updated_at timestamptz,
      confirmation_token text, recovery_token text, email_change_token_new text, email_change text);
    -- same as Supabase: the "sub" claim from either setting
    create or replace function auth.uid() returns uuid language sql stable as $$
      select coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''),
                      nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $$;
    do $$ begin create role anon nologin; exception when duplicate_object then null; end $$;
    do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$;
    do $$ begin create role service_role nologin bypassrls; exception when duplicate_object then null; end $$;
    grant usage on schema public, auth, extensions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  `);
  if (migrate) await runMigrations(db, migrationsDir);
  return db;
}

export const migrationFiles = dir => fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
export async function runMigrations(db, dir) {
  for (const f of migrationFiles(dir)) await db.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
}

export function reporter() {
  let ok = 0, bad = 0;
  return {
    check(label, cond) { cond ? ok++ : bad++; console.log(`${cond ? 'PASS' : 'FAIL'} ${label}`); },
    done() { console.log(`\n${ok} passed, ${bad} failed`); process.exit(bad ? 1 : 0); },
  };
}
