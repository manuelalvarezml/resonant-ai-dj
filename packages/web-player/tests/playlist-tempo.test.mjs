import assert from 'node:assert/strict';
import test from 'node:test';
import {beatMarkers,deckFrame,mixTimeline,sectionSpans,sectionStrip,sourceAt,sourceTime,tempoAt,timeAt,transitions} from '../src/mix-timeline.js';
import {peakWindow} from '../src/mix-waveform.js';
import {automationBars,currentLoop} from '../src/mix-editor.js';

const ramp={start_s:19,end_s:79,source_bpm:120,target_bpm:126};
function fixture() {
  const segments=[114,120,126].map((source_bpm,i)=>({
    source_bpm,target_bpm:i===1?114:source_bpm,start_s:0,end_s:100,track_id:String(i),gain_db:-3
  }));
  segments[1].tempo_ramp={...ramp};
  const transitions=[114,126].map(bpm=>{
    const span=Math.ceil(8*240*44100/bpm)/44100;
    return {style:'section_eq_v1',duration_bars:8,overlap_s:span,swap_s:span/2,
      hold_s:span*7/8,attack_s:.04,ramp_s:.12};
  });
  const duration=300-transitions[0].overlap_s-transitions[1].overlap_s;
  return {segments,transitions,duration};
}
const tracks=['0','1','2'].map(id=>({id,features:{algorithms:[{algorithm_id:'rhythm',
  values:{beats_s:[19,48.0625,79],downbeats_s:[48.0625]}}]}}));

test('one clock drives tempo, both overlaps, section seeking, peaks and beat ticks',()=>{
  const clips=mixTimeline(fixture(),tracks), joins=transitions(clips), middle=clips[1];
  assert.ok(Math.abs(middle.end-middle.start-100)<1e-8);
  for (const [i,join] of joins.entries()) {
    for (const t of [join.start+.01,join.end-.01]) {
      const decks=deckFrame(clips,joins,t).decks;
      assert.ok(decks.every(d=>Math.abs(d.tempo-[114,126][i])<1e-8));
    }
  }
  const half=middle.start+50;
  assert.equal(tempoAt(middle,half).tempo,120);
  assert.ok(Math.abs(sourceAt(middle,half)-48.0625)<1e-8);
  for(let t=middle.start;t<middle.end;t+=.125) {
    assert.ok(Math.abs(timeAt(middle,sourceAt(middle,t))-t)<1e-8);
  }
  const [section]=sectionSpans(middle,[{start:48.0625,end:100,label:'verse'}]);
  assert.equal(section.seekTime,half);
  assert.ok(Math.abs(section.left-.5)<1e-8);
  const strip=sectionStrip({...middle,track:{...middle.track,duration:120},
    sourceSections:[{start:48.0625,end:100,label:'verse'}],sections:[section]});
  assert.equal(strip.blocks[0].left,48.0625/120);
  assert.ok(Math.abs(strip.position(half)-strip.blocks[0].left)<1e-8);
  assert.deepEqual(beatMarkers(middle)[1],{time:half,bar:true});
  const peaks=peakWindow(middle,{fps:200,frames:20000},half-4,8,600);
  assert.ok(Math.abs(peaks.x(9612)-300)<1e-7);
});

test('entry and exit loops on a changing deck repeat at their own tempos',()=>{
  const plan=fixture(), middle=plan.segments[1];
  middle.loops=[{start_s:2,length_s:2,repeats:1},{start_s:86,length_s:2,repeats:2}];
  const span=rate=>Math.round(2/rate*44100)/44100;
  plan.duration+=span(.95)+2*span(1.05);
  const clips=mixTimeline(plan,tracks), bridge=clips[1];
  const [visit,exit]=bridge.regions;
  assert.ok(Math.abs(sourceTime(bridge,exit.mixStart+span(1.05)+.1)-exit.start-.1)<1/44100);
  assert.equal(tempoAt(bridge,visit.mixStart+span(.95)).tempo,114);
  assert.equal(tempoAt(bridge,exit.mixStart+span(1.05)).tempo,126);
  assert.deepEqual(currentLoop(bridge,false,plan.transitions[1].overlap_s),{bars:1,bar:2,repeats:2});
  assert.ok(Math.abs(sectionSpans(bridge,[{start:48.0625,end:80,label:'verse'}])[0].seekTime-
    (bridge.start+50+span(.95)))<1/44100);
});

test('reject incomplete and out-of-range ramp clocks',()=>{
  for (const invalid of [{start_s:90},{end_s:150},{target_bpm:140},{source_bpm:null}]) {
    const plan=fixture();
    Object.assign(plan.segments[1].tempo_ramp,invalid);
    assert.equal(mixTimeline(plan,tracks),null);
  }
});

test('the fallback fade ends at the audible switch inside the longer cue window',()=>{
  const join={duration_bars:16,overlap_s:32,swap_s:16,hold_s:15,exit_s:17};
  assert.deepEqual(automationBars(join),{bars:16,swap:8,hold:0,fade:1});
});
