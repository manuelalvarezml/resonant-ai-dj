import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {hashPassword,identityKey} from '../accounts.mjs';
import {createHandler,sha} from '../core.mjs';
import {libraryDirectory} from '../libraries.mjs';

const key=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey;
const owner=randomUUID(),listener=randomUUID(),stamp=2000000000;
const origin='https://resonant.test';
const catalog=id=>({id,releaseId:sha(id),tracks:['one','two'].map(n=>({id:id+n,sha256:sha(id+n)}))});
const shared=catalog('default'),own=catalog('personal');
const config={origin,keyPairId:'KTEST',dualLibrary:true,personalUserId:owner,libraries:[shared,own],
 releaseId:own.releaseId,tracks:own.tracks,mixBuild:'build',mixEnabled:true};
const body=r=>JSON.parse(r.body);

function fixture(){
 const rows=new Map(),tokens=new Map(),events=[],signed=[];
 const keyFor=(pk,sk='META')=>pk+'|'+sk;
 const put=(pk,data,sk='META')=>rows.set(keyFor(pk,sk),{pk,sk,...data});
 const get=(pk,sk)=>rows.get(keyFor(pk,sk));
 const db={
  conditional:()=>false,get,profileGet:get,put:item=>put(item.pk,item),delete:pk=>rows.delete(keyFor(pk)),
  profilePage:(pk,prefix)=>({items:[...rows.values()].filter(row=>row.pk===pk&&row.sk.startsWith(prefix)).map(r=>r.data)}),
  update({pk},_,condition,names,values){
   if(values[':queued'])get(pk).status='queued';
  },
  transact(operations){
   for(const op of operations)if(op.Put){
    const item=op.Put.Item;
    put(item.pk,item,item.sk);
   }
  }
 };
 put('CONFIG#ACTIVE',{enabled:true,releaseId:own.releaseId});
 put('CONFIG#MIX',{enabled:true});
 for(const id of [owner,listener]){
  const token=sha(id).slice(0,43);
  tokens.set(id,token);
  put('SESSION#'+sha(token),{userId:id,expires:stamp+100,csrf:'csrf'});
  put('USER#'+id,{id,role:id===owner?'owner':'listener',username:id});
 }
 const dispatch=event=>events.push(event);
 const handler=createHandler({config,db,dispatch,dispatchMix:dispatch,now:()=>stamp,
  secrets:()=>({signingKey:key,originSecret:'origin'}),
  objects:{immutableRequest:()=>{},resultUrl:k=>{signed.push(k);return 'signed';},
   mixManifest:k=>{signed.push(k);return '#EXTM3U\nsegment-00000.m4s\n';}}});
 const call=(id,libraryId,url,data)=>{
  const path=new URL(url,origin);
  return handler({rawPath:path.pathname,queryStringParameters:Object.fromEntries(path.searchParams),
   requestContext:{http:{method:data?'POST':'GET',sourceIp:'192.0.2.1'}},
   headers:{origin,'content-type':'application/json','x-resonant-origin':'origin',
    'x-resonant-csrf':'csrf','x-resonant-user':id,...(libraryId?{'x-resonant-library':libraryId}:{})},
   cookies:['__Host-resonant_session='+tokens.get(id)],body:data?JSON.stringify(data):undefined});
 };
 return {call,get,put,signed,events};
}

function policies(response){
 const policies=response.cookies.filter(c=>c.startsWith('CloudFront-Policy=')&&!c.endsWith('Max-Age=0'));
 return policies.map(c=>{
  assert.match(c,/Secure; HttpOnly; SameSite=Lax/);
  const path=c.match(/Path=([^;]+)/)[1];
  const policy=c.split(';')[0].split('=')[1].replaceAll('-','+').replaceAll('_','=').replaceAll('~','/');
  const statement=JSON.parse(Buffer.from(policy,'base64')).Statement[0];
  assert.equal(statement.Resource,origin+path+'*');
  assert.equal(statement.Condition.DateLessThan['AWS:EpochTime'],stamp+86400);
  return path;
 });
}
test('invalid, overlapping or incomplete promotions cannot activate or fall back to broad access',()=>{
 for(const update of [{dualLibrary:false},{personalUserId:'name'},{releaseId:sha('other')},
  {libraries:[shared]},{libraries:[own,own]},{libraries:[{...shared,tracks:own.tracks},own]},
  {libraries:[shared,{...own,tracks:shared.tracks}]}]){
  assert.throws(()=>libraryDirectory({...config,...update}),/Invalid library release/);
 }
});
test('listeners sign in to Default, never receive a personal path or an origin-wide grant',async()=>{
 const {call,put,get}=fixture();
 put(identityKey('username','test'),{userId:listener});
 get('USER#'+listener).passwordHash=await hashPassword('listener-password');
 const login=await call(listener,null,'/api/session/login',{identifier:'test',password:'listener-password',role:'owner'});
 assert.equal(login.statusCode,200);
 const basePath='/library/catalogs/'+shared.releaseId+'/';
 assert.deepEqual(body(login).libraries,[{id:'default',releaseId:shared.releaseId,trackCount:2,basePath,
  manifestPath:basePath+'current.json',mediaPath:basePath+'media/'}]);
 assert.equal(body(login).libraryId,'default');
 assert.deepEqual(policies(login),[basePath]);
 assert.ok(!login.body.includes(owner)&&!login.body.includes(own.releaseId));
 for(const path of ['/','/library/','/media/']){
  assert.equal(login.cookies.filter(c=>c.startsWith('CloudFront-')&&c.includes('Path='+path+';')&&c.endsWith('Max-Age=0')).length,3);
 }
 const refresh=await call(listener,'default','/api/session/refresh',{});
 assert.deepEqual(policies(refresh),[basePath]);
 const logout=await call(listener,null,'/api/session/logout',{});
 assert.equal(logout.cookies.length,13);
 assert.ok(logout.cookies.every(c=>c.endsWith('Max-Age=0')));
});
test('only the bound owner can activate Personal, checked again on each request',async()=>{
 const {call,get}=fixture();
 const session=body(await call(owner,null,'/api/session'));
 assert.deepEqual(session.libraries.map(c=>c.id),['default','personal']);
 assert.equal(session.libraries[1].manifestPath,'/library/current.json');
 assert.equal(session.libraries[1].mediaPath,'/media/');
 assert.deepEqual(policies(await call(owner,'personal','/api/session/refresh',{})),['/library/','/media/']);
 get('USER#'+listener).role='owner';
 assert.equal((await call(listener,'personal','/api/profile')).statusCode,403);
 assert.equal((await call(listener,null,'/api/admin/analytics')).statusCode,403);
 get('USER#'+owner).role='listener';
 for(const [path,data] of [['/api/profile'],['/api/playlist',{}],['/api/mixes'],['/api/session/refresh',{}]]){
  assert.equal((await call(owner,'personal',path,data)).statusCode,403);
 }
 assert.equal((await call(owner,undefined,'/api/profile')).statusCode,400);
 assert.equal((await call(owner,'default','/api/profile')).statusCode,200);
});
test('legacy owner rows remain in place, listener history is quarantined, writes cannot cross libraries',async()=>{
 const {call,put}=fixture();
 for(const id of [owner,listener])put('PROFILE#'+id,{data:{secret:'old'}},'state#old');
 assert.deepEqual(body(await call(owner,'personal','/api/profile')).items,[{secret:'old'}]);
 for(const id of [owner,listener])assert.deepEqual(body(await call(id,'default','/api/profile')).items,[]);
 const save=trackId=>({operations:[{id:randomUUID(),at:stamp*1000,type:'favorite',trackId,value:true}]});
 assert.equal((await call(listener,'default','/api/profile',save('personaltwo'))).statusCode,400);
 assert.equal((await call(listener,'default','/api/profile',save('mix-house-example'))).statusCode,400);
 assert.equal((await call(owner,'default','/api/profile',save('defaultone'))).statusCode,200);
 assert.deepEqual(body(await call(listener,'default','/api/profile')).items,[]);
 assert.deepEqual(body(await call(owner,'personal','/api/profile')).items,[{secret:'old'}]);
 assert.equal(body(await call(owner,'default','/api/profile')).items[0].trackId,'defaultone');
});
test('playlist jobs are bound to account and exact library, including a repeated request key',async()=>{
 const {call,get,put,events,signed}=fixture(),idempotencyKey=randomUUID();
 const request=c=>({idempotencyKey,releaseId:c.releaseId,prompt:'one',tracks:c.tracks});
 assert.equal((await call(listener,'default','/api/playlist',request(own))).statusCode,409);
 assert.equal((await call(listener,'default','/api/playlist',{...request(shared),tracks:own.tracks})).statusCode,400);
 for(const c of [shared,own]){
  const reply=await call(owner,c.id,'/api/playlist',request(c));
  assert.equal(reply.statusCode,202);
  const id=body(reply).id,job=get('JOB#'+id),url='/api/jobs/'+id;
  assert.equal(job.owner,owner);
  assert.equal(job.libraryId,c.id);
  assert.equal(job.releaseId,c.releaseId);
  Object.assign(job,{status:'succeeded',resultKey:'results/'+id+'.json'});
  assert.equal((await call(owner,c===own?'default':'personal',url)).statusCode,404);
  assert.equal((await call(listener,'default',url)).statusCode,404);
  assert.equal((await call(owner,c.id,url)).statusCode,200);
  job.resultKey='results/'+randomUUID()+'.json';
  assert.equal((await call(owner,c.id,url)).statusCode,404);
 }
 assert.equal(events.length,2);
 assert.notEqual(events[0].jobId,events[1].jobId);
 const old=randomUUID();
 put('JOB#'+old,{owner:listener,status:'succeeded',ttl:stamp+30,releaseId:own.releaseId,resultKey:'results/'+old+'.json'});
 assert.equal((await call(listener,'default','/api/jobs/'+old)).statusCode,404);
 assert.equal(signed.length,2);
});

test('mix list, cache, edits, direct playback, native HLS and Mix Lab use the same grants',async()=>{
 const {call,get,put,events,signed}=fixture(),idempotencyKey=randomUUID();
 const request=c=>({idempotencyKey,releaseId:c.releaseId,title:'set',trackIds:c.tracks.map(t=>t.id)});
 for(const c of [shared,own]){
  const other=c===own?'default':'personal';
  const reply=await call(owner,c.id,'/api/mixes',request(c));
  assert.equal(reply.statusCode,202);
  const {id}=body(reply),job=get('MIX#'+id),attempt=randomUUID(),path='/api/mixes/'+id;
  assert.equal(job.libraryId,c.id);
  Object.assign(job,{status:'complete',prefix:'mixes/'+owner+'/'+id+'/'+attempt+'/',attempt});
  for(const route of ['','/playback','?view=prompt','?view=timeline','/manifest']){
   assert.equal((await call(owner,other,path+route)).statusCode,404);
   assert.equal((await call(listener,'default',path+route)).statusCode,404);
  }
  const edit={parentId:id,transition:1,prompt:'fade',releaseId:other===own.id?own.releaseId:shared.releaseId,idempotencyKey:randomUUID()};
  assert.equal((await call(owner,other,'/api/mixes',edit)).statusCode,404);
  assert.equal((await call(owner,other,path+'/cancel',{})).statusCode,404);
  const playback=body(await call(owner,c.id,path+'/playback'));
  assert.equal(playback.manifestUrl,path+'/manifest?libraryId='+c.id);
  assert.match(playback.downloadUrl,/mix\.m4a\?Policy=/);
  assert.equal((await call(owner,null,playback.manifestUrl)).statusCode,200);
  assert.equal((await call(owner,other,playback.manifestUrl)).statusCode,400);
  assert.equal((await call(listener,null,playback.manifestUrl)).statusCode,c===own?403:404);
  assert.deepEqual(body(await call(owner,c.id,'/api/mixes')).mixes.map(m=>m.id),[id]);
  put('MIXCACHE#'+owner+'#'+job.requestHash,{jobId:id,ttl:stamp+100});
  const retry={...request(c),idempotencyKey:randomUUID()};
  assert.equal(body(await call(owner,c.id,'/api/mixes',retry)).id,id);
  job.lab=true;job.previews=[{},{},{}];
  assert.equal(body(await call(owner,c.id,path+'/playback')).previewUrls.length,3);
  assert.equal((await call(owner,other,path+'/playback')).statusCode,404);
  job.prefix='mixes/'+listener+'/'+id+'/'+attempt+'/';
  assert.equal((await call(owner,c.id,'/api/mixes',retry)).statusCode,404);
  assert.equal((await call(owner,c.id,path+'/playback')).statusCode,404);
 }
 assert.equal(signed.length,2);
 assert.equal(events.length,2);
 assert.notEqual(events[0].jobId,events[1].jobId);
});

test('a listener who owns a pre-isolation mix cannot renew or retrieve it after activation',async()=>{
 const {call,put,signed}=fixture();
 for(const id of [owner,listener]){
  const mix=randomUUID(),attempt=randomUUID(),path='/api/mixes/'+mix;
  put('MIX#'+mix,{id:mix,status:'complete',owner:id,releaseId:own.releaseId,ttl:stamp+900,attempt,
   plan:{segments:own.tracks.map(t=>({track_id:t.id})),transitions:[{}]},
   trackIds:own.tracks.map(t=>t.id),prefix:'mixes/'+id+'/'+mix+'/'+attempt+'/'});
  put('MIXINDEX#'+id,{data:{id:mix}},'timestamp');
  assert.deepEqual(body(await call(id,'default','/api/mixes')).mixes,[]);
  for(const suffix of ['','/manifest','/playback','?view=timeline','?view=prompt']){
   assert.equal((await call(id,'default',path+suffix)).statusCode,404);
   const expected=id===listener?403:suffix==='?view=prompt'?404:200;
   assert.equal((await call(id,'personal',path+suffix)).statusCode,expected);
  }
 }
 assert.equal(signed.length,1);
});
