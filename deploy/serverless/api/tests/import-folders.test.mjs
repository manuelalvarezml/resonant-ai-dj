import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mergeImportFolders} from '../import-folders.mjs';

const owner=randomUUID();
const first='2026-12-28T09:00:00.000Z',later='2026-12-29T01:02:03.000Z';
const file=(trackId,path='',extra={})=>({trackId,path,name:trackId+'.mp3',
 sha256:createHash('sha256').update(trackId).digest('hex'),...extra});
const request=(files,opts={})=>({owner,uploadId:randomUUID(),uploadedAt:first,files,...opts});
const merge=(previous,files,options={})=>mergeImportFolders(request(files,{previous,uploadedAt:later,
 targetUploadId:previous.groups[0].uploadId,...options}));

test('nested siblings stay separate and the same recording can belong to each playlist',()=>{
 const a='Records/Night/House',b='Records/Day/House';
 const files=[file('t10',a),file('t2',a,{playlist:'Set',tags:['Friday']}),file('t2',b,{playlist:'Set'}),
  file('t2',a,{name:'another copy.mp3'}),file('loose','Records'),file('free')];
 const input=request(files),frozen=structuredClone(input);
 const result=mergeImportFolders(input);
 assert.deepEqual(input,frozen);
 assert.equal(result.groups[0].name,'Records');
 assert.equal(result.folders.length,5);
 const lists=result.playlists.filter(p=>p.name==='House');
 assert.equal(lists.length,2);
 assert.notEqual(lists[0].folderId,lists[1].folderId);
 const folder=id=>result.folders.find(f=>f.id===id);
 assert.deepEqual(lists.map(p=>folder(folder(p.folderId).parentId).name),['Day','Night']);
 assert.deepEqual(lists[1].trackIds,['t2','t10']);
 assert.deepEqual(result.playlists.find(p=>p.name==='Records').trackIds,['loose']);
 assert.deepEqual(result.playlists.find(p=>p.name==='Set').trackIds,['t2']);
 assert.deepEqual(result.tagsByTrack.t2.sort(),['Friday',b,a,'Set']);
 assert.equal(result.uploadedAtByTrack.free,first);
 assert.ok(result.playlists.every(p=>!p.trackIds.includes('free')));
});

test('an explicit update is add-only, preserving manual order, renames, deletions and tag edits',()=>{
 const files=[file('one','A',{tags:['old']}),file('two','A'),file('three','A'),file('four','B')];
 const prior=mergeImportFolders(request(files));
 const original=prior.playlists.find(p=>p.name==='A');
 const edited={...original,name:'My favorites',trackIds:['two','manual','one']};
 const manual={id:'unrelated',name:'B',trackIds:['own']};
 prior.tagsByTrack.one=['A','manual tag'];
 const playlists=[edited,manual],unchanged=structuredClone({prior,playlists});
 const next=merge(prior,[...files,file('one','A',{tags:['fresh']}),file('new','A'),file('other','B')],{playlists});
 assert.deepEqual({prior,playlists},unchanged);
 assert.deepEqual(next.playlists,[{...edited,trackIds:['two','manual','one','new']},manual]);
 assert.deepEqual(next.tagsByTrack.one,['A','manual tag','fresh']);
 assert.equal(next.uploadedAtByTrack.one,first);
 assert.equal(next.uploadedAtByTrack.new,later);
 assert.equal(next.groups.length,1);
 assert.deepEqual(merge(next,files).playlists,next.playlists);
});

test('identical folder layouts require an explicit target to update across imports',()=>{
 const files=[file('same','Demo/Sub')],a=mergeImportFolders(request(files));
 const next=mergeImportFolders(request(files,{previous:a,uploadedAt:later}));
 assert.equal(next.groups.length,2);
 assert.notEqual(next.playlists[0].id,next.playlists[1].id);
 const again=merge(next,[file('new','Demo/Sub')],{targetUploadId:next.groups[1].uploadId});
 assert.deepEqual(again.playlists.map(p=>p.trackIds),[['same'],['same','new']]);
 assert.throws(()=>merge(next,files,{targetUploadId:randomUUID()}),{status:400});
 assert.throws(()=>merge(next,files,{owner:randomUUID()}),{status:400});
});

test('case, filename or label never merge distinct tracks or path branches',()=>{
 const data=request([file('a','Party',{name:'1.mp3',playlist:'Party'}),
  file('b','Party',{name:'1.mp3',playlist:'Party'}),file('c','party')]);
 const result=mergeImportFolders(data);
 assert.equal(result.playlists.length,3);
 assert.deepEqual(result.playlists.find(p=>p.name==='Party'&&p.folderId).trackIds,['a','b']);
 assert.deepEqual(result.playlists.find(p=>p.name==='party').trackIds,['c']);
 assert.deepEqual(mergeImportFolders({...data,previous:result}),result);
});

test('unsafe and absolute paths are rejected, including nonportable names',()=>{
 for(const path of ['/root','../private','a/../b','home\\music','root//leaf','C:/files','a/./b','bad\x00tag']){
  assert.throws(()=>mergeImportFolders(request([file('track',path)])),{status:400});
 }
 const result=mergeImportFolders(request([file('__proto__','Set')]));
 assert.deepEqual(result.tagsByTrack.__proto__,['Set']);
});

test('playlist count, length and membership conflicts are explicit and atomic',()=>{
 const prior=mergeImportFolders(request([file('track','A')]));
 const full={...prior.playlists[0],trackIds:Array.from({length:1000},(_,i)=>'t'+i)};
 const tests=[
  [request([file('a','x'.repeat(81))]),'name',80],
  [request(Array.from({length:101},(_,i)=>file('a','folder'+i))),'playlists',100],
  [request([file('new','A')],{previous:prior,targetUploadId:prior.uploadId,playlists:[full]}),'tracks',1000]
 ];
 for(const [input,code,limit] of tests){
  const before=structuredClone(input);
  assert.throws(()=>mergeImportFolders(input),e=>e.status===409&&e.conflicts.some(c=>c.code===code&&c.limit===limit));
  assert.deepEqual(input,before);
 }
});

import {organize,overlay} from '../folder-service.mjs';
test('folder projection overlays the exact upload generation and preserves later edits',async()=>{
 const file={sha256:'a'.repeat(64),path:'Music/A',name:'Song.mp3'};
 const id='00000000-0000-4000-a000-000000000002',user='00000000-0000-4000-a000-000000000001';
 const next={},collection={};
 const d={files:[file],entries:{[file.sha256]:{result:{sha256:file.sha256}}},started:2000000000,id};
 const db={get:async()=>null,profilePage:async()=>({items:[]})};
 const guards=await organize({owner:user,d,db,next,collection});
 assert.equal(guards[0].ConditionCheck.Key.pk,'PLAYLISTREV#'+user);
 const prior=collection.organization;
 const initial=overlay(prior,[]);
 assert.equal(initial.length,1);
 assert.equal(initial[0].importVersion,id);
 const edit={...initial[0],name:'Edited',trackIds:[]};
 assert.deepEqual(overlay(prior,[edit]),[edit]);
 assert.equal(overlay(prior,[{...edit,importVersion:'old'}])[0].name,'A');
});
