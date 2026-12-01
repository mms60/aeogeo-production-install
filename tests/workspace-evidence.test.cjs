'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');

const source=fs.readFileSync(path.join(__dirname,'../site/assets/workspace.js'),'utf8');
const websiteId='11111111-1111-4111-8111-111111111111';
const issueId='22222222-2222-4222-8222-222222222222';
const page='https://sample.example/pricing';

function element(id,onView){
 let html='';
 return {
  id,hidden:false,className:'',textContent:'',value:'',
  addEventListener(){},
  querySelector(){return {disabled:false};},
  get innerHTML(){return html;},
  set innerHTML(value){
   html=String(value);
   if(id==='workspace-view')onView(html);
  }
 };
}

async function renderIssueDetail({finding=null,evidence={}}={}){
 const elements=new Map();
 let resolveView;
 const firstView=new Promise(resolve=>{resolveView=resolve;});
 const getElement=id=>{
  if(!elements.has(id))elements.set(id,element(id,html=>{
   if(id==='workspace-view')resolveView(html);
  }));
  return elements.get(id);
 };
 const issue={
  id:issueId,website_id:websiteId,title:'Monitoring finding',page_url:page,evidence,
  severity:'medium',explanation:'Review this finding.',recommended_correction:'Fix the page.',
  status:'new',verification:'unverified',date_discovered:'2026-01-03T00:00:00Z',
  date_completed:null,updated_at:'2026-01-03T00:00:00Z'
 };
 const data={
  issue,
  website:{id:websiteId,name:'Sample site',url:'https://sample.example/',url_host:'sample.example'},
  finding,audit:null,verificationRun:null,revision:null
 };
 const context={
  console,URL,
  location:{pathname:'/app/websites/'+websiteId+'/issues/'+issueId,search:'',hash:'',replace(){}},
  history:{pushState(){},replaceState(){}},
  window:{
   supabase:{createClient:()=>({auth:{getSession:async()=>({data:{session:{access_token:'test'}},error:null})}})},
   addEventListener(){}
  },
  document:{getElementById:getElement,addEventListener(){}},
  fetch:async()=>({ok:true,status:200,json:async()=>data})
 };
 vm.runInNewContext(source,context,{filename:'workspace.js'});
 await Promise.race([
  firstView,
  new Promise((_,reject)=>setTimeout(()=>reject(new Error('workspace issue detail did not render')),1000))
 ]);
 await new Promise(resolve=>setTimeout(resolve,10));
 return elements.get('workspace-view').innerHTML;
}

function evidenceSection(html){
 const start=html.indexOf('<h2>Evidence</h2>');
 const end=html.indexOf('<aside>',start);
 assert.ok(start>=0&&end>start,'issue detail should have an Evidence section');
 return html.slice(start,end);
}

test('issue detail renders page_url evidence when monitoring affectedPages is missing or empty',async()=>{
 for(const evidence of [{},{affectedPages:[]}]){
  const section=evidenceSection(await renderIssueDetail({finding:null,evidence}));
  assert.match(section,/class="workspace-evidence"/);
  assert.ok(section.includes('href="'+page+'"'),'page_url is linked in the Evidence section');
  assert.ok(section.includes('>'+new URL(page).pathname+'</a>'),'page_url is shown in the Evidence section');
  assert.doesNotMatch(section,/No affected-page list was recorded for this item\./);
 }
});

test('issue detail keeps the no-list message for imported issues without evidence',async()=>{
 const section=evidenceSection(await renderIssueDetail({finding:{id:'finding-1'},evidence:{}}));
 assert.match(section,/No affected-page list was recorded for this item\./);
 assert.doesNotMatch(section,/class="workspace-evidence"/);
 assert.ok(!section.includes(page),'the page_url fallback is not injected for imported issues');
});
