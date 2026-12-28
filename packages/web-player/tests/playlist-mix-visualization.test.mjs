import {deckFacts} from '../src/mix-visualization.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mixTimeline, transitions, deckFrame} from '../src/mix-timeline.js';

const tracks = ['a','b','c'].map(id=>({id,features:{algorithms:[{algorithm_id:'rhythm',
  values:{bpm:120,downbeats_s:Array.from({length:50},(_,i)=>i*2)}}]}}));
const plan = {duration:176,segments:tracks.map(({id})=>({track_id:id, start_downbeat_index:2,
  end_downbeat_index:34, target_bpm:120,gain_db:-4})),transitions:[
    {style:'house_eq_v1',duration_bars:8},{style:'clean_handoff_v1',handoff_fade_s:1.5}
  ]};
const clips = mixTimeline(plan,tracks);
const frame = t => deckFrame(clips,transitions(clips),t).decks;

test('timelines map source cues and overlaps to mix time, holding deck assignments across seeks',()=>{
  assert.deepEqual(clips.map(c=>[c.start,c.end,c.cue]),[[0,64,4],[48,112,4],[112,176,4]]);
  assert.deepEqual(frame(30).map(d=>d.state),['Solo','Cued']);
  assert.deepEqual(frame(50).map(d=>d.state),['Out','In']);
  assert.deepEqual(frame(64).map(d=>d.clip.track.id),['c','b']);
  assert.equal(frame(64)[1].position,16/64);
  assert.deepEqual(frame(200).map(d=>d.state),['Ended','Ended']);
  assert.deepEqual(frame(49).map(d=>d.clip.track.id),['a','b']);
});

test('house graph uses linked mid and high, midpoint bass exchange and a capped 3 s bass ramp',()=>{
  assert.deepEqual(frame(52).map(d=>d.bands),[[1,1,1],[0,.5,.5]]);
  assert.deepEqual(frame(55)[0].bands,[.5,1,1]);
  assert.deepEqual(frame(56).map(d=>d.bands),[[0,1,1],[0,1,1]]);
  assert.deepEqual(frame(57)[1].bands,[.5,1,1]);
  assert.deepEqual(frame(60).map(d=>d.level),[.5,1]);
  const pair=[{index:0,start:0,end:64},{index:1,start:32,end:96}];
  assert.equal(deckFrame(pair,transitions(pair),46.5).decks[0].bands[0],.5);
});

test('clean handoffs keep EQ flat and meet at silence with no overlap',()=>{
  for(const [t,levels] of [[111.25,[0,.5]],[112,[0,0]],[112.75,[.5,0]],[114,[1,0]]]){
    assert.deepEqual(frame(t).map(d=>d.level),levels);
    assert.deepEqual(frame(t)[0].bands,[1,1,1]);
  }
  const raw={duration:40,segments:['a','b'].map(track_id=>({track_id,start_s:0,end_s:20,gain_db:0})),
    transitions:[{style:'clean_handoff_v1'}]};
  const pair=mixTimeline(raw,[{id:'a'},tracks[1]]);
  assert.equal(pair[0].tempo,undefined);
  assert.equal(transitions(pair)[0].fade,.5);
});

test('resolve raw and long-span source tempo only with matching plan duration',()=>{
  const adjusted=structuredClone(tracks);
  adjusted[0].features.algorithms[0].values.bpm=121;
  assert.equal(mixTimeline(plan,adjusted)[0].rate,1);
  const raw=mixTimeline({...plan,duration:176+48/120},adjusted);
  assert.equal(raw[0].rate,120/121);
  assert.equal(raw[0].tempo,120);
  assert.equal(mixTimeline({...plan,duration:120},tracks),null);
  assert.equal(mixTimeline(plan,tracks.slice(1)),null);
  assert.equal(mixTimeline(null,tracks),null);
});

test('deck metadata follows the render source BPM and library key',()=>{
  const track={features:{algorithms:[
    {algorithm_id:'key',values:{standard_key:'C major',camelot:'8B'}},
    {algorithm_id:'key_sheetsage2',values:{standard_key:'Bb minor',camelot:'3A'}}
  ]}};
  assert.deepEqual(deckFacts({track,sourceBpm:135.021,rate:129.993/135.021}),
    {key:'3A · Bbm',original:'135.0',adjustment:'−3.72%'});
  track.features.algorithms.pop();
  assert.deepEqual(deckFacts({track,sourceBpm:120,rate:1.025}),
    {key:'8B · C',original:'120.0',adjustment:'+2.50%'});
  assert.deepEqual(deckFacts(clips[0]),{key:'—',original:'120.0',adjustment:'0.00%'});
  assert.deepEqual(deckFacts({track:{},rate:.999999}),{key:'—',original:'—',adjustment:'0.00%'});
});
