import test from 'node:test';
import assert from 'node:assert/strict';
import {deckFrame, mixTimeline, sectionSpans, transitions} from '../src/mix-timeline.js';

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
