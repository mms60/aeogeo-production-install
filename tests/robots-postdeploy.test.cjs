'use strict';
const {test} = require('node:test'),assert = require('node:assert/strict'),fs = require('node:fs'),path = require('node:path');
const {checkRobots} = require('../scripts/postdeploy-smoke.cjs');

const local = fs.readFileSync(path.join(__dirname, '..', 'site', 'robots.txt'));

test('the live robots.txt must match site/robots.txt byte-for-byte', () => {
  assert.doesNotThrow(() => checkRobots(local, Buffer.from(local)));
});

test('one changed robots.txt byte fails the post-deploy check', () => {
  const live = Buffer.from(local);
  live[live.length - 2] ^= 1;
  assert.throws(() => checkRobots(local, live), /robots\.txt differs from site\/robots\.txt/);
});

test('line-ending changes fail the post-deploy check', () => {
  const live = Buffer.from(local.toString('utf8').replace(/\n/g, '\r\n'));
  assert.throws(() => checkRobots(local, live), /robots\.txt differs from site\/robots\.txt/);
});

test('a missing or different-length robots.txt fails the post-deploy check', () => {
  assert.throws(() => checkRobots(local, Buffer.from(local.toString('utf8').slice(0, -1))), /robots\.txt differs from site\/robots\.txt/);
});
