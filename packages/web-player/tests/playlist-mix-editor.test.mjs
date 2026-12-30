import {test} from 'node:test';
import assert from 'node:assert/strict';
import {activeSection,beatMarkers,sourceTime,deckFrame,mixTimeline,sectionSpans,transitions} from '../src/mix-timeline.js';
import {peakWindow} from '../src/mix-waveform.js';
import {auditionStart,automationBars,currentLoop,techniques,resolveEdit} from '../src/mix-editor.js';
import {submitMixEdit} from '../src/playlist-mixes.js';

const tracks=['a','b','c'].map(id=>({id,title:id,duration:140,features:{algorithms:[
  {algorithm_id:'rhythm',values:{bpm:120,beats_s:[11,12,13,14,15,16,17],downbeats_s:[12,14,16]}}
]}}));
const join={style:'section_eq_v1',duration_bars:8,overlap_s:16,swap_s:4,hold_s:12,ramp_s:.12,attack_s:.04};
const plain=()=>({duration:268,transitions:[join,join],segments:tracks.map(t=>({
  track_id:t.id,start_s:10,end_s:110,target_bpm:120,source_bpm:120,gain_db:-3
}))});

test('incoming repeats revisit one source waveform and one set of section cues',()=>{
  const plan=plain();
  plan.segments[1].loops=[{start_s:12,length_s:4,repeats:2}];
  plan.duration+=8;
  const clips=mixTimeline(plan,tracks), middle=clips[1], joins=transitions(clips);
  assert.deepEqual(joins.map(j=>j.start),[84,176]);
  assert.deepEqual(currentLoop(middle,true,16),{bar:2,bars:2,repeats:2});
  assert.equal(currentLoop(middle,false,16),null);
  assert.deepEqual(beatMarkers(middle).filter(b=>b.bar).map(b=>b.time),[86,88,90]);
  const spans=sectionSpans(middle,[{label:'chorus',start:12,end:16}]);
  assert.deepEqual(spans.map(s=>s.seekTime),[86]);
  assert.equal(activeSection(spans,deckFrame(clips,joins,94).decks[1].position,100),0);
  assert.equal(sourceTime(middle,98),90);
  assert.equal(sectionSpans(middle,[{start:16,end:24,label:'verse'}])[0].seekTime,98);
  for (const [i,time] of [90,94].entries()) {
    const loop=deckFrame(clips,joins,time).decks[1].loop;
    assert.equal(loop.repeat,i+1);
    assert.equal(sourceTime(middle,time),86);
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
  const input={parentId:'job',transition:2,prompt:'  Swap the bass after 4 bars.  ',originalPrompt:'  My wording\nfor this handoff.  '};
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
  assert.doesNotMatch(JSON.stringify([...store]),/bass|My wording/);
  assert.deepEqual(await submitMixEdit(input,cloud,send),{id:'child'});
  assert.equal(store.size,1);
  assert.equal(calls.length,3);
  assert.deepEqual(calls[0],calls[2]);
  assert.notEqual(calls[0].idempotencyKey,calls[1].idempotencyKey);
  assert.deepEqual(calls[0],{...input,prompt:input.prompt.trim(),releaseId:'release',idempotencyKey:calls[0].idempotencyKey});
});

function numberedTracks() {
  return ['Other','Before','Native House Dance','Next'].map((title,index)=>{
    const track={title,artist:index===2?'Clint':'Artist',features:{algorithms:[
      {algorithm_id:'rhythm',values:{downbeats_s:Array.from({length:100},(_,i)=>i*2)}}
    ]}};
    const clip={track,index,cue:8,rate:1,sourceBpm:120,start:0,end:144};
    clip.sourceSections=Array.from({length:19},(_,i)=>({start:i*8,end:i*8+8,label:i%2?'verse':'chorus'}));
    clip.sections=sectionSpans(clip,clip.sourceSections);
    return clip;
  });
}

test('transition, block and song numbers follow rendered order and original label occurrence',()=>{
  const clips=numberedTracks();
  for(const name of ['native house dance','Clint','track 3','first song','1st song of the transition']){
    const edit=resolveEdit('change transition 3 for it to start on the 2nd downbeat of the block 15 of '+name,1,clips);
    assert.equal(edit.transition,3);
    assert.equal(edit.prompt,'Start the blend on the outgoing track at bar 2 of verse occurrence 8.');
  }
  assert.equal(resolveEdit('Start transition 2 on block 1 of the second song',3,clips).prompt,
    'Start the incoming track at bar 1 of verse occurrence 1.');
  assert.match(resolveEdit('Loop block 1 of the 2nd track',2,clips).prompt,/incoming track$/);
  assert.deepEqual(resolveEdit('Blend over 16 bars.',1,clips),{transition:1,prompt:'Blend over 16 bars.'});
});

test('numbered cues reject ambiguous or invalid references before creating a job',()=>{
  const clips=numberedTracks();
  for(const text of ['transition 0','transition 4','transition 1 and transition 2','block 1 of Artist',
    'block 0 of outgoing','block 25 of incoming','block 1 of Native House Dance','block 1 of track 4',
    'block 2','5th downbeat of block 1 of first song','block 1 of first song and block 2 of second song']) {
    assert.throws(()=>resolveEdit(text,1,clips),Error,text);
  }
});

test('a repeat never changes later numbered source cues',()=>{
  const clips=numberedTracks();
  const clip=clips[2];
  clip.pieces=[{start:0,end:8,cue:8,rate:1},{start:8,end:12,cue:12,rate:1,repeat:1}];
  clip.sections=sectionSpans(clip,clip.sourceSections);
  assert.match(resolveEdit('Start at the second downbeat of block 2 of Clint',3,clips).prompt,/bar 2 of chorus occurrence 2/);
});

test('whole-section replacement preserves cue numbers, duration, incoming time and waveform geometry',()=>{
  const plan=plain();
  const sections=Array.from({length:17},(_,i)=>({
    start:i<13?10+i*84/13:94+(i-13)*4,end:i<13?10+(i+1)*84/13:98+(i-13)*4,label:'verse'
  }));
  const before=sectionSpans(mixTimeline(plan,tracks)[0],sections);
  plan.segments[0].loops=[{start_s:94,length_s:8,repeats:1,exit:true,first_section:14,last_section:15}];
  const clips=mixTimeline(plan,tracks),left=clips[0],joins=transitions(clips);
  assert.deepEqual(joins.map(j=>j.start),[84,168]);
  assert.equal(auditionStart(left,joins[0]),80);
  const after=sectionSpans(left,sections);
  assert.deepEqual(after.map(s=>[s.left,s.right]),before.map(s=>[s.left,s.right]));
  assert.deepEqual(after.slice(-4).map(s=>s.seekTime),[84,88,null,null]);
  assert.deepEqual([84,88,92,96].map(t=>activeSection(after,deckFrame(clips,joins,t).decks[0].position,100)+1),
    [14,15,14,15]);
  assert.equal(sourceTime(left,92),84);
  assert.equal(sourceTime(left,100),92);
  assert.equal(sourceTime(clips[1],92),92);
  assert.equal(deckFrame(clips,joins,92).decks[0].visit.repeat,1);
  assert.equal(deckFrame(clips,joins,100).decks[0].state,'Cued');
  assert.deepEqual(currentLoop(left,false,16),{first:14,last:15,exit:true,repeats:1});
});

test('adjacent section and block requests reach the worker as ranges, never as bar cues',()=>{
  const text='For transition 3, instead of sections 7 and 8 of outgoing track, repeat sections 5 and 6.';
  assert.deepEqual(resolveEdit(text,1,numberedTracks()),{transition:3,prompt:text});
  const explicit=text+' Cue out at the end of section 6 after the second pass.';
  assert.deepEqual(resolveEdit(explicit,1,numberedTracks()),{transition:3,prompt:explicit});
  assert.equal(resolveEdit('Loop section 14 of first song',3,numberedTracks()).prompt,'Loop section 14 of outgoing track');
  assert.throws(()=>resolveEdit('Loop blocks 1 and 2',1,numberedTracks()),/one song/);
});
