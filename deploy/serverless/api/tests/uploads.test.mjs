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
 const ctrl={enabled:true,dispatch:true,remainingMicros:30000000,heldMicros:0,expiry:3000000000};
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
