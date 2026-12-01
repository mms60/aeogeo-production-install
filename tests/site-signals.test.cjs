'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {signalKey,signalPlan}=require('../netlify/functions/lib/site-signals');

const websiteId='11111111-1111-4111-8111-111111111111';
const websiteUrl='https://signals.example/';

test('the first scan records a baseline and opens nothing',()=>{
 const plan=signalPlan({websiteId,websiteUrl,current:{robotsHash:'new',structureHash:'new'},previous:{},nowIso:'2026-12-01T00:00:00Z'});
 assert.deepEqual(plan,{create:[],reopenIds:[],changed:[]});
});

test('a robots or structure change opens one stable issue',()=>{
 const plan=signalPlan({
  websiteId,websiteUrl,
  current:{robotsHash:'new',structureHash:'new',structurePages:12,sitemapUrls:20},
  previous:{robotsHash:'old',structureHash:'old'},
  nowIso:'2026-12-01T00:00:00Z'
 });
 assert.deepEqual(plan.changed,['robots_changed','structure_changed']);
 assert.equal(plan.create.length,2);
 assert.equal(plan.create[0].issue_key,signalKey(websiteId,'robots'));
 assert.equal(plan.create[0].recommended_tool,'robots_generator');
 assert.equal(plan.create[1].recommended_tool,'technical_health');
 assert.match(plan.create[1].explanation,/12 pages/);
});

test('an existing issue is not duplicated, and a closed one reopens',()=>{
 const robotsKey=signalKey(websiteId,'robots');
 const plan=signalPlan({
  websiteId,websiteUrl,
  current:{robotsHash:'new'},
  previous:{robotsHash:'old'},
  issues:[{id:'robots-issue',issue_key:robotsKey,status:'completed'}],
  nowIso:'2026-12-01T00:00:00Z'
 });
 assert.equal(plan.create.length,0);
 assert.deepEqual(plan.reopenIds,['robots-issue']);
});

test('an unchanged hash does not open an issue',()=>{
 const plan=signalPlan({websiteId,websiteUrl,current:{robotsHash:'same'},previous:{robotsHash:'same'},nowIso:'2026-12-01T00:00:00Z'});
 assert.deepEqual(plan.changed,[]);
 assert.equal(plan.create.length,0);
});
