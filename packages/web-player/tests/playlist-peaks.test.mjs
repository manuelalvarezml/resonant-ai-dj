import test from 'node:test';
import assert from 'node:assert/strict';
import {decodePeaks,peakWindow,displayPeaks} from '../src/mix-waveform.js';
import {beatMarkers} from '../src/mix-timeline.js';

const hash='ab'.repeat(32);
function fixture() {
  const bytes=new Uint8Array(44+3*441);
  bytes.set([82,80,75,49]);
  bytes.fill(0xab,4,36);
  const view=new DataView(bytes.buffer);
  view.setUint32(36,44100,true);
  view.setInt32(40,1105,true);
  bytes.set([180,120,80],44+3*220);
  return bytes.buffer;
}

test('the detailed waveform keeps signed sample peaks, RMS and calibrated grid offsets',()=>{
  const data=decodePeaks(fixture(),hash);
  assert.equal(data.fps,441);
  assert.equal(data.frames,441);
  assert.deepEqual([...data.bytes.slice(660,663)],[180,120,80]);
  assert.equal(data.gridOffset,1105/44100);
  assert.throws(()=>decodePeaks(fixture(), 'ff'.repeat(32)));
  assert.throws(()=>decodePeaks(fixture().slice(0,-1),hash));
  assert.throws(()=>decodePeaks(fixture().slice(0,34),hash));
  const broken=fixture();
  new Uint8Array(broken)[0]=1;
  assert.throws(()=>decodePeaks(broken,hash));
});

test('a transient stays at the shared playhead under different cue points, tempi and zoom',()=>{
  const data=decodePeaks(fixture(),hash);
  for(const span of [1.5,3,6,12,24,48,96,192]){
    for(const rate of [.95,1,1.06]){
      const start=10-.25/rate,clip={start,end:11,cue:.25,rate};
      const win=peakWindow(clip,data,10-span/2,span,1200);
      assert(Math.abs(win.x(220)-600)<1e-8);
      const view=displayPeaks(clip,data,10-span/2,span,1200);
      const peak=view.bytes.indexOf(180)/3;
      assert.ok(peak>=view.first && peak<view.end);
      assert.ok(Math.abs(view.x(peak)-600)<.5);
      assert.equal(win.first,110);
      assert.equal(win.end,441);
      const moved=peakWindow(clip,data,10.025-span/2,span,1200);
      assert(Math.abs(moved.x(220)-(600-1200*.025/span))<1e-8);
    }
  }
});

test('a calibrated beat marker moves independently from the raw peak and the render cue',()=>{
  const clip={track:{features:{algorithms:[{algorithm_id:'rhythm',values:{beats_s:[.5]}}]}},
    start:0,end:1,cue:0,rate:1};
  const data=decodePeaks(fixture(),hash);
  const [marker]=beatMarkers(clip,data.gridOffset);
  assert.equal(marker.time,.5+1105/44100);
  assert.equal(peakWindow(clip,data,0,1,800).x(220),400);
});

test('wide zoom preserves both peak polarities and RMS within the clip',()=>{
  const data={frames:6,fps:1,bytes:new Uint8Array([
    255,255,255, 95,10,30, 10,90,40, 12,22,10, 15,84,20, 255,255,255
  ])};
  const clip={start:10,end:14,cue:1,rate:1};
  const view=displayPeaks(clip,data,0,24,4);
  assert.deepEqual([...view.bytes],[95,90,29,15,84,20]);
  assert.equal(view.x(0),11.5/6);
  assert.equal(view.x(1),13.5/6);
  const empty=displayPeaks(clip,data,40,192,4);
  assert.ok(empty.first>=empty.end);
});
