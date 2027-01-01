import test from 'node:test';import assert from 'node:assert/strict';import {createHash,randomUUID,generateKeyPairSync,createVerify} from 'node:crypto';
import {createMixJobs,mixSignature} from '../mixes.mjs';
const pair=generateKeyPairSync('rsa',{modulusLength:2048});
function setup(){
 const rows=new Map([['CONFIG#MIX',{enabled:true}]]),sent=[];let stamp=2e9;
 const conditional=()=>Object.assign(Error('condition'),{name:'ConditionalCheckFailedException'});
 const db={get:async k=>structuredClone(rows.get(k)),conditional:e=>e.name==='ConditionalCheckFailedException',profilePage:async pk=>({items:[...rows.values()].filter(r=>r.pk===pk).map(r=>r.data)}),
 async update(k,expr,condition,names,v){const j=rows.get(k.pk);if(j.status!==v[':old'])throw conditional();j.status=v[':expired']??v[':cancel'];},
 async transact(ops){for(const op of ops){if(op.Put?.ConditionExpression&&rows.has(op.Put.Item.pk))throw conditional();if(op.Update){const u=op.Update,v=u.ExpressionAttributeValues,r=rows.get(u.Key.pk);if(v[':id']&&(v[':old']?r?.jobId!==v[':old']:r?.jobId))throw conditional();if(v[':limit']&&(r?.count??0)>=v[':limit'])throw conditional();}}for(const op of ops){if(op.Put){const row=structuredClone(op.Put.Item);rows.set(row.pk+(row.sk==='META'?'':row.sk),row);}else{const u=op.Update,v=u.ExpressionAttributeValues;rows.set(u.Key.pk,v[':id']?{jobId:v[':id'],deadline:v[':deadline']}:{count:(rows.get(u.Key.pk)?.count??0)+1});}}}};
 const config={tracks:[{id:'a'},{id:'b'}],releaseId:'release',mixEnabled:true,mixBuild:'build',origin:'https://resonant.test',keyPairId:'KEY'};
 const service=createMixJobs({db,config,now:()=>stamp,dispatchMix:async e=>sent.push(e),objects:{mixManifest:async()=> '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2,\nsegment-00000.m4s\n'}});
 const body=()=>({trackIds:['a','b'],title:'Mine',releaseId:'release',idempotencyKey:randomUUID()});return{service,rows,sent,body,advance:n=>stamp+=n};
}
test('mix admission is idempotent, bounded and keeps all tracks in order',async()=>{const h=setup(),b=h.body();const [a,c]=await Promise.all([h.service.submit(b,'owner'),h.service.submit(b,'owner')]);assert.equal(a.id,c.id);assert.equal([...h.rows.values()].filter(r=>r.pk?.startsWith('MIX#')).length,1);assert.deepEqual(h.rows.get('MIX#'+a.id).trackIds,['a','b']);await assert.rejects(h.service.submit({...b,trackIds:['b','a']},'owner'),{status:409});await assert.rejects(h.service.submit(h.body(),'owner'),{status:429});await assert.rejects(h.service.submit({...h.body(),trackIds:['a','foreign']},'owner'),{status:400});});
test('private mix status, manifest, playback, cancellation and history cannot cross users',async()=>{const h=setup(),j=await h.service.submit(h.body(),'owner');for(const call of [()=>h.service.status(j.id,'other'),()=>h.service.playback(j.id,'other',{}),()=>h.service.manifest(j.id,'other',{}),()=>h.service.cancel(j.id,'other')])await assert.rejects(call(),{status:404});assert.deepEqual(await h.service.list('other'),{mixes:[]});await assert.rejects(h.service.playback(j.id,'owner',{}),{status:409});assert.equal((await h.service.cancel(j.id,'owner')).status,'cancelled');});
test('only completed mixes get downloads; manifest signs only this attempt prefix',async()=>{const h=setup(),j=await h.service.submit(h.body(),'owner'),row=h.rows.get('MIX#'+j.id);row.status='playable';row.prefix='mixes/owner/'+j.id+'/attempt/';const values={signingKey:pair.privateKey};assert.equal((await h.service.playback(j.id,'owner',values)).downloadUrl,null);const text=await h.service.manifest(j.id,'owner',values);assert.ok(text.includes(row.prefix+'segment-00000.m4s?Policy='));row.status='complete';assert.ok((await h.service.playback(j.id,'owner',values)).downloadUrl.includes('mix.m4a?Policy='));});
test('signed media policy cryptographically binds prefix and expiry',()=>{const q=new URLSearchParams(mixSignature('https://resonant.test','mixes/one/','KEY',pair.privateKey,123456));const decode=x=>Buffer.from(x.replaceAll('-','+').replaceAll('_','=').replaceAll('~','/'),'base64');const p=decode(q.get('Policy'));assert.ok(createVerify('RSA-SHA1').update(p).verify(pair.publicKey,decode(q.get('Signature'))));assert.equal(JSON.parse(p).Statement[0].Resource,'https://resonant.test/mixes/one/*');assert.equal(JSON.parse(p).Statement[0].Condition.DateLessThan['AWS:EpochTime'],123456);});
test('expired jobs lose playback and release admission without duplicate execution',async()=>{const h=setup(),j=await h.service.submit(h.body(),'owner');h.advance(901);assert.equal((await h.service.status(j.id,'owner')).status,'expired');assert.ok((await h.service.submit(h.body(),'owner')).id);});

test('new generations skip old audio caches, retries retain their original job',async()=>{
 const h=setup(), b=h.body();
 const old=createHash('sha256').update(JSON.stringify(['release','build',b.trackIds])).digest('hex');
 const prior=await h.service.submit(b,'owner');
 const row=h.rows.get('MIX#'+prior.id);
 Object.assign(row,{requestHash:old,status:'complete'});
 h.rows.set('MIXCACHE#owner#'+old,{jobId:prior.id,ttl:row.ttl});
 assert.equal((await h.service.submit(b,'owner')).id,prior.id);
 const fresh=await h.service.submit(h.body(),'owner');
 assert.notEqual(fresh.id,prior.id);
 assert.notEqual(h.rows.get('MIX#'+fresh.id).requestHash,old);
});

function complete(h, id) {
 const job=h.rows.get('MIX#'+id);
 return Object.assign(job,{
  status:'complete',prefix:'mixes/owner/'+id+'/attempt/',
  plan:{engine:'section-eq-v1',segments:[{track_id:'a'},{track_id:'b'}],transitions:[{}]},
  verification:{hashes:{'mix.m4a':'a'.repeat(64)}}
 });
}
async function fixture() {
 const h=setup(),parent=await h.service.submit(h.body(),'owner');
 const row=complete(h,parent.id);
 const edit={parentId:row.id,transition:1,prompt:'  Blend over 8 bars.  ',releaseId:row.releaseId,idempotencyKey:randomUUID()};
 return {...h,edit,row};
}

test('edits own a new job, are idempotent and only expose public revision data',async()=>{
 const h=await fixture(),before=structuredClone(h.row);
 assert.equal((await h.service.status(h.row.id,'owner')).editable,true);
 const [a,b]=await Promise.all([1,2].map(()=>h.service.submit(h.edit,'owner')));
 assert.equal(a.id,b.id);
 assert.notEqual(a.id,h.row.id);
 assert.equal(a.parentId,h.row.id);
 assert.equal(a.title,'Mine · Edit 1');
 assert.equal(a.transition,1);
 assert.equal(a.editable,false);
 assert.deepEqual(h.row,before);
 const child=h.rows.get('MIX#'+a.id);
 assert.deepEqual(child.trackIds,before.trackIds);
 assert.equal(child.prompt,h.edit.prompt.trim());
 assert.deepEqual(h.sent.at(-1),{jobId:a.id,releaseId:h.row.releaseId});
 assert.equal([...h.rows.entries()].filter(([k])=>k.startsWith('MIXLIMIT#')).every(([,v])=>v.count===2),true);
 await assert.rejects(h.service.submit({...h.edit,prompt:'different'},'owner'),{status:409});
 await assert.rejects(h.service.submit({...h.body(),idempotencyKey:h.edit.idempotencyKey},'owner'),{status:409});
 await assert.rejects(h.service.submit({...h.edit,idempotencyKey:randomUUID()},'owner'),{status:429});
 complete(h,a.id);
 Object.assign(child,{editStart_s:12.25,edit:{blendBars:8}});
 const result=await h.service.playback(a.id,'owner',{signingKey:pair.privateKey});
 assert.equal(result.editable,true);
 assert.equal(result.editStart_s,12.25);
 assert.equal(result.editSummary,'8 bars of overlap');
 assert.ok(result.downloadUrl.includes(child.prefix+'mix.m4a?Policy='));
 await assert.rejects(h.service.manifest(a.id,'owner',{}),{status:409,message:'Edited mixes play directly from the completed M4A.'});
 assert.doesNotMatch(JSON.stringify(await h.service.list('owner')),/prompt|Blend over|hashes|mixes\/owner|trackIds|plan|blendBars/);
 h.rows.set('MIXCACHE#owner#'+child.requestHash,{jobId:a.id,ttl:child.ttl});
 const same=await h.service.submit({...h.edit,idempotencyKey:randomUUID()},'owner');
 assert.equal(same.id,a.id);
 h.row.ttl=0;
 const next=await h.service.submit({...h.edit,idempotencyKey:randomUUID(),parentId:a.id},'owner');
 assert.equal(next.title,'Mine · Edit 2');
 assert.equal(next.parentId,a.id);
 assert.notEqual(next.id,a.id);
});

test('edit requests reject caller-specified plans, tracks, unverified jobs and other accounts',async()=>{
 const h=await fixture();
 await assert.rejects(h.service.submit(h.edit,'other'),{status:404});
 for(const invalid of [
  {trackIds:['a','b']},{title:'fake'},{parentId:[h.row.id]},{idempotencyKey:[randomUUID()]},
  {prompt:''},{prompt:'a'.repeat(1001)},{prompt:'\ud811'},{prompt:2},{transition:0},
  {transition:2},{transition:1.5},{transition:'1'},{edit:{loop:{}}},{prefix:'x'}
 ]) await assert.rejects(h.service.submit({...h.edit,...invalid},'owner'),{status:400});
 const original=structuredClone(h.row);
 for(const invalid of [
  {status:'playable'},{status:'cancelled'},{releaseId:'stale'},{prefix:null},{verification:{}},
  {trackIds:['b','a']},{plan:{...h.row.plan,engine:'legacy'}},{ttl:h.row.created+899}
 ]){
  Object.assign(h.row,original,invalid);
  assert.equal((await h.service.status(h.row.id,'owner')).editable,false);
  await assert.rejects(h.service.submit(h.edit,'owner'),{status:409});
 }
 h.row.ttl=0;
 await assert.rejects(h.service.submit(h.edit,'owner'),{status:404});
 assert.equal(h.sent.length,1);
});

test('only owned pending edits report a validated worker stage and stay non-playable', async()=>{
 const h=await fixture();
 const job=await h.service.submit(h.edit,'owner');
 const row=h.rows.get('MIX#'+job.id);
 assert.equal(job.editStage,'queued');
 row.status='preparing';
 for(const stage of [undefined,'sensitive/unexpected','interpreting','preparing','rendering','stitching','verifying','saving']){
   row.editStage=stage;
   const status=await h.service.status(job.id,'owner');
   assert.equal(status.editStage,!stage||stage.includes('/')?'starting':stage);
   assert.equal((await h.service.list('owner')).mixes.find(j=>j.id===job.id).editStage,status.editStage);
   await assert.rejects(h.service.status(job.id,'stranger'),{status:404});
   await assert.rejects(h.service.playback(job.id,'owner',{}),{status:409});
 }
 for(const state of ['failed','cancelled','complete','expired']){
   row.status=state;
   assert.equal((await h.service.status(job.id,'owner')).editStage,undefined);
 }
 h.row.status='preparing';
 h.row.editStage='rendering';
 assert.equal((await h.service.status(h.row.id,'owner')).editStage,undefined);
});

test('a new section request bypasses cached bar interpretations while acknowledged jobs stay idempotent',async()=>{
 const h=await fixture(),body={...h.edit,prompt:'Repeat sections 3 and 4 of the outgoing track'};
 const original=await h.service.submit(body,'owner');
 const old=complete(h,original.id);
 const hash=createHash('sha256').update(JSON.stringify(['transition-edit-v1','release','build',body.parentId,1,body.prompt])).digest('hex');
 old.requestHash=hash;
 h.rows.set('MIXCACHE#owner#'+hash,{jobId:old.id,ttl:old.ttl});
 assert.equal((await h.service.submit(body,'owner')).id,original.id);
 const next=await h.service.submit({...body,idempotencyKey:randomUUID()},'owner');
 assert.notEqual(next.id,old.id);
 complete(h,next.id).edit={sectionLoop:{deck:'outgoing',first:3,last:4,exit:true,repeats:1}};
 h.rows.get('MIX#'+next.id).editStart_s=80;
 assert.match((await h.service.status(next.id,'owner')).editSummary,/sections 3–4 × 2 passes · exit/);
});

test('branches retain their mix identity and independent seven-day lifetimes after ancestors expire',async()=>{
 const h=await fixture(), day=86400;
 const root=h.row;
 h.advance(day);
 const first=await h.service.submit(h.edit,'owner');
 assert.equal(first.revision,1);
 assert.equal(first.rootId,root.id);
 assert.equal(first.expiresAt,(root.created+8*day)*1000);
 const older=complete(h,first.id);
 delete older.rootId; // before the picker, only parentId was stored
 const next=parentId=>h.service.submit({...h.edit,idempotencyKey:randomUUID(),parentId},'owner');
 h.advance(day);
 const second=await next(first.id);
 complete(h,second.id);
 assert.equal(second.rootId,root.id);
 assert.equal(second.revision,2);
 h.advance(4*day);
 const branch=await next(root.id);
 complete(h,branch.id);
 assert.equal(branch.rootId,root.id);
 assert.equal(branch.revision,1);
 assert.equal(root.ttl,root.created+7*day);
 h.advance(2*day);
 await assert.rejects(h.service.status(root.id,'owner'),{status:404});
 await assert.rejects(h.service.status(first.id,'owner'),{status:404});
 const list=(await h.service.list('owner')).mixes;
 assert.deepEqual(new Set(list.map(j=>j.id)),new Set([second.id,branch.id]));
 assert.ok(list.every(j=>j.rootId===root.id));
 assert.equal((await next(second.id)).rootId,root.id);
 await assert.rejects(h.service.submit({...h.edit,rootId:root.id},'owner'),{status:400});
});

test('one lab admission owns three private previews, independent of full mixes and edits',async()=>{
 const h=setup(),b={...h.body(),lab:true};
 for(const invalid of [{lab:1},{trackIds:['a','a']},{trackIds:['a','c']},{technique:'cut'},{previews:[]}]){
  await assert.rejects(h.service.submit({...b,...invalid},'owner'),{status:400});
 }
 const job=await h.service.submit(b,'owner');
 assert.equal((await h.service.submit(b,'owner')).id,job.id);
 assert.equal(job.lab,true);
 assert.deepEqual((await h.service.list('owner')).mixes,[]);
 assert.deepEqual((await h.service.list('owner',true)).mixes,[job]);
 assert.deepEqual((await h.service.list('other',true)).mixes,[]);
 const row=complete(h,job.id);
 const values={signingKey:pair.privateKey};
 await assert.rejects(h.service.playback(job.id,'owner',values),{status:409});
 row.previews=[0,1,2].map(i=>({sha256:'private',plan:{},duration_s:20+i}));
 const playback=await h.service.playback(job.id,'owner',values);
 assert.equal(playback.editable,false);
 assert.equal(playback.previewUrls.length,3);
 for(const [i,url] of playback.previewUrls.entries()){
  assert.equal(new URL(url).pathname,'/'+row.prefix+'preview-'+i+'.m4a');
  assert.ok(new URL(url).searchParams.get('Signature'));
 }
 assert.doesNotMatch(JSON.stringify(playback),/private|verification|sha256|plan|downloadUrl/);
 await assert.rejects(h.service.playback(job.id,'other',values),{status:404});
 await assert.rejects(h.service.manifest(job.id,'owner',values),{status:409});
 await assert.rejects(h.service.submit({parentId:job.id,releaseId:b.releaseId,idempotencyKey:randomUUID(),transition:1,prompt:'swap'},'owner'),{status:409});
 h.rows.set('MIXCACHE#owner#'+row.requestHash,{jobId:row.id,ttl:row.ttl});
 assert.equal((await h.service.submit({...b,idempotencyKey:randomUUID()},'owner')).id,job.id);
 assert.equal([...h.rows.entries()].filter(([k,v])=>k.startsWith('MIXLIMIT#')&&v.count===1).length,2);
 assert.notEqual((await h.service.submit(h.body(),'owner')).id,job.id);
 h.advance(7*86400);
 await assert.rejects(h.service.playback(job.id,'owner',values),{status:404});
});

test('fresh mixes bypass fixed-tempo recordings but lost acknowledgements recover them',async()=>{
 const h=setup(), b=h.body();
 const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
 const hash=digest(['section-eq-v1',digest(['release','build',b.trackIds])]);
 const prior=await h.service.submit(b,'owner');
 const row=complete(h,prior.id);
 row.requestHash=hash;
 h.rows.set('MIXCACHE#owner#'+hash,{jobId:prior.id,ttl:row.ttl});
 assert.equal((await h.service.submit(b,'owner')).id,prior.id);
 const next=await h.service.submit(h.body(),'owner');
 assert.notEqual(next.id,prior.id);
 const job=complete(h,next.id);
 job.trackIds.reverse();
 job.plan.segments.reverse();
 assert.equal((await h.service.status(job.id,'owner')).editable,true);
});

test('private edit wording survives normalization, cache hits and independent parent expiry',async()=>{
 const h=await fixture(), originalPrompt='  Please blend\nfor eight bars 🎚  ';
 for(const value of [false,{},null,'    ','a'.repeat(1001),'\ud811']){
   await assert.rejects(h.service.submit({...h.edit,originalPrompt:value},'owner'),{status:400});
 }
 await assert.rejects(h.service.submit({...h.body(),originalPrompt},'owner'),{status:400});
 await assert.rejects(h.service.editPrompt(h.row.id,'owner'),{status:404});
 h.advance(60);
 const job=await h.service.submit({...h.edit,originalPrompt},'owner');
 await assert.rejects(h.service.editPrompt(job.id,'owner'),{status:404});
 const child=complete(h,job.id);
 assert.equal(child.prompt,h.edit.prompt.trim());
 const saved=()=>h.service.editPrompt(job.id,'owner');
 assert.deepEqual(await saved(),{prompt:originalPrompt,original:true});
 await assert.rejects(h.service.editPrompt(job.id,'other'),{status:404});
 h.rows.set('MIXCACHE#owner#'+child.requestHash,{jobId:job.id,ttl:child.ttl});
 const cached=await h.service.submit({...h.edit,originalPrompt:'Equivalent request',idempotencyKey:randomUUID()},'owner');
 assert.equal(cached.id,job.id);
 assert.deepEqual(await saved(),{prompt:originalPrompt,original:true});
 const projections=[job,cached,await h.service.status(job.id,'owner'),await h.service.list('owner'),
   await h.service.playback(job.id,'owner',{signingKey:pair.privateKey}),h.sent];
 assert.doesNotMatch(JSON.stringify(projections),/prompt|Please blend|Blend over/i);
 h.advance(7*86400-60);
 await assert.rejects(h.service.status(h.row.id,'owner'),{status:404});
 assert.deepEqual(await saved(),{prompt:originalPrompt,original:true});
 h.advance(60);
 await assert.rejects(saved(),{status:404});
});

test('legacy edits identify the stored engine text and never fabricate lost wording',async()=>{
 const h=await fixture(), job=await h.service.submit(h.edit,'owner');
 const child=complete(h,job.id);
 assert.deepEqual(await h.service.editPrompt(job.id,'owner'),{prompt:h.edit.prompt.trim(),original:false});
 for(const override of [{status:'failed'},{status:'cancelled'},{lab:true},{releaseId:'other'},{prompt:''}]){
   h.rows.set('MIX#'+job.id,{...child,...override});
   await assert.rejects(h.service.editPrompt(job.id,'owner'),{status:404});
 }
});

import {labRecipes,labTools} from '../lab-recipes.mjs';
import {tools,collections,recipeRequest} from '../../../../packages/web-player/src/lab-recipes.js';

test('the API admits only complete, bounded lab recipes and preserves the legacy automatic path',async()=>{
 const h=setup(),b={...h.body(),lab:true};
 const r=collections.Delay[0].settings;
 assert.deepEqual(Object.keys(tools).sort(),Object.keys(labTools).sort());
 for(const [k,choices] of Object.entries(labTools)){
  assert.deepEqual(Object.keys(tools[k][1]).sort(),choices.split(' ').sort());
 }
 for(const recipes of [null,[],{},[r,r,'auto'],[r,'auto'],['auto','auto','auto','auto'],
  ...[{},null,'cut',{...r,tempo:1},{...r,tail:'echo;extra'},{...r,graph:'noop'}].map(x=>[x,'auto','auto'])]){
  await assert.rejects(h.service.submit({...b,recipes},'owner'),{status:400});
 }
 await assert.rejects(h.service.submit({...h.body(),recipes:[r,'auto','auto']},'owner'),{status:400});
 assert.equal(h.sent.length,0);
 const old=await h.service.submit(b,'owner');
 assert.deepEqual(await h.service.submit({...b,recipes:['auto','auto','auto']},'owner'),old);
 await assert.rejects(h.service.submit({...b,recipes:[r,'auto','auto']},'owner'),{status:409});
});

test('trios have stable settings, owner history, separate admission keys and ordered caches',async()=>{
 for(const group of Object.values(collections)){
  const h=setup(), recipes=group.map(p=>p.settings);
  const body={...h.body(),lab:true,...recipeRequest(recipes)};
  const job=await h.service.submit(body,'owner');
  const row=complete(h,job.id);
  assert.deepEqual(row.recipes,recipes);
  assert.deepEqual((await h.service.list('owner',true)).mixes[0].recipes,recipes);
  assert.deepEqual((await h.service.list('other',true)).mixes,[]);
  h.rows.set('MIXCACHE#owner#'+row.requestHash,{jobId:job.id,ttl:row.ttl});
  const reordered=recipes.map(r=>Object.fromEntries(Object.entries(r).reverse()));
  assert.equal((await h.service.submit({...body,idempotencyKey:randomUUID(),recipes:reordered},'owner')).id,job.id);
  assert.equal(h.sent.length,1);
  const different={...body,recipes:[...recipes].reverse()};
  await assert.rejects(h.service.submit(different,'owner'),{status:409});
  const next=await h.service.submit({...different,idempotencyKey:randomUUID()},'owner');
  assert.notEqual(next.id,job.id);
  assert.equal(h.sent.length,2);
 }
});

test('a fourth audition is a private, cached single render bound to a completed ordered pair',async()=>{
 const h=setup(), base=await h.service.submit({...h.body(),lab:true},'owner');
 const recipe=collections.Delay[0].settings;
 const body={...h.body(),lab:true,auditionOf:base.id,recipes:[recipe]};
 await assert.rejects(h.service.submit(body,'owner'),{status:409});
 const row=complete(h,base.id);
 row.previews=[{},{},{}];
 const before=structuredClone(row);
 await assert.rejects(h.service.submit(body,'other'),{status:404});
 await assert.rejects(h.service.submit({...body,trackIds:['b','a']},'owner'),{status:409});
 for(const recipes of [undefined,[],['auto'],[recipe,'auto','auto'],[{...recipe,tail:'unknown'}]]){
   await assert.rejects(h.service.submit({...body,recipes},'owner'),{status:400});
 }
 h.advance(20);
 const fourth=await h.service.submit(body,'owner');
 h.rows.get('MIX#'+fourth.id).status='preparing';
 fourth.status='preparing';
 assert.deepEqual(fourth,await h.service.submit(body,'owner'));
 assert.equal(fourth.auditionOf,base.id);
 assert.equal(fourth.expiresAt,base.expiresAt);
 assert.equal(fourth.editable,false);
 assert.deepEqual(fourth.recipes,[recipe]);
 assert.deepEqual((await h.service.list('owner',true)).mixes.map(j=>j.id),[base.id]);
 assert.deepEqual(await h.service.list('owner'),{mixes:[]});
 assert.deepEqual(await h.service.list('owner',true,base.id),{mixes:[fourth]});
 await assert.rejects(h.service.list('other',true,base.id),{status:404});
 const single=complete(h,fourth.id);
 const values={signingKey:pair.privateKey};
 single.previews=[{},{},{}];
 await assert.rejects(h.service.playback(fourth.id,'owner',values),{status:409});
 single.previews=[{sha256:'private'}];
 const signed=await h.service.playback(fourth.id,'owner',values);
 assert.equal(signed.previewUrls.length,1);
 assert.equal(new URL(signed.previewUrls[0]).pathname,'/'+single.prefix+'preview-0.m4a');
 await assert.rejects(h.service.playback(fourth.id,'other',values),{status:404});
 h.rows.set('MIXCACHE#owner#'+single.requestHash,{jobId:single.id,ttl:single.ttl});
 assert.equal((await h.service.submit({...body,idempotencyKey:randomUUID()},'owner')).id,fourth.id);
 assert.equal(h.sent.length,2);
 assert.deepEqual(h.rows.get(row.pk),before);
 await assert.rejects(h.service.submit({...body,auditionOf:fourth.id},'owner'),{status:409});
});

test('new rankings bypass prior recordings while old request keys still recover them',async()=>{
 const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
 for(const settings of [{},{lab:true},{lab:true,recipes:[collections.Delay[0].settings,'auto','auto']}]){
  const h=setup(),body={...h.body(),...settings};
  const inputs=['release','build',body.trackIds];
  const prior=body.recipes?digest(['mix-lab-recipes-v1',...inputs,labRecipes(body.recipes)]):
    body.lab?digest(['mix-lab-v2',digest(['mix-lab-v1',...inputs])]):digest(['transition-balance-v1',digest(inputs)]);
  const old=await h.service.submit(body,'owner');
  const row=complete(h,old.id);
  row.requestHash=prior;
  h.rows.set('MIXCACHE#owner#'+prior,{jobId:row.id,ttl:row.ttl});
  assert.equal((await h.service.submit(body,'owner')).id,old.id);
  assert.notEqual((await h.service.submit({...body,idempotencyKey:randomUUID()},'owner')).id,old.id);
 }
});

test('fresh mixes use transition balancing while prior tempo jobs and Lab stay independent',async()=>{
 const h=setup(), b=h.body();
 const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
 const base=digest(['release','build',b.trackIds]);
 const old=digest(['tempo-dynamics-v1',base]);
 const prior=await h.service.submit(b,'owner');
 const row=complete(h,prior.id);
 row.requestHash=old;
 delete row.balanceVersion;
 h.rows.set('MIXCACHE#owner#'+old,{jobId:prior.id,ttl:row.ttl});
 assert.equal((await h.service.submit(b,'owner')).id,prior.id);
 const next=await h.service.submit(h.body(),'owner');
 assert.notEqual(next.id,prior.id);
 const job=complete(h,next.id);
 assert.equal(job.balanceVersion,1);
 assert.equal(job.rankVersion,1);
 assert.equal(job.requestHash,digest(['ranked-recipes-v1',digest(['transition-balance-v1',base])]));
 h.rows.set('MIXCACHE#owner#'+job.requestHash,{jobId:job.id,ttl:job.ttl});
 assert.equal((await h.service.submit(h.body(),'owner')).id,next.id);
 assert.equal((await h.service.submit({...h.body(),lab:true},'owner')).balanceVersion,undefined);
 assert.equal([...h.rows.values()].find(j=>j.lab).balanceVersion,undefined);
 await assert.rejects(h.service.submit({...h.body(),balanceVersion:0},'owner'),{status:400});
});
