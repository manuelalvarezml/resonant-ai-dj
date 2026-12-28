import {test} from 'node:test';
import assert from 'node:assert/strict';
import {activeSection,beatMarkers,deckFrame,mixTimeline,sectionSpans,transitions} from '../src/mix-timeline.js';
import {peakWindow} from '../src/mix-waveform.js';
import {auditionStart,automationBars,currentLoop,techniques} from '../src/mix-editor.js';
import {submitMixEdit} from '../src/playlist-mixes.js';

const tracks=['a','b','c'].map(id=>({id,title:id,duration:140,features:{algorithms:[
  {algorithm_id:'rhythm',values:{bpm:120,beats_s:[11,12,13,14,15,16,17],downbeats_s:[12,14,16]}}
]}}));
const join={style:'section_eq_v1',duration_bars:8,overlap_s:16,swap_s:4,hold_s:12,ramp_s:.12,attack_s:.04};
const plain=()=>({duration:268,transitions:[join,join],segments:tracks.map(t=>({
  track_id:t.id,start_s:10,end_s:110,target_bpm:120,source_bpm:120,gain_db:-3
}))});

test('incoming repeats revisit beats, waveform peaks and section cues on a forward-moving clock',()=>{
  const plan=plain();
  plan.segments[1].loops=[{start_s:12,length_s:4,repeats:2}];
  plan.duration+=8;
  const clips=mixTimeline(plan,tracks), middle=clips[1], joins=transitions(clips);
  assert.deepEqual(joins.map(j=>j.start),[84,176]);
  assert.deepEqual(currentLoop(middle,true,16),{bar:2,bars:2,repeats:2});
  assert.equal(currentLoop(middle,false,16),null);
  assert.deepEqual(beatMarkers(middle).filter(b=>b.bar).map(b=>b.time),[86,88,90,92,94,96,98]);
  const spans=sectionSpans(middle,[{label:'chorus',start:12,end:16}]);
  assert.deepEqual(spans.map(s=>s.seekTime),[86,90,94]);
  assert.equal(activeSection(spans,(94-middle.start)/(middle.end-middle.start),middle.end-middle.start),2);
  for (const [i,time] of [90,94].entries()) {
    const loop=deckFrame(clips,joins,time).decks[1].loop;
    assert.equal(loop.repeat,i+1);
    const {first,end,x}=peakWindow(loop,{frames:1400,fps:10},time,4,400);
    assert.deepEqual([first,end,x(120)],[120,160,5]);
  }
  assert.equal(deckFrame(clips,joins,98).decks[1].loop,undefined);
  assert.equal(deckFrame(clips,joins,87).decks[1].loop,undefined);
});

test('loops on both sides of a middle track preserve absolute source coordinates under stretch',()=>{
  const plan=plain(), middle=plan.segments[1];
  middle.source_bpm=125;
  middle.end_s=106;
  middle.loops=[
    {start_s:10,length_s:1.92,repeats:1},
    {start_s:90.64,length_s:7.68,repeats:3}
  ];
  plan.duration+=26;
  const clips=mixTimeline(plan,tracks);
  assert.deepEqual(clips.map(c=>[c.start,c.end]),[[0,100],[84,210],[194,294]]);
  assert.deepEqual(currentLoop(clips[1],true,16),{bar:1,bars:1,repeats:1});
  assert.deepEqual(currentLoop(clips[1],false,16),{bar:1,bars:4,repeats:3});
  assert.deepEqual(clips[1].pieces.filter(p=>p.repeat).map(p=>p.start),[86,178,186,194]);
  assert.equal(auditionStart(clips[0],transitions(clips)[0]),80);
  assert.equal(auditionStart(clips[1],transitions(clips)[1]),166);
});

test('invalid repeat counts, overlapping windows and stale plans cannot drive the decks',()=>{
  const plan=plain(), middle=plan.segments[1], loop={start_s:14,length_s:4,repeats:1};
  for(const bad of [{repeats:0},{repeats:9},{repeats:1.5},{length_s:-2},{start_s:8},{start_s:109}]) {
    middle.loops=[{...loop,...bad}];
    assert.equal(mixTimeline(plan,tracks),null);
  }
  middle.loops=[loop];
  assert.equal(mixTimeline(plan,tracks),null);
  middle.loops=[loop,{...loop,start_s:16}];
  plan.duration+=8;
  assert.equal(mixTimeline(plan,tracks),null);
});

test('techniques use actual automation and source sections even outside the rendered excerpt',()=>{
  assert.deepEqual(automationBars(join),{bars:8,swap:2,hold:4,fade:2});
  const [left,right]=mixTimeline(plain(),tracks);
  left.sourceSections=[{label:'start',start:0},{label:'break',start:70},{label:'end',start:138}];
  right.sourceSections=[{label:'solo',start:1},{label:'verse',start:10}];
  const examples=techniques(left,right,join);
  assert.equal(examples.length,7);
  assert.deepEqual(examples.map(([,example])=>example),[
    'Loop the first 4 bars of the incoming track once.',
    'Remove the loop.',
    'Start the blend at the last break of the outgoing track.',
    'Start the incoming track at its first solo.',
    'Blend over 16 bars.',
    'Swap the bass after 4 bars.',
    'Fade out over the last 1 bar.'
  ]);
});

test('failed acknowledgements can resume privately without repeating a request under a new key',async t=>{
  const calls=[], store=new Map();
  const cloud={manifest:{releaseId:'release'},user:{id:'owner'}};
  const before=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{
    getItem:key=>store.get(key),setItem:(key,value)=>store.set(key,value),removeItem:key=>store.delete(key)
  }});
  t.after(()=>{
    if(before)Object.defineProperty(globalThis,'sessionStorage',before);
    else delete globalThis.sessionStorage;
  });
  const input={parentId:'job',transition:2,prompt:'  Swap the bass after 4 bars.  '};
  async function send(path,body){
    assert.equal(path,'/api/mixes');
    calls.push(body);
    if(calls.length<3)throw new TypeError('No connection');
    return {id:'child'};
  }
  await assert.rejects(submitMixEdit({...input,prompt:'  '},cloud,send),/describe/);
  await assert.rejects(submitMixEdit(input,cloud,send),/same prompt/);
  await assert.rejects(submitMixEdit({...input,transition:1},cloud,send),/same prompt/);
  assert.equal(store.size,2);
  assert.ok(!JSON.stringify([...store]).includes('bass'));
  assert.deepEqual(await submitMixEdit(input,cloud,send),{id:'child'});
  assert.equal(store.size,1);
  assert.equal(calls.length,3);
  assert.deepEqual(calls[0],calls[2]);
  assert.notEqual(calls[0].idempotencyKey,calls[1].idempotencyKey);
  assert.deepEqual(calls[0],{...input,prompt:input.prompt.trim(),releaseId:'release',idempotencyKey:calls[0].idempotencyKey});
});
