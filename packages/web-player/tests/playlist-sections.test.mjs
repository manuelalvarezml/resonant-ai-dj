import test from 'node:test';
import assert from 'node:assert/strict';
import {activeSection, canSeekSection, deckFrame, mixTimeline, sectionSpans, transitions} from '../src/mix-timeline.js';

const plan = {duration:168,segments:[120,126].map((bpm,i)=>({
  track_id:String(i),gain_db:-3,start_s:10,end_s:10+100*120/bpm,source_bpm:bpm,target_bpm:120
})),transitions:[{style:'section_eq_v1',duration_bars:16,overlap_s:32,swap_s:16,hold_s:28,attack_s:.04,ramp_s:.12}]};
const tracks = [{id:'0'},{id:'1'}];
const clips = mixTimeline(plan,tracks);
test('explicit tempo and source cuts map sections onto each rendered deck',()=>{
  assert.equal(clips[1].start,68);
  assert.equal(clips[1].rate,120/126);
  const spans=sectionSpans(clips[1],[
    {label:'start',start:0,end:1},{label:'intro',start:1,end:10+50*120/126},
    {label:'verse',start:10+50*120/126,end:130},{label:'end',start:130,end:134}
  ]);
  assert.deepEqual(spans.map(s=>s.label),['intro','verse']);
  assert.equal(spans[0].left,0);
  assert.ok(Math.abs(spans[1].left-.5)<1e-10);
  assert.equal(spans[1].right,1);
});

test('bass swaps on bar eight, both decks hold until bar fourteen, fade takes two bars',()=>{
  const at=t=>deckFrame(clips,transitions(clips),68+t).decks;
  assert.deepEqual(at(1).map(d=>d.bands),[[1,1,1],[0,1,1]]);
  assert.deepEqual(at(17).map(d=>d.bands),[[0,1,1],[1,1,1]]);
  assert.deepEqual(at(28).map(d=>d.level),[1,1]);
  assert.deepEqual(at(30).map(d=>d.level),[.5,1]);
  assert.equal(at(32)[0].level,0);
  assert.equal(mixTimeline({...plan,transitions:[{...plan.transitions[0],hold_s:41}]},tracks),null);
});

test('section jumps use the first included instant, mix offset and render tempo',()=>{
  const incoming = clips[1];
  const spans = sectionSpans(incoming, [
    {label:'intro',start:0,end:10},
    {label:'verse',start:10,end:24},
    {label:'chorus',start:24,end:44},
    {label:'verse',start:44,end:120},
    {label:'outro',start:120,end:121}
  ]);
  assert.deepEqual(spans.map(s=>s.label), ['verse','chorus','verse']);
  for (const [i,source] of [10,24,44].entries()) {
    const target = spans[i].seekTime;
    assert.ok(Math.abs(target-(68+(source-10)*126/120)) < 1e-9);
    const deck = deckFrame(clips,transitions(clips),target).decks[1];
    assert.ok(Math.abs(deck.position-spans[i].left) < 1e-9);
    assert.equal(activeSection(spans,deck.position,incoming.end-incoming.start),i);
    assert.ok(canSeekSection(spans[i],plan.duration));
  }
  const [partial] = sectionSpans(incoming,[{label:'intro',start:0,end:12}]);
  assert.equal(partial.seekTime,68);
});

test('time zero, repeated labels and unused cues remain distinct as a mix grows',()=>{
  const spans = sectionSpans(clips[0], [
    {label:'intro',start:0,end:23},
    {label:'chorus',start:23,end:43,used:false},
    {label:'chorus',start:43,end:54},
    {label:'invalid',start:null,end:20}
  ]);
  assert.deepEqual(spans.map(s=>s.seekTime), [0,null,33]);
  assert.deepEqual(spans.map(s=>canSeekSection(s,33)), [true,false,false]);
  assert.deepEqual(spans.map(s=>canSeekSection(s,34)), [true,false,true]);
  assert.equal(canSeekSection(spans[0],0),false);
  assert.equal(canSeekSection({},168),false);
});

test('the active label changes on the boundary sample, including after a backward seek',()=>{
  const spans = [{left:0,right:.5},{left:.5,right:1}];
  assert.equal(activeSection(spans,1,10),1);
  assert.equal(activeSection(spans,.5-Number.EPSILON,10),1);
  assert.equal(activeSection(spans,.5-1/441000,10),0);
  assert.equal(activeSection([],0,10),-1);
});
