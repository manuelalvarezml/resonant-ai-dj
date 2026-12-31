import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {describeFile,folderDestination,manifestPages,partSize,readyToAccept,sourceHash,totals,transferProgress,uploadPath} from '../src/upload-model.js';
import {UploadService,signedPartUrl} from '../src/upload-service.js';
import {importSummary,draftPanel,closureMessage} from '../src/uploads.js';

const owner=randomUUID(),id=randomUUID(),signal=new AbortController().signal;
const hash=value=>createHash('sha256').update(value).digest('hex');
const origin='https://resonant-uploads-fixtures.s3.us-east-2.amazonaws.com';
const link=(sha,part)=>origin+'/staging/'+owner+'/'+id+'/'+sha+'/source?partNumber='+part+'&uploadId=test';
test('streaming and small-file hashes match native SHA-256 and permit interruption',async()=>{
 for(const length of [1,64,partSize,partSize+1,partSize+63,partSize+256]){
  const data=Buffer.alloc(length,length%251);
  assert.equal(await sourceHash(new Blob([data]),signal),hash(data));
 }
 await assert.rejects(sourceHash(new Blob(['abc']),AbortSignal.abort()),{name:'AbortError'});
});
test('preserve only relative nested folders, reject traversal and unsupported files',()=>{
 const row={name:'Résonant.m4a',webkitRelativePath:'Set/House/Résonant.m4a',size:1};
 assert.deepEqual(uploadPath(row),{name:'Résonant.m4a',path:'Set/House'});
 for(const path of ['/Users/test/'+row.name,'../'+row.name,'Set//'+row.name,'Set\\'+row.name,'Set/other.mp3']){
  assert.throws(()=>uploadPath({...row,webkitRelativePath:path}));
 }
 for(const name of ['notes.pdf','hidden.flac.exe','cover.jpg'])assert.throws(()=>uploadPath({name,size:1}));
 assert.throws(()=>uploadPath({...row,size:1024**3+1}));
});
test('AIFF common chunk gives a duration where native metadata is unavailable',async()=>{
 const header=Buffer.alloc(38);
 header.write('FORM');header.write('AIFFCOMM',8);header.writeUInt32BE(18,16);
 header.writeUInt32BE(44100*215+1,22);header.writeUInt16BE(16398,28);header.writeUInt16BE(44100,30);
 const row=await describeFile(new File([header],'Set.aif'),signal);
 assert.equal(row.seconds,216);assert.equal(row.provisional,false);
});
test('manifest pages obey JSON byte and count limits, duplicate references only charge once',()=>{
 const a={sha256:'a',bytes:1024,seconds:20,name:'song.MP3',path:'House'},b={...a,path:'House/Warm'};
 assert.deepEqual(totals([a,b]),{tracks:1,seconds:20,bytes:1024,storageBytes:1024});
 const files=Array.from({length:240},(_,i)=>({name:'🪩'.repeat(i%2?2000:4)}));
 const pages=manifestPages(files);
 assert.deepEqual(pages.flat(),files);
 assert(pages.every(page=>page.length<=20&&Buffer.byteLength(JSON.stringify(page))<65536));
});
test('bind the signed upload to one origin, owner, object, part and transfer',()=>{
 const sha256=hash('part'),expected={origin,owner,id,sha256,part:2},url=link(sha256,2);
 assert.equal(signedPartUrl(url,expected).href,url);
 for(const invalid of [url.replace('https','http'),url.replace('fixtures','foreign'),url.replace('amazonaws.com','amazonaws.com.example.org'),url.replace(owner,randomUUID()),url.replace(id,randomUUID()),url.replace('partNumber=2','partNumber=1'),url.split('&')[0]]){
  assert.throws(()=>signedPartUrl(invalid,expected));
 }
});
test('multipart resume hashes a selected original and sends only missing parts without session credentials',async()=>{
 const bytes=Buffer.alloc(partSize+19,57),file=new File([bytes],'mix.wav');
 const sha256=await sourceHash(file,signal),row={sha256,bytes:file.size,name:file.name,status:'pending'};
 const calls=[],draft={id,state:'uploading',files:[row,{...row,path:'Set'}]};
 const client=new UploadService({user:{id:owner},csrf:'secret',fetchJSON:async(path,opts)=>{
  if(path.includes('?')){
   assert.equal(path,'/api/uploads?sha256='+sha256);
   return {draft:{...draft,files:draft.files.map(entry=>({...entry,parts:[1]}))}};
  }
  const body=JSON.parse(opts.body);calls.push(body.action);
  if(body.action==='part'){
   assert.equal(body.part,2);
   assert.equal(body.checksum,createHash('sha256').update(bytes.subarray(partSize)).digest('base64'));
   return {url:link(sha256,body.part),headers:{'x-amz-checksum-sha256':body.checksum,Authorization:'must not be sent'}};
  }
  return {draft};
 }},async(url,opts)=>{
  assert.equal(url.href,link(sha256,2));assert.equal(opts.credentials,'omit');assert.equal(opts.redirect,'error');
  assert.deepEqual(Object.keys(opts.headers),['x-amz-checksum-sha256']);
  assert.equal(opts.body.byteLength,19);
  return new Response(null,{status:200});
 });
 client.origin=origin;
 const sources=new Map([[sha256,file]]);
 const resumed=await client.resume(draft,sources,signal);
 const errors=await client.transfer(resumed,sources,signal);
 assert.equal(errors.size,0);assert.deepEqual(calls,['part','complete']);
 const done=new Map([[sha256,new Set([1,2])]]);
 assert.deepEqual(transferProgress(resumed.files,done),{loaded:bytes.length,total:bytes.length});
});
test('cancellation fencing prevents completion on a delayed successful PUT',async()=>{
 const file=new File(['part'],'a.wav'),sha256=hash('part'),controller=new AbortController(),events=[];
 const service=new UploadService({user:{id:owner},fetchJSON:async(_,opts)=>{
  const body=JSON.parse(opts.body);
  events.push(body.action);return {url:link(sha256,1),headers:{'x-amz-checksum-sha256':body.checksum}};
 }},async()=>{controller.abort();return new Response(null,{status:200});});
 service.origin=origin;
 const draft={id,files:[{sha256,bytes:file.size,status:'pending'}]};
 await assert.rejects(service.transfer(draft,new Map([[sha256,file]]),controller.signal),{name:'AbortError'});
 assert.deepEqual(events,['part']);
});
test('unfinished, all-skipped or failed collections cannot start analysis; stale estimates are suppressed',()=>{
 const ready=(...states)=>readyToAccept(states.map(status=>({status})));
 for(const status of ['failed','pending','preparing'])assert.equal(ready('ready',status),false);
 assert.equal(ready('skipped'),false);
 assert.equal(ready('duplicate','skipped','ready'),true);
 const row={ready:1,total:80,firstTenSeconds:300,remainingSeconds:7000,updatedAt:150};
 assert.match(importSummary(row,151),/First 10 in about 5 min/);
 assert.doesNotMatch(importSummary(row,450),/about/);
 const view=draftPanel({files:[{sha256:'a',name:'<b>bad<\/b>',bytes:1,status:'failed'}]},new Map(),new Set());
 assert.match(view,/Retry/);assert.match(view,/Skip/);assert.doesNotMatch(view,/<b>/);
});
test('worker ETA ranges age from their snapshot, mark the first ten and respect publication boundaries',()=>{
 const row={ready:2,total:100,state:'running',firstTenRange:[300,600],remainingRange:[5400,7500],updatedAt:500};
 const opening=importSummary(row,500);
 assert.match(opening,/First 10 in about 5–10 min/);
 assert.match(opening,/All ready in about 1 hr 30 min to 2 hr 5 min/);
 assert.match(importSummary(row,560),/about 4–9 min/);
 for(const t of [300,690])assert.doesNotMatch(importSummary(row,t),/about/);
 for(const patch of [{ready:10},{total:10},{firstTenRange:null},{firstTenRange:[5,2]}]){
  assert.doesNotMatch(importSummary({...row,...patch},500),/First 10/);
 }
 const publishing=importSummary({...row,state:'publishing',ready:100,remainingRange:null},500);
 assert.match(publishing,/Publishing results/);
 assert.doesNotMatch(publishing,/about/);
 assert.match(importSummary({...row,state:'queued',remainingRange:null,firstTenRange:null},500),/Waiting for an analysis slot/);
 assert.match(importSummary({...row,state:'review'},500),/Needs review/);
 for(const [delayReason,pattern] of [['offline',/temporarily offline/],['paused',/is paused/],['retry',/Retrying/]]){
  const delayed=importSummary({...row,delayReason},500);
  assert.match(delayed,pattern);
  assert.doesNotMatch(delayed,/about/);
 }
 assert.match(importSummary({...row,state:'complete',ready:100},500),/Ready · 100 of 100 ready/);
 for(const state of ['complete','review','failed','blocked','paused','cancelled']){
  assert.doesNotMatch(importSummary({...row,state},500),/about/);
 }
});

test('concurrent cancellation and acceptance report the persisted winner and reject ambiguous replies',()=>{
 const accepted={id,state:'accepted'},cancelled={id,state:'cancelled'};
 assert.match(closureMessage('accept',id,accepted),/Upload complete/);
 assert.match(closureMessage('cancel',id,accepted),/already accepted/);
 assert.match(closureMessage('accept',id,cancelled),/Analysis will not start/);
 assert.match(closureMessage('cancel',id,cancelled),/cancelled/);
 for(const invalid of [{id,state:'uploading'},{id:randomUUID(),state:'accepted'},null]){
  assert.throws(()=>closureMessage('accept',id,invalid),/Could not confirm/);
 }
});

test('estimated storage includes a playback MP3 only for non-MP3 sources, charged once per digest',()=>{
 const mp3={name:'song.Mp3',sha256:'a',bytes:1200,seconds:30};
 const wav={name:'song.wav',sha256:'b',bytes:20000,seconds:30.1};
 const rows=[mp3,wav,{...mp3,path:'Other',name:'track.wav'},{...wav,path:'Other'}];
 assert.deepEqual(totals(rows),{tracks:2,bytes:21200,seconds:61,storageBytes:21200+31*40000});
});
test('folder edits support nested paths or opting out without granting filesystem paths',()=>{
 assert.equal(folderDestination('Crate/Night/Set'),'Crate/Night/Set');
 assert.equal(folderDestination('  '),'');
 assert.equal(folderDestination('a'.repeat(100)+'/Jazz'),'a'.repeat(100)+'/Jazz');
 for(const path of ['a'.repeat(81),'Set/../Moved','/Root','C:/Files','Set//Jazz','folder/','a\\b','a\nb']){
  assert.throws(()=>folderDestination(path));
 }
});
