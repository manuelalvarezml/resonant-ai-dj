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
