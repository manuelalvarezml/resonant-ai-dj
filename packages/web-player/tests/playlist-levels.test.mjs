import test from 'node:test';
import assert from 'node:assert/strict';
import {trackLevelsHTML,loadLevels,levelAt,traceLevels,deckReading} from '../src/track-levels.js';
import {featureDetails} from '../src/features.js';
import {mixTimeline,timeAt} from '../src/mix-timeline.js';

const track={id:'one',fileHash:'a'.repeat(64),duration:10,status:'ready',
  features:{algorithms:[{algorithm_id:'loudness',status:'passed',values:{
    integrated_lufs:-11.4,loudness_range_lu:5.2,true_peak_dbtp:.6}}]}};
const data=Uint8Array.from({length:200},(_,i)=>i%2?176:160);

test('details distinguish integrated loudness, variation and true peak and never invent a silent track',()=>{
 const html=trackLevelsHTML(track);
 assert.match(html,/Integrated.*−11\.4 .*LUFS/);
 assert.match(html,/Range.*5\.2 .*LU/);
 assert.match(html,/True peak.*0\.6 .*dBTP/);
 assert.match(featureDetails(track),/Integrated loudness.*-11.4 LUFS.*Loudness range.*5.2 LU.*True peak.*0.6 dBTP/);
 const bad=structuredClone(track);
 bad.features.algorithms[0].status='failed';
 assert.equal(trackLevelsHTML(bad),'');
 assert.equal(trackLevelsHTML({}),'');
});

test('source readings use completed windows and keep silence distinct from unavailable samples',()=>{
 assert.equal(levelAt(data,.3999),null);
 assert.equal(levelAt(data,.4),-20);
 assert.equal(levelAt(data,2.9,true),null);
 assert.equal(levelAt(data,3,true),-12);
 assert.equal(levelAt(data,10,true),-12);
 assert.equal(levelAt(data,10.1),null);
 const frames=data.slice();
 frames[6]=0;
 frames[8]=255;
 assert.equal(levelAt(frames,.4),-Infinity);
 assert.equal(levelAt(frames,.5),null);
 assert.doesNotMatch(traceLevels(frames,false),/NaN|Infinity/);
 assert.equal(traceLevels(frames,false).split('M').length,3);
});

test('only matching complete meters are reused, with session and library isolation',async()=>{
 let count=0;
 const payload={version:1,frames:Buffer.from(data).toString('base64')};
 const t={scope:'owner:personal',async fetchJSON(path){
  count++;
  assert.equal(path,'/api/mixes?view=levels&trackId=one');
  return payload;
 }};
 assert.equal(await loadLevels({...track,status:'analyzing'},t),null);
 assert.deepEqual(await Promise.all([loadLevels(track,t),loadLevels(track,t)]),[data,data]);
 assert.equal(count,1);
 t.scope='owner:default';
 assert.deepEqual(await loadLevels(track,t),data);
 assert.equal(count,2);
 const other={...t};
 const saved=payload.frames;
 for(const value of [null,'!','AAAA',saved.slice(0,8)]) {
   payload.frames=value;
   assert.equal(await loadLevels(track,other),null);
 }
 payload.frames=saved;
 assert.deepEqual(await loadLevels(track,other),data);
 assert.equal(await loadLevels(track,{fetchJSON(){throw Error();}}),null);
});

test('pre-trim level follows seeks, repeated visits and tempo ramps with a labeled global fallback',()=>{
 const frames=Uint8Array.from({length:2000},(_,i)=>120+Math.floor(i/20));
 const first={track_id:'one',start_s:10,end_s:50,target_bpm:120,source_bpm:120,gain_db:-7,
  loops:[{start_s:16,length_s:2,repeats:2}]};
 const second={...first,track_id:'two',loops:undefined};
 const timeline={segments:[first,second],transitions:[{style:'clean_handoff_v1'}],duration:84};
 const tracks=[track,{...track,id:'two'}];
 const [clip]=mixTimeline(timeline,tracks);
 assert.deepEqual(deckReading(clip,null,4),{label:'Track',value:-11.4});
 assert.equal(deckReading(clip,frames,-1).value,null);
 assert.equal(deckReading(clip,frames,clip.end).value,null);
 for(const time of [6.5,8.5,10.5,6.5])
   assert.deepEqual(deckReading(clip,frames,time),{label:'400 ms',value:levelAt(frames,16.5)});
 const ramp={first:12,last:40,rate:1.06,offset:2,duration:56/2.06};
 const gliding={...clip,source:undefined,pieces:undefined,ramp};
 assert.equal(deckReading(gliding,frames,timeAt(gliding,39.3)).value,levelAt(frames,39.3));
});
