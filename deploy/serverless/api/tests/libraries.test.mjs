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

function fixture(uploadStore){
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
 const handler=createHandler({config,db,uploadStore,dispatch,dispatchMix:dispatch,now:()=>stamp,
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

test('a listener with uploads never receives owner grants, identifiers or historical jobs',async()=>{
 const uploadId=randomUUID(),hashes=['p','q','r'].map(sha),signed=[];
 const {call,put,get,events}=fixture({origin:'https://example.test',resultOrigin:'https://state.test',
  features:async row=>({sha256:row.id,policy:'maest-top6-v1',status:'complete'}),
  play:async row=>{signed.push(row.id);return 'signed';}});
 const tracks=hashes.map(id=>({id,playableSha256:id,sha256:id,sourceKey:'accepted/'+listener+'/'+uploadId+'/'+id+'.mp3',
  versionId:'v1',uploadId,status:'analyzing',metadata:{title:'My track',artist:'A',album:''},seconds:180,
  uploadedAt:'2026-12-30T18:00:00Z'}));
 put('LIBRARY#'+listener,{owner:listener,revision:1,tracks});
 const grant=body(await call(listener,null,'/api/session')).libraries[1];
 assert.equal(grant.readyCount,0);assert.equal(grant.trackCount,3);
 assert.equal(grant.manifestPath,'/api/personal');
 assert.ok(!JSON.stringify(grant).includes(own.releaseId));
 assert.deepEqual(policies(await call(listener,'personal','/api/session/refresh',{})),['/library/catalogs/'+shared.releaseId+'/']);
 const page=body(await call(listener,'personal','/api/personal/page-0.json'));
 assert.equal(page.tracks.length,3);assert.equal(page.tracks[0].status,'analyzing');
 assert.equal((await call(listener,'personal','/api/personal/media/'+hashes[0])).statusCode,200);
 assert.equal((await call(owner,'personal','/api/personal/media/'+hashes[0])).statusCode,403);
 assert.equal((await call(listener,'default','/api/personal/media/'+hashes[0])).statusCode,403);
 assert.equal((await call(listener,'personal','/api/personal/media/'+own.tracks[0].sha256)).statusCode,403);
 assert.deepEqual(signed,[hashes[0]]);
 const submit=(releaseId,ids)=>call(listener,'personal','/api/playlist',{releaseId,idempotencyKey:randomUUID(),
  prompt:'warm house',tracks:ids.map(id=>({id,sha256:id}))});
 assert.equal((await submit(grant.releaseId,hashes)).statusCode,400);
 const record=get('LIBRARY#'+listener);
 const ready=sha('complete');
 record.revision++;record.engineReleaseId=ready;
 for(const row of record.tracks.slice(0,2))Object.assign(row,{status:'ready',featuresKey:'catalogs/'+ready+'/display/'+row.id+'.json',featuresSha256:sha('feature')});
 assert.equal((await submit(grant.releaseId,[hashes[0]])).statusCode,409);
 assert.equal((await submit(ready,hashes)).statusCode,400);
 assert.equal((await submit(ready,[hashes[0]])).statusCode,202);
 const mix=ids=>call(listener,'personal','/api/mixes',{releaseId:ready,idempotencyKey:randomUUID(),trackIds:ids,title:'Set'});
 assert.equal((await mix(hashes)).statusCode,400);
 assert.equal((await mix(hashes.slice(0,2))).statusCode,202);
 assert.equal(events.length,2);
 assert.equal(body(await call(listener,null,'/api/session')).libraries[1].readyCount,2);
 const legacy=randomUUID();
 put('JOB#'+legacy,{owner:listener,id:legacy,status:'succeeded',releaseId:own.releaseId,ttl:stamp+300});
 assert.equal((await call(listener,'personal','/api/jobs/'+legacy)).statusCode,404);
});

test('duplicate-only owner imports keep their original identities and can project a new folder',async()=>{
 const {call,put}=fixture({readManifest:async()=>({owner,uploadId:'first',organization:{
  folders:[{id:'existing',name:'Archived',parentId:null}],tagsByTrack:{}}})});
 put('LIBRARY#'+owner,{owner,tracks:[],revision:1,folderUploadId:'first',folderRef:{key:'fixture'}});
 const descriptor=body(await call(owner,null,'/api/session')).libraries[1];
 assert.equal(descriptor.releaseId,own.releaseId);
 assert.equal(descriptor.readyCount,own.tracks.length);
 const data=body(await call(owner,'personal','/api/personal'));
 assert.equal(data.folders[0].name,'Archived');
 assert.equal((await call(listener,'personal','/api/personal')).statusCode,403);
});
test('catalog-only releases do not install upload writes or profile guards',async()=>{
 const {call}=fixture();
 assert.equal(body(await call(listener,'default','/api/uploads')).enabled,false);
 assert.equal((await call(owner,'personal','/api/uploads',{action:'begin',id:randomUUID()})).statusCode,409);
});
test('the personal UUID alone cannot expose legacy library or upload state after a role change',async()=>{
 const {call,get,put}=fixture({});
 get('USER#'+owner).role='listener';
 put('LIBRARY#'+owner,{owner,tracks:[{id:'private'}]});
 assert.deepEqual(body(await call(owner,null,'/api/session')).libraries.map(c=>c.id),['default']);
 assert.equal((await call(owner,'default','/api/uploads')).statusCode,403);
 assert.equal((await call(owner,'personal','/api/profile')).statusCode,403);
});
test('only an authorized account can fetch its verified embedded JPEG',async()=>{
 const uploadId=randomUUID(),id=sha('artwork-track'),requests=[];
 const {call,put}=fixture({artwork:async ref=>{requests.push(ref);return 'fixture';}});
 const track={uploadId,id,playableSha256:id,sha256:id,status:'analyzing',versionId:'v1',
  metadata:{title:'Song'},sourceKey:'accepted/'+listener+'/'+uploadId+'/'+id+'.mp3',
  artwork:{key:'accepted/'+listener+'/'+uploadId+'/artwork/'+id+'.jpg',versionId:'v2',sha256:sha('image'),bytes:30}};
 put('LIBRARY#'+listener,{owner:listener,revision:1,tracks:[track]});
 const route='/api/personal/cover-'+id+'.json';
 assert.equal((await call(owner,'personal',route)).statusCode,403);
 assert.equal((await call(listener,'default',route)).statusCode,403);
 assert.equal(body(await call(listener,'personal',route)).jpeg,'fixture');
 assert.equal(requests.length,1);
 track.artwork.key='another-account';
 assert.equal((await call(listener,'personal',route)).statusCode,403);
 assert.equal(requests.length,1);
});
test('99 new tracks are immediately playable and only the first seven published tracks enter engine scopes',async()=>{
 const uploadId=randomUUID(),signed=[];
 const {call,put,get,events}=fixture({origin:'https://uploads.test',play:async row=>{signed.push(row.id);return 'signed';},
  features:async row=>({sha256:row.id,policy:'maest-top6-v1',status:'complete'})});
 const tracks=Array.from({length:99},(_,i)=>{
  const id=sha('upload'+i);
  return {id,playableSha256:id,sha256:id,uploadId,sourceKey:'accepted/'+listener+'/'+uploadId+'/'+id+'.mp3',
   versionId:'v1',metadata:{title:'Song '+i},status:'analyzing',seconds:180,uploadedAt:'2026-12-30T00:00:00Z'};
 });
 put('LIBRARY#'+listener,{owner:listener,revision:1,tracks});
 const manifest=body(await call(listener,'personal','/api/personal'));
 assert.equal(manifest.pages.length,4);
 for(const url of manifest.pages){
  const page=body(await call(listener,'personal',url));
  for(const row of page.tracks){
   assert.equal(row.status,'analyzing');
   assert.equal((await call(listener,'personal','/api/personal/media/'+row.id)).statusCode,200);
  }
 }
 assert.deepEqual(signed,tracks.map(row=>row.id));
 assert.equal(events.length,0);
 const record=get('LIBRARY#'+listener),releaseId=sha('seven');
 record.revision++;record.engineReleaseId=releaseId;
 for(const row of record.tracks.slice(0,7)){
  Object.assign(row,{status:'ready',featuresKey:'catalogs/'+releaseId+'/display/'+row.id+'.json',featuresSha256:sha('projection')});
 }
 assert.equal(body(await call(listener,null,'/api/session')).libraries[1].readyCount,7);
 for(const n of [8,7]){
  const scope=tracks.slice(0,n),expected=n===7?202:400;
  assert.equal((await call(listener,'personal','/api/playlist',{releaseId,prompt:'warm house',idempotencyKey:randomUUID(),
   tracks:scope.map(({id,sha256})=>({id,sha256}))})).statusCode,expected);
  assert.equal((await call(listener,'personal','/api/mixes',{releaseId,idempotencyKey:randomUUID(),title:'Seven',
   trackIds:scope.map(row=>row.id)})).statusCode,expected);
 }
 assert.equal(events.length,2);
});

test('source levels use only the active library, current member hash and authenticated account',async()=>{
 const {call,put,events,signed}=fixture();
 const url='/api/mixes?view=levels&trackId=';
 const frames=Buffer.from([0,0,100,140]).toString('base64');
 const key='LEVELS#1#'+owner+'#default#'+shared.tracks[0].sha256;
 put(key,{frames,private:'do not project'});
 assert.deepEqual(body(await call(owner,'default',url+'defaultone')),{version:1,frames});
 assert.deepEqual(body(await call(listener,'default',url+'defaultone&owner='+owner)),{version:1,frames:null});
 assert.equal((await call(listener,'personal',url+'personalone')).statusCode,403);
 assert.equal((await call(owner,'personal',url+'defaultone')).statusCode,404);
 assert.equal((await call(owner,'default',url+shared.tracks[0].sha256)).statusCode,404);
 assert.equal((await call(owner,null,url+'defaultone')).statusCode,400);
 put('LEVELS#1#'+owner+'#personal#'+own.tracks[0].sha256,{frames});
 assert.deepEqual(body(await call(owner,'personal',url+'personalone')),{version:1,frames});
 for(const invalid of [null,'!','AAAA','AAAA'.repeat(24001)]){
  put(key,{frames:invalid});
  assert.deepEqual(body(await call(owner,'default',url+'defaultone')),{version:1,frames:null});
 }
 assert.deepEqual([events,signed],[[],[]]);
});
