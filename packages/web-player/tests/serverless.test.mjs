import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {ServerlessTransport} from '../src/serverless.js';
const release='a'.repeat(64),hash='b'.repeat(64),origin='https://example.cloudfront.net',resultOrigin='https://resonant-state.s3.us-east-2.amazonaws.com';
const track={id:hash,fileHash:hash,sourceVersion:hash,title:'Fixture',artist:'Artist',duration:60,status:'ready',kind:'cloud',addedAt:0,evidence:[]};
const manifest={contract_version:'resonant-player/static-library/1',releaseId:release,trackCount:1,pages:['/library/releases/'+release+'/page-0.json'],resultOrigin};
const ok=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
async function transport(extra){const calls=[];const t=new ServerlessTransport({origin},async(url,options)=>{calls.push([url.href,options]);const custom=await extra?.(url,options);if(custom)return custom;if(url.pathname==='/library/current.json')return ok(manifest);if(url.pathname.includes('/page-'))return ok({releaseId:release,tracks:[track]});if(url.pathname==='/api/session')return ok({user:{id:'fixture-user'},csrf:'fixture',expiresAt:Date.now()+86400000});throw Error('Unexpected request '+url.pathname);});await t.init();return{t,calls};}
test('account identity must load before private state is opened',async()=>{await assert.rejects(transport(url=>url.pathname.startsWith('/api/')?ok({error:'unavailable'},503):null),/unavailable/);});
test('static pages cannot redirect catalog fetch to a foreign origin',async()=>{await assert.rejects(transport(url=>url.pathname==='/library/current.json'?ok({...manifest,pages:['https://evil.invalid/tracks']}):null),/Invalid published library/);});
test('published source changes cannot resolve to a different audio object',async()=>{const {t}=await transport();const [row]=await t.listTracks();await assert.rejects(t.resolvePlayback({...row,sourceVersion:'wrong'}),/not in the published library/);});
test('ambiguous submit preserves idempotency key across a manual retry',async()=>{const payloads=[];const {t}=await transport((url,opts)=>{if(url.pathname==='/api/playlist'){payloads.push(JSON.parse(opts.body));return ok({error:'uncertain'},503);}});const body={prompt:'warm',tracks:[{id:hash,sha256:hash}]};await assert.rejects(t.playlist(body),/uncertain/);await assert.rejects(t.playlist(body),/uncertain/);assert.equal(payloads.length,2);assert.equal(payloads[0].idempotencyKey,payloads[1].idempotencyKey);});
test('result download checks exact origin and checksum before exposing data',async()=>{const result={status:'matched',result:{matches:[]}},bytes=JSON.stringify(result),digest=createHash('sha256').update(bytes).digest('hex');let bad=false;const {t,calls}=await transport(url=>{if(url.pathname==='/api/playlist')return ok({id:'fixture'});if(url.pathname==='/api/jobs/fixture')return ok({status:'complete',resultUrl:resultOrigin+'/results/fixture.json',resultSha256:bad?'0'.repeat(64):digest});if(url.origin===resultOrigin)return new Response(bytes);});assert.deepEqual(await t.playlist({prompt:'warm',tracks:[]}),result);assert.equal(calls.find(([url])=>url.startsWith(resultOrigin))[1].credentials,'omit');bad=true;await assert.rejects(t.playlist({prompt:'warm',tracks:[]}),/integrity/);});
test('result URL cannot send a request to an unlisted host',async()=>{const {t,calls}=await transport(url=>{if(url.pathname==='/api/playlist')return ok({id:'fixture'});if(url.pathname==='/api/jobs/fixture')return ok({status:'complete',resultUrl:'https://evil.invalid/results',resultSha256:'c'.repeat(64)});});await assert.rejects(t.playlist({prompt:'warm',tracks:[]}),/Invalid playlist result address/);assert.equal(calls.some(([url])=>url.includes('evil.invalid')),false);});

const search={prompt:'quiet jazz',tracks:[{id:hash,sha256:hash}]};
const matched=JSON.stringify({status:'matched',result:{matches:[]}});
const complete=link=>ok({status:'complete',resultUrl:resultOrigin+'/'+link,resultSha256:createHash('sha256').update(matched).digest('hex')});
function fastTimers(ctx){
 const delays=[];
 ctx.mock.method(globalThis,'setTimeout',(fn,ms)=>{delays.push(ms);queueMicrotask(fn);});
 return delays;
}
test('a timeout, dropped connection and gateway outage recover with one admitted job',async ctx=>{
 const delays=fastTimers(ctx),progress=[];
 let reads=0;
 const {t,calls}=await transport(url=>{
  if(url.pathname==='/api/playlist')return ok({id:'one'});
  if(url.pathname==='/api/jobs/one'){
   if(++reads===1)throw new DOMException('signal timed out','TimeoutError');
   if(reads===2)throw new TypeError('Failed to fetch');
   if(reads===3)return new Response('Unavailable',{status:503});
   return complete('fresh');
  }
  if(url.origin===resultOrigin)return new Response(matched);
 });
 assert.deepEqual(await t.playlist(search,message=>progress.push(message)),JSON.parse(matched));
 assert.deepEqual(delays,[1000,2000,4000]);
 assert.equal(calls.filter(([,opts])=>opts.method==='POST').length,1);
 assert.ok(progress.every(m=>/Reconnecting/.test(m)));
 assert.equal(t.pending.size,0);
});
test('a dropped or expired download refreshes the signed link and rechecks the digest',async ctx=>{
 fastTimers(ctx);
 let reads=0;
 const {t,calls}=await transport(url=>{
  if(url.pathname==='/api/playlist')return ok({id:'one'});
  if(url.pathname==='/api/jobs/one')return complete('url-'+(++reads));
  if(url.origin===resultOrigin){
   if(url.pathname==='/url-1')return new Response('Expired',{status:403});
   if(url.pathname==='/url-2')throw new TypeError('Failed to fetch');
   return new Response(matched);
  }
 });
 assert.deepEqual(await t.playlist(search),JSON.parse(matched));
 assert.equal(reads,3);
 assert.equal(calls.filter(([,opts])=>opts.method==='POST').length,1);
});
test('bounded outage retains only the job reference for a manual resume, even across reload',async ctx=>{
 const delays=fastTimers(ctx);
 let online=false,posts=0;
 const handler=url=>{
  if(url.pathname==='/api/playlist'){posts++;return ok({id:'original'});}
  if(url.pathname==='/api/jobs/original'){
   if(!online)throw new TypeError('Failed to fetch');
   return complete('new');
  }
  if(url.origin===resultOrigin)return new Response(matched);
 };
 const storage=new Map();
 const original=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
 Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)}});
 ctx.after(()=>{if(original)Object.defineProperty(globalThis,'sessionStorage',original);else delete globalThis.sessionStorage;});
 const {t}=await transport(handler);
 await assert.rejects(t.playlist(search),/same prompt in this tab/);
 assert.equal(delays.length,5);
 assert.doesNotMatch(storage.get(t.pendingKey),/quiet jazz/);
 online=true;
 const reloaded=await transport(handler);
 assert.deepEqual(await reloaded.t.playlist(search),JSON.parse(matched));
 assert.equal(posts,1);
});
test('authorization and terminal worker errors stop polling immediately',async ctx=>{
 const delays=fastTimers(ctx);
 for(const status of [401,403,404,200]){
  const {t,calls}=await transport(url=>{
   if(url.pathname==='/api/playlist')return ok({id:'one'});
   if(url.pathname==='/api/jobs/one')return ok({status:'failed',error:'Stopped'},status);
  });
  await assert.rejects(t.playlist(search),/Stopped/);
  assert.equal(calls.filter(([u])=>u.endsWith('/api/jobs/one')).length,1);
 }
 assert.deepEqual(delays,[]);
});
test('saved network failures are distinguished from empty matches and safely escaped',async()=>{
 const {promptResultsHTML}=await import('../src/profile-views.js');
 const {jobQuip}=await import('../src/web-presentation.js');
 const row={trackIds:[],status:'failed',prompt:'jazz',error:'signal timed out'};
 assert.match(promptResultsHTML(row,[]),/connection dropped/);
 assert.doesNotMatch(promptResultsHTML({...row,error:'<private>'},[]),/<private>/);
 assert.match(jobQuip('Reconnecting to PlaylistIQ…'),/Reconnecting/);
});
test('revisiting an unconfirmed search clears the old key and waits for an explicit new click',async()=>{
 const keys=[];
 const {t}=await transport((url,opts)=>{
  if(url.pathname==='/api/playlist'){
   keys.push(JSON.parse(opts.body).idempotencyKey);
   if(keys.length===1)return ok({error:'Lost acknowledgement'},503);
   return ok({id:keys.length===2?'old':'new'});
  }
  if(url.pathname==='/api/jobs/old')return ok({status:'failed',error:'The previous attempt could not be confirmed. A new retry may incur another AI charge.'});
  if(url.pathname==='/api/jobs/new')return complete('ready');
  if(url.origin===resultOrigin)return new Response(matched);
 });
 await assert.rejects(t.playlist(search),/Lost acknowledgement/);
 await assert.rejects(t.playlist(search),/earlier search.*Find tracks again.*AI charge/);
 assert.equal(t.pending.size,0);
 assert.equal(keys.length,2);
 assert.equal(keys[0],keys[1]);
 assert.deepEqual(await t.playlist(search),JSON.parse(matched));
 assert.notEqual(keys[1],keys[2]);
});
test('status reads stay responsive during matching and back off on a long queue',async ctx=>{
 const delays=fastTimers(ctx);
 let reads=0;
 const {t}=await transport(url=>{
  if(url.pathname==='/api/playlist')return ok({id:'once'});
  if(url.pathname==='/api/jobs/once')return ++reads===19?complete('ready'):ok({status:'running'});
  if(url.origin===resultOrigin)return new Response(matched);
 });
 await t.playlist(search);
 assert.equal(delays.length,18);
 assert.ok(delays.slice(0,16).every(ms=>ms>=1500&&ms<1750));
 assert.ok(delays.slice(16).every(ms=>ms>=5000&&ms<5250));
});

function backgroundPage(ctx){
 const old=Object.getOwnPropertyDescriptor(globalThis,'document');
 const page=Object.assign(new EventTarget(),{hidden:true,defaultView:new EventTarget()});
 Object.defineProperty(globalThis,'document',{configurable:true,value:page});
 ctx.after(()=>{if(old)Object.defineProperty(globalThis,'document',old);else delete globalThis.document;});
 return page;
}
test('a hidden tab can finish the existing job without waiting to be visible',async ctx=>{
 const page=backgroundPage(ctx),delays=fastTimers(ctx);
 let reads=0;
 const {t,calls}=await transport(url=>{
  if(url.pathname==='/api/playlist')return ok({id:'one'});
  if(url.pathname==='/api/jobs/one')return ++reads===1?ok({status:'running'}):complete('saved');
  if(url.origin===resultOrigin)return new Response(matched);
 });
 assert.deepEqual(await t.playlist(search),JSON.parse(matched));
 assert.equal(page.hidden,true);
 assert.deepEqual(delays,[10000]);
 assert.equal(calls.filter(([,opts])=>opts.method==='POST').length,1);
 assert.equal(t.pending.size,0);
});
test('returning after a long suspension reads the finished job even after a transient error',async ctx=>{
 const page=backgroundPage(ctx);
 let now=Date.now(),reads=0;
 ctx.mock.method(Date,'now',()=>now);
 const delays=[];
 ctx.mock.method(globalThis,'setTimeout',(fn,ms)=>{
  delays.push(ms);
  if(ms===10000)queueMicrotask(()=>{
   now+=1102500;
   page.hidden=false;
   page.dispatchEvent(new Event('visibilitychange'));
   page.defaultView.dispatchEvent(new Event('pageshow'));
  });
  else queueMicrotask(fn);
 });
 const {t,calls}=await transport(url=>{
  if(url.pathname==='/api/playlist')return ok({id:'sleep'});
  if(url.pathname==='/api/jobs/sleep'){
   if(++reads===1)return ok({status:'running'});
   if(reads===2)return ok({error:'offline'},503);
   return complete('fresh');
  }
  if(url.origin===resultOrigin)return new Response(matched);
 });
 assert.deepEqual(await t.playlist(search),JSON.parse(matched));
 assert.deepEqual(delays,[10000,1000]);
 assert.equal(reads,3);
 assert.equal(calls.filter(([,opts])=>opts.method==='POST').length,1);
 assert.equal(t.pending.size,0);
});
test('a late running response gets one fresh check and preserves the job for manual resume',async ctx=>{
 const delays=fastTimers(ctx);
 let now=Date.now(),reads=0;
 ctx.mock.method(Date,'now',()=>now);
 const {t,calls}=await transport(url=>{
  if(url.pathname==='/api/playlist')return ok({id:'original'});
  if(url.pathname==='/api/jobs/original'){
   if(++reads===1)now+=1102500;
   return reads<3?ok({status:'running'}):complete('saved');
  }
  if(url.origin===resultOrigin)return new Response(matched);
 });
 await assert.rejects(t.playlist(search),/check this search again/);
 assert.equal(reads,2);
 assert.equal(t.pending.size,1);
 assert.deepEqual(delays,[]);
 assert.deepEqual(await t.playlist(search),JSON.parse(matched));
 assert.equal(calls.filter(([,opts])=>opts.method==='POST').length,1);
});

const deniedCatalog=()=>new Response('<Error>AccessDenied</Error>',{status:403,headers:{'content-type':'text/xml'}});
test('owner session renews a stale media signature and retries only the blocked catalog read',async()=>{
 const paths=[];
 let renewed=false;
 const {t}=await transport((url,options)=>{
  paths.push(url.pathname);
  if(url.pathname==='/api/session')return ok({user:{id:'owner'},csrf:'old',libraryAccess:true});
  if(url.pathname==='/api/session/refresh'){
   assert.equal(options.method,'POST');
   assert.equal(options.headers['X-Resonant-User'],'owner');
   assert.equal(options.headers['X-Resonant-CSRF'],'old');
   renewed=true;
   return ok({csrf:'new',expiresAt:Date.now()+86400000});
  }
  if(url.pathname==='/library/current.json'&&!renewed)return deniedCatalog();
 });
 assert.deepEqual(paths,['/api/session','/library/current.json','/api/session/refresh','/library/current.json']);
 assert.equal(t.csrf,'new');
 assert.equal((await t.listTracks()).length,1);
});

test('denied listeners never read or renew the owner catalog',async()=>{
 const paths=[];
 await assert.rejects(transport(url=>{
  paths.push(url.pathname);
  return ok({user:{id:'listener'},csrf:'unused',libraryAccess:false});
 }),{status:403,message:/owner account/});
 assert.deepEqual(paths,['/api/session']);
});

test('persistent catalog denial stops after a single refresh and gives a sign-in message',async()=>{
 let refreshes=0, reads=0;
 await assert.rejects(transport(url=>{
  if(url.pathname==='/api/session/refresh'){refreshes++;return ok({csrf:'next'});}
  if(url.pathname==='/library/current.json'){reads++;return deniedCatalog();}
 }),{status:403,message:/Sign in again/});
 assert.equal(refreshes,1);
 assert.equal(reads,2);
});

test('a healthy startup skips refresh and a later page can recover without replaying any edit',async()=>{
 let refreshed=false;
 const {t,calls}=await transport(url=>{
  if(url.pathname==='/api/session/refresh'){refreshed=true;return ok({csrf:'renewed'});}
  if(!refreshed&&url.pathname.includes('/page-'))return deniedCatalog();
  if(url.pathname==='/api/mixes')return ok({error:'Private'},403);
 });
 assert.equal(refreshed,false);
 assert.equal((await t.listTracks()).length,1);
 await assert.rejects(t.fetchJSON('/api/mixes',{method:'POST',body:'{}'}),{status:403});
 assert.deepEqual(calls.filter(([,o])=>o.method==='POST').map(([url])=>new URL(url).pathname),['/api/session/refresh','/api/mixes']);
});
