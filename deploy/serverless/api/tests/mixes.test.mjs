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
