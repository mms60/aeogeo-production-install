'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
let PGlite;
try { ({PGlite} = require('@electric-sql/pglite')); } catch { /* dev dependencies not installed */ }

test('migration 34 creates private email tables that only the service role can touch', {skip: !PGlite && 'Install dev dependencies for the PostgreSQL integration test.'}, async () => {
  const db = new PGlite();
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql as $$ select null::uuid $$;
  `);
  await db.exec(fs.readFileSync(path.join(__dirname, '../database/34-email-system.sql'), 'utf8'));

  const privileges = (await db.query(`
    select c.relrowsecurity as rls,
      has_table_privilege('anon', 'public.email_log', 'SELECT') as anon_log,
      has_table_privilege('authenticated', 'public.email_log', 'SELECT') as user_log,
      has_table_privilege('service_role', 'public.email_log', 'INSERT') as service_log,
      has_table_privilege('anon', 'public.contact_submissions', 'SELECT') as anon_contact,
      has_table_privilege('service_role', 'public.contact_submissions', 'INSERT') as service_contact
    from pg_class c where c.oid = 'public.email_log'::regclass
  `)).rows[0];
  assert.deepEqual(privileges, {
    rls: true,
    anon_log: false,
    user_log: false,
    service_log: true,
    anon_contact: false,
    service_contact: true
  });

  const insertLog = (key) => db.query(
    `insert into public.email_log (idempotency_key, kind, to_email, subject, status)
     values ($1, 'contact', 'owner@example.com', 'Contact form', 'sent') returning id`,
    [key]
  );
  const first = (await insertLog('contact:abc')).rows[0];
  assert.match(first.id, /^[0-9a-f-]{36}$/);
  await assert.rejects(() => insertLog('contact:abc'), 'a repeated dedupe key must be refused');

  await db.query(
    `insert into public.contact_submissions (name, email, message, message_hash, ip_hash, email_log_id)
     values ('Dana', 'dana@example.com', 'Hello', 'hash', 'ip', $1)`,
    [first.id]
  );
  assert.equal((await db.query('select count(*)::int as n from public.contact_submissions')).rows[0].n, 1);

  // The updated_at trigger keeps the log honest for the retry window.
  await db.query("update public.email_log set status = 'failed' where id = $1", [first.id]);
  const touched = (await db.query('select updated_at > created_at as touched from public.email_log where id = $1', [first.id])).rows[0];
  assert.equal(touched.touched, true);

  await assert.rejects(
    db.query("insert into public.email_log (idempotency_key, kind, to_email, subject, status) values ('k', 'contact', 'a@b.co', 's', 'unknown')"),
    'the status check must hold'
  );
});
