'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
let PGlite;
try { ({ PGlite } = require('@electric-sql/pglite')); } catch {}

test('migration 33 creates a private, constrained Business Listing Builder order table', { skip: !PGlite && 'Install dev dependencies for the PostgreSQL integration test.' }, async () => {
  const db = new PGlite();
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql as $$ select null::uuid $$;
  `);
  await db.exec(fs.readFileSync(path.join(__dirname, '../database/33-business-listing-orders.sql'), 'utf8'));

  const table = (await db.query("select c.relrowsecurity as rls, has_table_privilege('anon', 'public.business_listing_orders', 'SELECT') as anon, has_table_privilege('authenticated', 'public.business_listing_orders', 'SELECT') as authenticated, has_table_privilege('service_role', 'public.business_listing_orders', 'INSERT') as service from pg_class c where c.oid = 'public.business_listing_orders'::regclass")).rows[0];
  assert.deepEqual(table, { rls: true, anon: false, authenticated: false, service: true });

  await db.exec(`insert into public.business_listing_orders
    (buyer_email, tier, amount, locations)
    values ('buyer@example.com', 'beginner', 6700, '[{"name":"Dallas Family Dental"}]'::jsonb)`);
  assert.equal((await db.query('select count(*)::int as n from public.business_listing_orders')).rows[0].n, 1);

  await assert.rejects(
    db.exec(`insert into public.business_listing_orders (buyer_email, tier, amount, locations) values ('buyer@example.com', 'premium', 6700, '[]'::jsonb)`),
    /tier|check constraint/i
  );
  await assert.rejects(
    db.exec(`insert into public.business_listing_orders (buyer_email, tier, amount, locations) values ('buyer@example.com', 'beginner', 6700, '{}'::jsonb)`),
    /locations_array|check constraint/i
  );
  await assert.rejects(
    db.exec(`insert into public.business_listing_orders (buyer_email, tier, amount, locations) values ('buyer@example.com', 'beginner', 0, '[]'::jsonb)`),
    /amount|check constraint/i
  );

  await db.close();
});
