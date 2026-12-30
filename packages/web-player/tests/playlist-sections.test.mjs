import test from 'node:test';
import assert from 'node:assert/strict';
import {activeSection, canSeekSection, deckFrame, mixTimeline, sectionSpans, sectionStrip, transitions} from '../src/mix-timeline.js';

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

function display(clip, sections, duration) {
  return sectionStrip({...clip,track:{...clip.track,duration},
    sourceSections:sections,sections:sectionSpans(clip,sections)});
}

test('full strip keeps both unused ends and partial blocks without shifting editor numbers',()=>{
  const strip=display(clips[0],[
    {label:'intro',start:0,end:8},
    {label:'intro',start:8,end:10.5},
    {label:'verse',start:10.5,end:90},
    {label:'chorus',start:90,end:115},
    {label:'outro',start:115,end:120}
  ],120);
  assert.deepEqual(strip.blocks.map(s=>s.number),[undefined,1,2,3,undefined]);
  assert.deepEqual(strip.blocks.map(s=>s.seekTime),[null,0,.5,80,null]);
  assert.deepEqual(strip.blocks.map(s=>s.width),[0,.2,1,.8,0]);
  assert.equal(strip.blocks[1].offset,.8);
  assert.equal(strip.blocks[1].left,8/120);
  assert.equal(strip.blocks.at(-1).right,1);
  assert.equal(strip.position(0),10/120);
  assert.equal(strip.position(100),110/120);
});

test('a single section can contain both cuts, including with no catalog duration',()=>{
  const {blocks,duration}=display(clips[0],[{start:0,end:200,label:'verse'}]);
  assert.equal(duration,200);
  assert.equal(blocks[0].offset,.05);
  assert.equal(blocks[0].width,.5);
  assert.equal(blocks[0].seekTime,0);
});

test('delayed entries and early fades leave the silent parts gray',()=>{
  const t={...plan.transitions[0],style:'section_free_v1',entry_s:15,exit_s:17,hold_s:15};
  const [left,right]=mixTimeline({...plan,transitions:[t]},tracks);
  const all=[{start:0,end:140,label:'verse'}];
  const outgoing=display(left,all,140).blocks[0];
  const incoming=display(right,all,140).blocks[0];
  assert.equal(outgoing.width,85/140);
  assert.equal(incoming.seekTime,83);
  assert.equal(incoming.offset,(10+15*120/126)/140);
  assert.equal(canSeekSection(incoming,82),false);
  assert.equal(canSeekSection(incoming,84),true);
});

test('a loop exit stays fixed on the complete track and grays out the removed tail',()=>{
  const segments=structuredClone(plan.segments);
  segments[0].loops=[{start_s:94,length_s:8,repeats:1,exit:true,first_section:2,last_section:2}];
  const [left]=mixTimeline({...plan,segments},tracks);
  const strip=display(left,[
    {start:0,end:10,label:'intro'},{start:10,end:94,label:'verse'},
    {start:94,end:102,label:'chorus'},{start:102,end:110,label:'outro'},
    {start:110,end:125,label:'end'}
  ],125);
  assert.deepEqual(strip.regions,[{left:94/125,right:102/125}]);
  assert.deepEqual(strip.blocks.map(b=>b.width),[0,1,1,0,0]);
  assert.deepEqual(strip.blocks.map(b=>b.seekTime),[null,0,84,null,null]);
  assert.deepEqual(strip.blocks.map(b=>b.number),[undefined,1,2,3,undefined]);
});
