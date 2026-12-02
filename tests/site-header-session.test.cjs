'use strict';
/*
 * The header swaps exactly one account link: `Sign in` when there is no stored
 * session, `Workspace` when a Supabase session marker is in localStorage. That
 * swap is the only thing standing between a signed-in visitor and a login page,
 * and a string match on the script cannot prove it works. So run the real
 * site-header.js inside jsdom against the real header template, with a session
 * stored the way production stores one, and assert both directions.
 */
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{JSDOM}=require('jsdom');

const root=path.resolve(__dirname,'..');
const template=fs.readFileSync(path.join(root,'templates/site-header.html'),'utf8');
const headerJs=fs.readFileSync(path.join(root,'site/assets/site-header.js'),'utf8');

// Supabase keeps one entry per project in localStorage, keyed by the project ref.
// Its value is the session object Supabase JS writes: access_token + refresh_token.
const SESSION_KEY='sb-ftwohoenimegsmtliqgz-auth-token';
const storedSession=()=>JSON.stringify({
  access_token:'test-access-token',
  token_type:'bearer',
  expires_in:3600,
  expires_at:Math.floor(Date.now()/1000)+3600,
  refresh_token:'test-refresh-token',
  user:{id:'00000000-0000-4000-8000-000000000000'}
});

// jsdom has no matchMedia and the header needs one for its desktop breakpoint.
function load({session=null}={}){
  const dom=new JSDOM(`<!doctype html><html><body>${template}</body></html>`,{
    url:'https://aeogeosearch.com/pricing',
    runScripts:'outside-only'
  });
  const {window}=dom;
  window.matchMedia=()=>({matches:true,addEventListener(){},removeEventListener(){}});
  if(session)window.localStorage.setItem(SESSION_KEY,session);
  window.eval(headerJs);
  const q=selector=>window.document.querySelector(selector);
  return {
    window,
    header:q('header.website-header'),
    workspace:q('.website-workspace'),
    signIn:q('.website-signin'),
    workspaceCount:window.document.querySelectorAll('.website-workspace').length,
    signInCount:window.document.querySelectorAll('.website-signin').length,
    currentPage:window.document.querySelector('#site-navigation a[aria-current="page"]')
  };
}

test('the header script runs against the real template and finds one link of each kind',()=>{
  const h=load();
  assert.ok(h.header,'the header template must contain header.website-header');
  assert.equal(h.workspaceCount,1,'exactly one Workspace link, which the script toggles');
  assert.equal(h.signInCount,1,'exactly one Sign in link, which the script toggles');
  // Sentinel that the IIFE reached its end: it marks the nav link for /pricing.
  assert.ok(h.currentPage,'site-header.js must run to completion and mark the current page');
});

test('signed out: Sign in is offered and the Workspace link stays hidden',()=>{
  const h=load();
  assert.equal(h.signIn.hidden,false,'Sign in must be visible without a stored session');
  assert.equal(h.workspace.hidden,true,'Workspace must stay hidden without a stored session');
});

test('a stored session replaces Sign in with the Workspace link',()=>{
  const h=load({session:storedSession()});
  assert.equal(h.workspace.hidden,false,'Workspace must be shown when a Supabase session is stored');
  assert.equal(h.signIn.hidden,true,'Sign in must be hidden when a Supabase session is stored');
  assert.equal(h.workspace.getAttribute('href'),'/app/dashboard/','the Workspace link must point at the dashboard');
  assert.equal(h.signIn.getAttribute('href'),'/login/?next=%2Fapp%2Fdashboard%2F','the Sign in link must keep its next destination');
});

test('signing out reverts the swap to Sign in without a reload',()=>{
  const h=load({session:storedSession()});
  h.window.localStorage.removeItem(SESSION_KEY);
  h.window.dispatchEvent(new h.window.StorageEvent('storage',{key:SESSION_KEY,newValue:null}));
  assert.equal(h.workspace.hidden,true,'Workspace must hide again once the session is gone');
  assert.equal(h.signIn.hidden,false,'Sign in must come back once the session is gone');
});
