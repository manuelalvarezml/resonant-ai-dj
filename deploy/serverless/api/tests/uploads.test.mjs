import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {S3Client} from '@aws-sdk/client-s3';
import {uploadStore} from '../upload-store.mjs';
import {uploads} from '../uploads.mjs';
const owner=randomUUID(),other=randomUUID();
const file={name:'Song.mp3',sha256:'a'.repeat(64),path:'Set/Day 1',seconds:210,bytes:91};
const checksum=Buffer.alloc(32).toString('base64');
const part={sha256:file.sha256,part:1,checksum};
function setup(accept){
 const rows=new Map(),calls=[];
 const ctrl={enabled:true,dispatch:true,audience:'trial',trialOnly:true,trialCreditsMicros:30000000,verifiedAt:2000000000,remainingMicros:30000000,heldMicros:0,expiry:3000000000};
 rows.set('UPLOAD#CONTROL',ctrl);
 const race=()=>{throw Error('race');};
 const key=i=>i.sk==='META'?i.pk:i.pk+'|'+i.sk;
 const db={
  conditional:e=>e.message==='race',get:pk=>structuredClone(rows.get(pk)),
  transact(ops){
   for(const {Put:p,Update:u} of ops){
    if(p){
     const prev=rows.get(key(p.Item));
     if(p.ConditionExpression==='attribute_not_exists(pk)'&&prev)race();
     if(p.ConditionExpression==='revision = :r'&&prev?.revision!==p.ExpressionAttributeValues[':r'])race();
    }else if(u){
     const v=u.ExpressionAttributeValues;
     if(':held' in v&&v[':held']!==ctrl.heldMicros)race();
    }
   }
   for(const {Put:p,Update:u} of ops){
    if(p)rows.set(key(p.Item),structuredClone(p.Item));
    if(u)ctrl.heldMicros+=u.ExpressionAttributeValues[':delta']??u.ExpressionAttributeValues[':minus'];
   }
  }
 };
 const store={start:async()=>'transfer',parts:async()=>[{PartNumber:1}],grant:async key=>({url:key}),
  finish:async()=>'v1',prepare:async job=>calls.push(job),abort:async()=>calls.push('abort')};
 const serve=uploads({db,store,accept,now:()=>2000000000});
 const id=randomUUID();
 const post=(action,data={})=>serve(owner,'POST',{action,id,...data});
 const begin=async(files=[file])=>{await post('begin');await post('append',{files});return post('seal');};
 return {ctrl,calls,rows,db,store,serve,id,post,begin};
}

test('multipart grants bind byte length, checksum, upload and part',async()=>{
 const s3=new S3Client({region:'us-east-2',credentials:{accessKeyId:'fixture',secretAccessKey:'fixture'}});
 const service=uploadStore(s3,null,{RESONANT_UPLOAD_BUCKET:'resonant-uploads-fixture',RESONANT_PREPARE_ALIAS:'prepare'});
 const {url,headers}=await service.grant('staging/test','id',2,25,checksum);
 const u=new URL(url);
 assert.equal(u.searchParams.get('partNumber'),'2');
 assert.equal(u.searchParams.get('X-Amz-Expires'),'300');
 assert.ok(u.searchParams.get('X-Amz-SignedHeaders').includes('content-length'));
 assert.equal(headers['x-amz-checksum-sha256'],checksum);
});
test('authorization, bounded grants, idempotent pages, durable confirmed parts and cancellation',async()=>{
 const {post,id,serve,ctrl,calls,rows}=setup();
 await post('begin');
 for(let i=0;i<2;i++)await post('append',{files:[file]});
 assert.equal((await post('seal')).draft.files.length,1);
 assert.ok(ctrl.heldMicros>0);
 await assert.rejects(serve(other,'POST',{action:'part',id,...part}),{status:404});
 await assert.rejects(post('part',{...part,part:2}),{status:400});
 assert.equal((await post('part',part)).url,'staging/'+owner+'/'+id+'/'+file.sha256+'/source');
 assert.deepEqual((await serve(owner,'GET',{},part)).draft.files[0].parts,[1]);
 assert.equal((await post('cancel')).draft.state,'cancelled');
 assert.equal((await post('complete',part)).draft.state,'cancelled');
 assert.equal(ctrl.heldMicros,0);
 assert.deepEqual(calls,['abort']);
 assert.equal([...rows.keys()].filter(k=>k.startsWith('ANALYSIS#')).length,0);
});
test('quota cannot be exceeded or bypassed by simultaneous drafts',async()=>{
 const {post,rows,serve,id}=setup();
 rows.set('LIBRARY#'+owner,{used:{tracks:99,seconds:15,bytes:5},tracks:[]});
 const actions=await Promise.allSettled([post('begin'),serve(owner,'POST',{action:'begin',id:randomUUID()})]);
 assert.equal(actions.filter(r=>r.status==='fulfilled').length,1);
 if((await serve(owner,'GET')).draft.id===id){
  await post('append',{files:[file]});
  await assert.rejects(post('append',{files:[{...file,sha256:'b'.repeat(64)}]}),{status:409});
 }
});
test('unfunded, expired, malformed and unsupported files do not receive grants',async()=>{
 const {post,ctrl}=setup();
 ctrl.enabled=false;await assert.rejects(post('begin'),{status:409});ctrl.enabled=true;
 await post('begin');
 for(const changes of [{path:'a/../b'},{bytes:2**31},{seconds:-1},{name:'bad.zip'},{sha256:'xyz'}])
  await assert.rejects(post('append',{files:[{...file,...changes}]}),{status:400});
 await post('append',{files:[file]});
 ctrl.remainingMicros=1;await assert.rejects(post('seal'),{status:409});
 ctrl.expiry=1;await assert.rejects(post('seal'),{status:409});
 await post('cancel');
});
test('same-account matches are free, repeated paths retain both memberships',async()=>{
 const {rows,begin,ctrl}=setup();
 rows.set('LIBRARY#'+owner,{tracks:[{...file,id:'prior'}]});
 const {draft}=await begin([file,{...file,path:'Another'}]);
 assert.deepEqual(draft.files.map(f=>f.status),['duplicate','duplicate']);
 assert.equal(ctrl.heldMicros,0);
});
export {setup,owner,file,part};

import {collectionAcceptance} from '../accept.mjs';
function accepting(){
 const h=setup(collectionAcceptance({manifest:async(key,raw,sha256)=>({key,sha256,versionId:'m'})}));
 h.prepared=async()=>{
  await h.post('part',part);await h.post('complete',part);
  const prep=h.rows.get('PREP#'+owner+'#'+h.id+'#'+file.sha256);
  const key='accepted/'+owner+'/'+h.id+'/'+file.sha256+'.mp3';
  Object.assign(prep,{status:'ready',result:{...file,sourceKey:key,originalKey:key,versionId:'v',originalVersionId:'v',encoder:'unchanged'}});
 };
 return h;
}
test('acceptance publishes a single playable revision and one outbox even after a lost response',async()=>{
 const h=accepting();
 await h.begin([file,{...file,name:'Other.mp3',sha256:'b'.repeat(64)}]);
 await h.prepared();
 await assert.rejects(h.post('accept'),{status:409});
 assert.equal(h.rows.has('LIBRARY#'+owner),false);
 await h.post('skip',{sha256:'b'.repeat(64)});
 const results=await Promise.all([h.post('accept'),h.post('accept')]);
 assert.ok(results.every(r=>r.draft.state==='accepted'));
 assert.equal((await h.post('cancel')).draft.state,'accepted');
 assert.equal(h.rows.get('LIBRARY#'+owner).tracks[0].status,'analyzing');
 assert.equal(h.rows.get('LIBRARY#'+owner).used.tracks,1);
 assert.equal(h.rows.get('ANALYSIS#'+owner+'#'+h.id).job.tracks.length,1);
 assert.equal([...h.rows.keys()].filter(k=>k.startsWith('ANALYSIS#QUEUE')).length,1);
});
test('cancel wins a race with final confirmation, later preparation cannot publish',async()=>{
 const h=accepting();await h.begin();await h.prepared();
 const [cancel,late]=await Promise.all([h.post('cancel'),h.post('accept')]);
 assert.equal(cancel.draft.state,'cancelled');assert.equal(late.draft.state,'cancelled');
 assert.equal(h.rows.has('LIBRARY#'+owner),false);
 assert.equal(h.ctrl.heldMicros,0);
});
test('cancel 30 out of 100, abandon physical transfers, release all capacity',async()=>{
 const h=accepting();await h.post('begin');
 const files=Array.from({length:100},(_,n)=>({...file,sha256:n.toString(16).padStart(64,'0')}));
 for(let i=0;i<100;i+=20)await h.post('append',{files:files.slice(i,i+20)});
 await h.post('seal');
 for(const f of files.slice(0,30)){
  await h.post('part',{...part,sha256:f.sha256});
  await h.post('complete',{sha256:f.sha256});
 }
 await h.post('cancel');
 assert.equal(h.rows.has('LIBRARY#'+owner),false);
 assert.equal(h.ctrl.heldMicros,0);
 assert.equal(h.calls.filter(x=>x==='abort').length,30);
});

test('trial gates reject paid, stale, underfunded and wrong-audience uploads before transfer',async()=>{
 for(const change of [{trialOnly:false},{verifiedAt:1999900000},{trialCreditsMicros:99},{audience:other},{expiry:2000000300}]){
  const h=setup();Object.assign(h.ctrl,change);
  assert.equal((await h.serve(owner,'GET')).enabled,false);
  await assert.rejects(h.post('begin'),{status:409});
  assert.equal(h.calls.length,0);
 }
 const h=setup();h.ctrl.audience=owner;await h.begin();
 h.ctrl.trialOnly=false;
 await assert.rejects(h.post('part',part),{status:409});
 await h.post('cancel');assert.equal(h.ctrl.heldMicros,0);
});
test('queued conversions and active leases can outlive one Lambda timeout',async()=>{
 const h=setup();await h.begin();await h.post('part',part);await h.post('complete',part);
 const prep=h.rows.get('PREP#'+owner+'#'+h.id+'#'+file.sha256);
 const state=async()=>(await h.serve(owner,'GET')).draft.files[0].status;
 prep.started-=1800;assert.equal(await state(),'preparing');
 prep.started-=3000;prep.prepUntil=2000000010;assert.equal(await state(),'preparing');
 prep.prepUntil-=120;assert.equal(await state(),'failed');
});
test('recent imports emit approved progress fields only',async()=>{
 const h=accepting();await h.begin();await h.prepared();await h.post('accept');
 const job=h.rows.get('ANALYSIS#'+owner+'#'+h.id);
 job.progress.internal='private';job.progress.firstTenRange=[40,80];
 const [row]=(await h.serve(owner,'GET')).imports;
 assert.deepEqual(row.firstTenRange,[40,80]);assert.equal(row.id,h.id);
 assert.equal('manifest' in row,false);assert.equal('internal' in row,false);
});
test('accepted artwork has its own private version, never a client-selected pointer',async()=>{
 const h=accepting();await h.begin();await h.prepared();
 const result=h.rows.get('PREP#'+owner+'#'+h.id+'#'+file.sha256).result;
 result.artwork={key:'other-account',versionId:'image',sha256:'c'.repeat(64),bytes:800};
 await assert.rejects(h.post('accept'),{status:409});
 result.artwork.key='accepted/'+owner+'/'+h.id+'/artwork/'+file.sha256+'.jpg';
 await h.post('accept');
 const track=h.rows.get('LIBRARY#'+owner).tracks[0];
 assert.equal(track.encoder,'unchanged');assert.deepEqual(track.artwork,result.artwork);
 assert.deepEqual(h.rows.get('COLLECTION#'+owner+'#'+h.id).keep.at(-2),[result.artwork.key,'image']);
});
test('temporary transfer bounds survive cancellation without consuming accepted-track quota',async()=>{
 for(const recent of [{bytes:18*1024**3,files:50},{bytes:50000,files:300}]){
  const h=setup(),draftKey='UPLOAD#'+owner;
  h.rows.set(draftKey,{id:randomUUID(),state:'cancelled',revision:1,
   recentTransfers:[{slot:Math.floor(2000000000/300),...recent}]});
  await h.begin();
  await assert.rejects(h.post('part',part),{status:429});
  h.rows.get(draftKey).recentTransfers[0].slot-=19;
  await h.post('part',part);await h.post('part',part);
  assert.equal(h.rows.get(draftKey).recentTransfers[0].files,1);
  await h.post('cancel');assert.equal(h.ctrl.heldMicros,0);
  assert.equal((await h.serve(owner,'GET')).used.tracks,0);
 }
});
