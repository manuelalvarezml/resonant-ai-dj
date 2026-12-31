import {sourceAt,timeAt} from './mix-timeline.js';

// RPK1: magic, source SHA-256, stereo sample count, grid correction (samples),
// then one unsigned positive peak, negative magnitude and RMS per 100 frames.
const rate = 44100, hop = 100, header = 44;
export function decodePeaks(buffer, sourceHash) {
  if (buffer.byteLength < header) throw Error('Missing waveform header');
  const view = new DataView(buffer);
  const hash = Array.from(new Uint8Array(buffer,4,32), b=>b.toString(16).padStart(2,'0')).join('');
  const samples = view.getUint32(36,true), correction = view.getInt32(40,true);
  const frames = Math.ceil(samples/hop);
  if (view.getUint32(0)!==0x52504b31 || hash!==sourceHash || !samples ||
      Math.abs(correction)>rate || buffer.byteLength!==header+3*frames) {
    throw Error('Waveform does not match this source');
  }
  return {bytes:new Uint8Array(buffer,header),frames,fps:rate/hop,gridOffset:correction/rate};
}

export async function loadPeaks(hash, hosted, signal) {
  if (!/^[a-f0-9]{64}$/.test(hash)) return;
  if(hosted?.library&&!hosted.legacy&&!hosted.manifest.peaks)return;
  const url = hosted ? (hosted.basePath??'/library/')+'peaks/v1/'+hash+'.bin' : '/api/web/peaks/'+hash;
  try {
    const response = await fetch(url,{signal,credentials:'same-origin'});
    if (response.ok && !signal.aborted) return decodePeaks(await response.arrayBuffer(),hash);
  } catch { /* Playback and measured beat ticks remain usable without peaks. */ }
}

// The renderer cuts at cue, then stretches at source seconds per mix second.
// Never quantize a peak to a grid tick: any phase difference must stay visible.
export function peakWindow(clip, data, left, span, width) {
  const origin = sourceAt(clip,left)*data.fps;
  const count = sourceAt(clip,left+span)*data.fps-origin;
  const first = Math.max(0,Math.floor(clip.cue*data.fps),Math.floor(origin)-1);
  const limit = sourceAt(clip,clip.end)*data.fps;
  const end = Math.min(data.frames,Math.ceil(limit),Math.ceil(origin+count)+1);
  const x = clip.ramp ? i=>(timeAt(clip,(i+.5)/data.fps)-left)*width/span :
    i=>(i+.5-origin)*width/count;
  return {first,end,x};
}

// At wide zoom, bound the path to a few points per pixel. Keep short
// attacks of either polarity even when many source frames share a pixel.
export function displayPeaks(clip, data, left, span, width) {
  const {first,end,x}=peakWindow(clip,data,left,span,width);
  const step=Math.floor(span*clip.rate*data.fps/(2*width));
  if (step<2 || first>=end) return {first,end,x,bytes:data.bytes};
  const count=Math.ceil((end-first)/step);
  const bytes=new Uint8Array(3*count);
  for (let i=0;i<count;i++) {
    const start=first+i*step, stop=Math.min(end,start+step);
    let high=0,low=0,energy=0;
    for (let j=start;j<stop;j++) {
      high=Math.max(high,data.bytes[j*3]);
      low=Math.max(low,data.bytes[j*3+1]);
      energy+=data.bytes[j*3+2]**2;
    }
    bytes[i*3]=high;
    bytes[i*3+1]=low;
    bytes[i*3+2]=Math.round(Math.sqrt(energy/(stop-start)));
  }
  function center(i) {
    const start=first+i*step;
    return x((start+Math.min(start+step,end)-1)/2);
  }
  return {first:0,end:count,bytes,x:center};
}

// Trace both polarities independently. The darker core shows sustained
// energy. Only the outer edge represents the signed extrema.
function trace(ctx, clip, data, left, span, index) {
  const {width,height}=ctx.canvas;
  const {first,end,x,bytes}=displayPeaks(clip,data,left,span,width);
  if (first>=end) return;
  const mid=height/2, scale=(mid-2)/224;
  const gradient=ctx.createLinearGradient(0,0,0,height);
  const [tip,body,core]=index ? ['#ffdfeb','#ff3474','#c61750'] : ['#c5faff','#309dff','#1555df'];
  for (const [point,color] of [[0,tip],[.32,body],[.68,body],[1,tip]]) gradient.addColorStop(point,color);
  for (const inner of [false,true]) {
    ctx.beginPath();
    for (let i=first;i<end;i++) {
      const peak=bytes[i*3];
      const v=inner ? Math.min(peak,bytes[i*3+2]) : peak;
      ctx.lineTo(x(i),Math.max(0,mid-v*scale));
    }
    for (let i=end-1;i>=first;i--) {
      const peak=bytes[i*3+1];
      const v=inner ? Math.min(peak,bytes[i*3+2]) : peak;
      ctx.lineTo(x(i),Math.min(height,mid+v*scale));
    }
    ctx.closePath();
    ctx.fillStyle=inner ? core : gradient;
    ctx.fill();
  }
}

// Rasterize adjacent audio once, then move that image at the exact audio
// clock position. Rebuild on a seek outside the cached region or a zoom.
export function peakStrip(index) {
  const strip=document.createElement('canvas');
  let cached, source, start, seconds, laneWidth;
  return (ctx,clip,data,time,span)=>{
    const {width,height}=ctx.canvas;
    const left=time-span/2;
    if (source!==clip || data!==cached || seconds!==span || laneWidth!==width || strip.height!==height ||
        left<start || left+span>start+2*span) {
      start=left-span/4;
      cached=data;
      source=clip;
      seconds=span;
      laneWidth=width;
      strip.width=2*width;
      strip.height=height;
      trace(strip.getContext('2d'),clip,data,start,2*span,index);
    }
    ctx.drawImage(strip,-(left-start)*width/span,0);
  };
}
