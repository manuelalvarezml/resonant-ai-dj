import {formatTime} from './model.js';
import {sourceAt,sourceTime} from './mix-timeline.js';
import {serverlessTransport} from './serverless.js';

const cache=new WeakMap();
const number=n=>n.toFixed(1).replace('-','−');
const loudness=track=>track.features?.algorithms?.find(a=>a.algorithm_id==='loudness'&&a.status!=='failed')?.values??{};

// Paired momentary and short-term LUFS bytes at the end of each 100 ms interval.
// Keep requests in memory only, scoped to the active account and library.
export async function loadLevels(track, transport=serverlessTransport()) {
  if(!transport || track.status!=='ready' || !track.fileHash) return null;
  if(!cache.has(transport)) cache.set(transport,new Map());
  const entries=cache.get(transport), key=transport.scope+':'+track.fileHash;
  if(entries.has(key)) return entries.get(key);
  const read=async()=>{
    try {
      const {version,frames}=await transport.fetchJSON('/api/mixes?view=levels&trackId='+encodeURIComponent(track.id));
      if(version!==1 || typeof frames!=='string' || !frames.length || frames.length>96000) return null;
      const data=Uint8Array.from(atob(frames),c=>c.charCodeAt(0));
      if(data.length%2 || !Number.isFinite(track.duration) || Math.abs(data.length/20-track.duration)>1) return null;
      return data;
    } catch { return null; }
  };
  const request=read();
  entries.set(key,request);
  const result=await request;
  if(!result) entries.delete(key); // A later render may populate the curve.
  return result;
}

export function levelAt(data, seconds, short=false) {
  const tick=Math.floor(seconds*10+1e-7);
  if(!data || !Number.isFinite(tick) || tick<(short?30:4) || tick>data.length/2) return null;
  const code=data[(tick-1)*2+Number(short)];
  if(code===255) return null;
  return code===0 ? -Infinity : code/2-100;
}

const reading=value=>value==null?'—':value===-Infinity?'≤−99.5':number(value);
const scale=value=>Math.min(1,Math.max(0,1+value/48));

export function trackLevelsHTML(track) {
  const {integrated_lufs:overall,loudness_range_lu:range,true_peak_dbtp:peak}=loudness(track);
  const stats=[['Integrated',overall,'LUFS'],['Range',range,'LU'],['True peak',peak,'dBTP']];
  if(!stats.some(([,value])=>Number.isFinite(value))) return '';
  return `<section class="track-levels" aria-label="Track loudness">
    <h3>Loudness</h3><dl>${stats.map(([name,value,unit])=>
      `<div><dt>${name}</dt><dd>${Number.isFinite(value)?number(value)+' <small>'+unit+'</small>':'—'}</dd></div>`
    ).join('')}</dl>
    <div data-level-curve><p class="level-hint">A new DJ mix render can add a loudness curve here.</p></div>
    <details><summary>How to read these levels</summary>
      <p>Integrated loudness covers the whole recording. Higher LUFS sounds louder. Range measures how much loudness varies. True peak shows the highest signal level before mixing.</p>
      <p>The mixer saves a curve during a new render. The 400 ms reading follows quick changes. The 3 s reading makes longer passages easier to compare. Both use the original audio before trim, EQ and fades.</p>
    </details></section>`;
}

// Preserve short loud accents on a fixed scale shared by all tracks.
export function traceLevels(data,short) {
  const ticks=data.length/2, bins=Math.min(440,ticks);
  let path='',move=true;
  for(let i=0;i<bins;i++){
    let value=null;
    for(let k=Math.floor(i*ticks/bins);k<Math.floor((i+1)*ticks/bins);k++){
      const v=levelAt(data,(k+1)/10,short);
      if(v!=null && (value==null || v>value)) value=v;
    }
    if(value==null){move=true;continue;}
    path+=(move?'M':'L')+(440*(i+.5)/bins).toFixed(1)+' '+(96*(1-scale(value))).toFixed(1);
    move=false;
  }
  return path;
}

export async function mountLevelCurve(root,track,transport=serverlessTransport()){
  if(!root) return;
  const data=await loadLevels(track,transport);
  if(!data || !root.isConnected) return;
  const ticks=data.length/2;
  root.innerHTML=`<div class="level-plot">
    <small class="level-unit">LUFS</small>
    <svg aria-hidden="true" viewBox="0 0 440 96" preserveAspectRatio="none">
      <path d="M0 24H440M0 48H440M0 72H440" stroke="#454545" stroke-dasharray="3 4"/>
      <path d="${traceLevels(data,false)}" stroke="#6faaff"/>
      <path d="${traceLevels(data,true)}" stroke="#ffb787" stroke-width="2"/>
    </svg>
    <input type="range" aria-label="Inspect source loudness" min="1" max="${ticks}" value="${Math.ceil(ticks/2)}" step="1">
    </div><div class="level-key"><time></time><span></span><span></span></div>`;
  const input=root.querySelector('input'), time=root.querySelector('time'), labels=root.querySelectorAll('span');
  function show(){
    const t=input.valueAsNumber/10;
    time.textContent=formatTime(t)+'.'+input.valueAsNumber%10;
    labels[0].textContent='400 ms '+reading(levelAt(data,t));
    labels[1].textContent='3 s '+reading(levelAt(data,t,true));
    input.setAttribute('aria-valuetext',time.textContent+', '+labels[0].textContent+' LUFS, '+labels[1].textContent+' LUFS');
  }
  input.oninput=show;
  show();
}

export function deckReading(clip,data,time){
  if(!data) {
    const value=loudness(clip.track).integrated_lufs;
    return {label:'Track',value:Number.isFinite(value)?value:null};
  }
  const position=sourceAt(clip.source??clip,sourceTime(clip,time));
  return {label:'400 ms',value:time<clip.start||time>=clip.end?null:levelAt(data,position)};
}

export function deckMeter(node) {
  let active,data,current,last;
  const [label,bar,value]=node.children;
  function paint(clip,time){
    current=time;
    if(clip!==active){
      active=clip;
      data=null;
      last=null;
      loadLevels(clip.track).then(result=>{
        if(result && active===clip){data=result;paint(clip,current);}
      });
    }
    const next=deckReading(clip,data,time);
    if(last && last.label===next.label && last.value===next.value) return;
    last=next;
    label.textContent=next.label;
    node.setAttribute('aria-label',data?'Momentary source loudness':'Integrated track loudness');
    value.textContent=reading(next.value)+' LUFS';
    bar.style.setProperty('--fill',(next.value==null?0:100*scale(next.value))+'%');
    node.title=(data?'Momentary source loudness':'Integrated track loudness')+' before trim ('+number(clip.gain)+' dB), EQ and fades';
  }
  return paint;
}
