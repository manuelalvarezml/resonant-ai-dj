import test from 'node:test';
import assert from 'node:assert/strict';
import {parsePair,matchTracks,submitPair} from '../src/mix-lab.js';
import {mixTimeline,transitions,deckFrame} from '../src/mix-timeline.js';

const tracks=[
  {id:'a',title:'Stay With Me',artist:'Demo'},
  {id:'b',title:'Amaneció',artist:'Duo'},
  {id:'c',title:'Stay',artist:'Coast'},
  {id:'d',title:'Echo',artist:'The First'},
  {id:'e',title:'Echo',artist:'Another'}
];
test('resolve typed pairs in order with punctuation, accents and title separators',()=>{
  const resolve=text=>parsePair(text,tracks).map(q=>matchTracks(tracks,q).selected?.id);
  assert.deepEqual(resolve('Mix “Stay With Me” with amanecio'),['a','b']);
  assert.deepEqual(resolve('Please mix Duo with stay'),['b','c']);
  assert.deepEqual(resolve('Another Echo → Stay'),['e','c']);
  assert.deepEqual(resolve('mix stay with Echo'),['c',undefined]);
  assert.deepEqual(resolve('mix stay with not-in-this-library'),['c',undefined]);
  assert.equal(parsePair('Stay With Me',tracks),null);
  assert.equal(matchTracks(tracks,'  ').selected,undefined);
});

test('unconfirmed submission reuses the same key for the same user, release and ordered pair',async t=>{
  const saved=new Map();
  const prior=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{
    getItem:k=>saved.get(k),setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)
  }});
  t.after(()=>{
    if (prior) Object.defineProperty(globalThis,'sessionStorage',prior);
    else delete globalThis.sessionStorage;
  });
  const cloud={manifest:{releaseId:'release'},user:{id:'me'}};
  const calls=[];
  async function send(path,body) {
    assert.equal(path,'/api/mixes');
    calls.push(body);
    if (calls.length===1) throw Error('Lost response');
    return {id:'mix'};
  }
  const pair=tracks.slice(0,2);
  await assert.rejects(submitPair(cloud,[tracks[0],tracks[0]],send),/different/);
  await assert.rejects(submitPair(cloud,pair,send),/Lost/);
  await submitPair(cloud,[...pair].reverse(),send);
  await submitPair(cloud,pair,send);
  assert.deepEqual(calls[0],calls[2]);
  assert.equal(calls[0].lab,true);
  assert.deepEqual(calls[0].trackIds,['a','b']);
  assert.notEqual(calls[0].idempotencyKey,calls[1].idempotencyKey);
  assert.equal(saved.size,0);
});

test('the deck faders honor delayed entries and early exits, including a dip to silence',()=>{
  const segments=tracks.slice(0,2).map(t=>({track_id:t.id,start_s:0,end_s:21,source_bpm:120,target_bpm:120,gain_db:0}));
  const cue={style:'section_free_v1',duration_bars:8,overlap_s:16,swap_s:8,entry_s:8,attack_s:2,hold_s:6,exit_s:8,ramp_s:.12};
  const render=join=>mixTimeline({segments,duration:26,transitions:[join]},tracks);
  const levels=(clips,time)=>deckFrame(clips,transitions(clips),time).decks.map(d=>d.level);
  const dip=render(cue);
  assert.deepEqual(levels(dip,12),[.5,0]);
  assert.deepEqual(levels(dip,13),[0,0]);
  assert.deepEqual(levels(dip,14),[0,.5]);
  assert.deepEqual(levels(render({...cue,entry_s:7,hold_s:7,exit_s:9}),13),[.5,.5]);
  for(const invalid of [{entry_s:-1},{entry_s:9},{exit_s:18},{exit_s:5},{attack_s:12}]){
    assert.equal(render({...cue,...invalid}),null);
  }
});

import {presets,tools,recipeName,recipeSummary,recipeRequest} from '../src/lab-recipes.js';

test('presets are distinct compositions with editable ingredients, including mixed automatic slots',()=>{
  assert.equal(presets.length,36);
  for(const {name,settings} of presets){
    assert.equal(recipeName(settings),name);
    assert.ok(recipeSummary(settings).length>0);
    assert.deepEqual(Object.keys(settings).sort(),Object.keys(tools).sort());
  }
  const r=presets[0].settings;
  const changed={...r,loopA:'half',loopB:'beat',platter:'brake',tail:'hall'};
  assert.equal(recipeName(changed),'Custom');
  assert.match(recipeSummary(changed),/Loop A.*Loop B.*Brake.*Hall reverb/);
  assert.deepEqual(recipeRequest([changed,r,'auto']),{recipes:[changed,r,'auto']});
  assert.throws(()=>recipeRequest([r,{...r},'auto']),/identical/);
  assert.deepEqual(recipeRequest(['auto','auto','auto']),{});
});

test('unconfirmed recipe submissions reuse a key for the same settings only',async t=>{
  const prior=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
  const store=new Map();
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{
    getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)
  }});
  t.after(()=>prior?Object.defineProperty(globalThis,'sessionStorage',prior):delete globalThis.sessionStorage);
  const cloud={manifest:{releaseId:'release'},user:{id:'listener'}};
  const calls=[];
  const send=async(path,body)=>{calls.push(body);throw Error('offline');};
  const submit=r=>assert.rejects(submitPair(cloud,tracks.slice(0,2),send,[r,'auto','auto']),/offline/);
  const r=presets[0].settings;
  await submit(r);
  await submit({...r,loopA:'beat'});
  await submit(Object.fromEntries(Object.entries(r).reverse()));
  assert.deepEqual(calls[0],calls[2]);
  assert.notEqual(calls[0].idempotencyKey,calls[1].idempotencyKey);
});

test('equal power, independent mids and highs, and beat rolls follow the rendered clock',()=>{
  const s={start_s:0,end_s:21,source_bpm:120,target_bpm:120,gain_db:0};
  const segments=[{...s,track_id:'a',end_s:19,loops:[{start_s:10.75,length_s:.25,repeats:8}]},{...s,track_id:'b'}];
  const join={style:'section_eq_v1',duration_bars:8,overlap_s:16,swap_s:8,entry_s:7,attack_s:2,hold_s:7,
    exit_s:9,ramp_s:.12,curve:'qsin',mid_s:8.5,high_s:7.5,band_s:.35};
  const timeline=overrides=>mixTimeline({segments,duration:26,transitions:[{...join,...overrides}]},tracks);
  const clips=timeline();
  const frame=t=>deckFrame(clips,transitions(clips),t).decks;
  const [a,b]=frame(13);
  assert.ok(Math.abs(a.level**2+b.level**2-1)<1e-9);
  assert.deepEqual(a.bands,[0,1,0]);
  assert.deepEqual(b.bands,[0,0,1]);
  assert.equal(frame(12.8)[0].visit.repeat,8);
  assert.equal(frame(13)[0].visit,undefined);
  for(const bad of [{curve:'foo'},{mid_s:-1},{band_s:0},{high_s:16}])assert.equal(timeline(bad),null);
});

test('single auditions retry independently for each comparison without resending the trio',async t=>{
 const prior=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
 const store=new Map();
 Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{
   getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)
 }});
 t.after(()=>prior?Object.defineProperty(globalThis,'sessionStorage',prior):delete globalThis.sessionStorage);
 const cloud={manifest:{releaseId:'release'},user:{id:'listener'}};
 const calls=[];
 const send=async(path,body)=>{calls.push(body);throw Error('offline');};
 const submit=(id,i)=>assert.rejects(submitPair(cloud,tracks.slice(0,2),send,[presets[i].settings],id),/offline/);
 await submit('first',12);
 await submit('second',12);
 await submit('first',13);
 await submit('first',12);
 assert.equal(calls[0].auditionOf,'first');
 assert.deepEqual(calls[0].recipes,[presets[12].settings]);
 assert.deepEqual(calls[0],calls[3]);
 assert.equal(new Set(calls.map(c=>c.idempotencyKey)).size,3);
});
