'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),cheerio=require('cheerio');

const ROOT=path.join(__dirname,'..');
const APP=fs.readFileSync(path.join(ROOT,'site/assets/app.js'),'utf8');

function readObject(source,marker){
  const start=source.indexOf(marker);
  assert.ok(start>=0,marker+' exists');
  let index=start+marker.length,depth=0,inString=false,quote='',escaped=false;
  for(;index<source.length;index++){
    const char=source[index];
    if(inString){
      if(escaped)escaped=false;
      else if(char==='\\')escaped=true;
      else if(char===quote)inString=false;
      continue;
    }
    if(char==='"'||char==="'"){inString=true;quote=char;continue;}
    if(char==='{')depth++;
    else if(char==='}'){
      depth--;
      if(depth===0){index++;break;}
    }
  }
  return JSON.parse(source.slice(start+marker.length,index));
}

function clean(value){
  return String(value||'').replace(/\s+/g,' ').trim();
}

function pageFile(route){
  if(route==='/')return path.join(ROOT,'site/index.html');
  const direct=path.join(ROOT,'site',route.slice(1)+'.html');
  if(fs.existsSync(direct))return direct;
  return path.join(ROOT,'site',route.slice(1),'index.html');
}

function pageMetadata(route){
  const $=cheerio.load(fs.readFileSync(pageFile(route),'utf8'));
  return {
    title:clean($('title').first().text()),
    description:clean($('meta[name="description"]').first().attr('content'))
  };
}

function decodeLiteral(value){
  return value.replace(/\\"/g,'"').replace(/\\'/g,"'").replace(/\\\\/g,'\\');
}

// The page components pass these literal props to the metadata component, so a
// client-side route change applies exactly these values without a full reload.
function literalMetadata(){
  const found=new Map();
  const patterns=[
    /(?:["']?title["']?\s*:\s*)"((?:\\.|[^"\\])*)"\s*,\s*(?:["']?description["']?\s*:\s*)"((?:\\.|[^"\\])*)"\s*,\s*(?:["']?path["']?\s*:\s*)"([^"]+)"/g,
    /(?:["']?title["']?\s*:\s*)'((?:\\.|[^'\\])*)'\s*,\s*(?:["']?description["']?\s*:\s*)'((?:\\.|[^'\\])*)'\s*,\s*(?:["']?path["']?\s*:\s*)'([^']+)'/g
  ];
  for(const pattern of patterns){
    let match;
    while((match=pattern.exec(APP))){
      const route=match[3].replace(/\/+$/,'')||'/';
      found.set(route,{title:decodeLiteral(match[1]),description:decodeLiteral(match[2])});
    }
  }
  return found;
}

const map=readObject(APP,'AEOGEO_SAFE_SEO=');
const literals=literalMetadata();
const hub=readObject(APP,'aeogeoResourceHub=');

function spaMetadata(route){
  if(route==='/resources')return {title:hub.meta.title,description:hub.meta.description};
  return literals.get(route)||null;
}

test('every editMetadata false route resolves to its prerendered title and description on client navigation',()=>{
  const routes=Object.entries(map).filter(([,seo])=>!seo.editMetadata).map(([route])=>route);
  assert.ok(routes.length>0,'the SEO map has client-editable routes');

  for(const route of routes){
    // /geo-audit is a full-page static route: client navigation is intercepted
    // and reloads the document, so it has no SPA metadata component to drift.
    if(route==='/geo-audit'){
      assert.equal(literals.get(route),undefined,'/geo-audit is not rendered by the SPA');
      continue;
    }

    const page=pageMetadata(route);
    const spa=spaMetadata(route);
    assert.ok(spa,'missing SPA metadata for '+route);
    assert.equal(map[route].title,page.title,route+' map title matches the page');
    assert.equal(map[route].description,page.description,route+' map description matches the page');
    assert.equal(spa.title,page.title,route+' SPA title matches the page');
    assert.equal(spa.description,page.description,route+' SPA description matches the page');
  }
});

test('the home page overrides do not drift from its standard description',()=>{
  const home=literals.get('/');
  assert.ok(home);
  const og=APP.match(/"path":\s*"\/",\s*"ogDescription":\s*"((?:\\.|[^"\\])*)"/);
  const twitter=APP.match(/"path":\s*"\/",\s*"ogDescription":\s*"(?:\\.|[^"\\])*",\s*"twitterDescription":\s*"((?:\\.|[^"\\])*)"/);
  assert.ok(og&&twitter,'the home page keeps explicit social descriptions');
  assert.equal(decodeLiteral(og[1]),home.description);
  assert.equal(decodeLiteral(twitter[1]),home.description);
});
