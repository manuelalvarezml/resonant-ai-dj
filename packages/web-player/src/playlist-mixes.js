import {editProgress} from './edit-progress.js';
import {mixHlsConfig} from './mix-playback.js';
import {serverlessTransport} from './serverless.js';
import {mountGeneratedMixes} from './generated-mixes.js';
export async function request(path,body){
 const cloud=serverlessTransport();
 const options=body?{method:'POST',headers:{'Content-Type':'application/json',...(cloud?{'X-Resonant-CSRF':cloud.csrf}:{'X-Resonant-Local':'1'})},body:JSON.stringify(body)}:{};
 if(cloud)return cloud.fetchJSON(path,options);
 const r=await fetch(path,{...options,cache:'no-store'});const data=await r.json();if(!r.ok)throw Error(data.error||'Mix service unavailable.');return data;
}
export async function createPlaylistMix(trackIds,title){
 if(trackIds.length<2||trackIds.length>10||new Set(trackIds).size!==trackIds.length)throw Error('Choose 2–10 different tracks.');
 const cloud=serverlessTransport(),key='resonant:mix-submit:'+ (cloud?.scope??cloud?.user?.id??'local');
 const fingerprint=JSON.stringify(trackIds);let saved;try{saved=JSON.parse(sessionStorage.getItem(key));}catch{}
 const idempotencyKey=saved?.fingerprint===fingerprint&&saved.until>Date.now()?saved.idempotencyKey:crypto.randomUUID();
 sessionStorage.setItem(key,JSON.stringify({fingerprint,idempotencyKey,until:Date.now()+900000}));
 const job=await request('/api/mixes',{trackIds,title:title.slice(0,100),idempotencyKey,releaseId:cloud?.manifest.releaseId??'local'});
 sessionStorage.removeItem(key);return job;
}

// Retry a lost acknowledgement with the same request key. Only the digest
// and opaque key survive a reload of this tab, never the prompt.
export async function submitMixEdit({parentId,transition,prompt,originalPrompt}, cloud=serverlessTransport(), send=request) {
 const body={parentId,transition,prompt:prompt.trim(),releaseId:cloud.manifest.releaseId};
 if(!body.prompt||body.prompt.length>1000||!Number.isInteger(transition)||transition<1||transition>9)
   throw Error('Choose a transition and describe the change in up to 1,000 characters.');
 const bytes=new TextEncoder().encode(JSON.stringify(body));
 const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
 const key='resonant:edit:'+(cloud.scope??cloud.user.id)+':'+digest;
 let saved;
 try{saved=JSON.parse(sessionStorage.getItem(key));}catch{}
 const idempotencyKey=saved?.until>Date.now()?saved.idempotencyKey:crypto.randomUUID();
 try{sessionStorage.setItem(key,JSON.stringify({idempotencyKey,until:Date.now()+86400000}));}catch{}
 let job;
 try {
   // The resolved request still owns the retry key. Never persist the text.
   job=await send('/api/mixes',{...body,...(originalPrompt!==undefined?{originalPrompt}:{}),idempotencyKey});
 } catch(error) {
   if(!error.status||error.status>=500)throw Error('Could not confirm this edit. Check DJ mixes or send the same prompt again in this tab to reconnect.');
   throw error;
 }
 try{sessionStorage.removeItem(key);}catch{}
 return job;
}
export async function resolveCreatedMix(track,{position=0}={}){
 const p=await request('/api/mixes/'+encodeURIComponent(track.mixId)+'/playback');
 if(track.preview!=null){
   const url=p.previewUrls?.[track.preview];
   if(!url)throw Error('This preview is unavailable.');
   return {url,expiresAt:p.expiresAt,release:()=>{}};
 }
 const hls=new URL(p.manifestUrl,location.origin);if((serverlessTransport()?.library&&hls.searchParams.get('libraryId')!==serverlessTransport().library.id)||hls.origin!==location.origin||hls.pathname!=='/api/mixes/'+track.mixId+'/manifest')throw Error('Invalid mix playback address.');
 let release=()=>{};
 return {url:hls.href,expiresAt:p.expiresAt,attach:async (audio,{signal}={})=>{
  signal?.throwIfAborted();
  if(p.downloadUrl){audio.src=p.downloadUrl;audio.load();return;}
  // Some native HLS implementations play an EVENT from zero with no
  // seekable ranges. Prefer the bundled media-source player when supported.
  const native=audio.canPlayType('application/vnd.apple.mpegurl');
  if(native && !globalThis.MediaSource){audio.src=hls.href;audio.load();return;}
  const Hls=await import('./vendor/hls.mjs').then(module=>module.default).catch(()=>null);
  signal?.throwIfAborted();
  if(Hls?.isSupported()){
   const engine=new Hls(mixHlsConfig(position));
   release=()=>engine.destroy();signal?.addEventListener('abort',release,{once:true});engine.attachMedia(audio);engine.loadSource(hls.href);
   await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{release();reject(Error('Mix playback timed out.'));},15000);engine.on(Hls.Events.MANIFEST_PARSED,()=>{clearTimeout(timer);resolve();});engine.on(Hls.Events.ERROR,(_,data)=>{if(data.fatal){clearTimeout(timer);audio.dispatchEvent(new Event('error'));reject(Error('The mix stream could not load.'));}});});
  }else if(native){audio.src=hls.href;audio.load();}
  else throw Error('This browser can play the mix once rendering completes.');
 },release:()=>release()};
}
const progressBySession=new WeakMap();
export function mountPlaylistMixes(root, options){
 const session=serverlessTransport();
 if(session && !progressBySession.has(session)){
   const sessionKey='resonant:pending-edit:'+session.scope+':'+session.manifest.releaseId;
   progressBySession.set(session,editProgress({request,submit:submitMixEdit,sessionKey}));
 }
 return mountGeneratedMixes(root, {...options,request,edits:progressBySession.get(session)});
}

// The submission belongs to the session. Views can be disposed and mounted
// again while the POST is pending or the server is rendering.
export function mixFlow({create=createPlaylistMix, navigate, refresh, report}){
 let pending=null, focusId=null;
 return {
  get focusId(){return focusId;},
  get pending(){return pending;},
  async start(ids,title){
   if(pending){navigate();return;}
   pending={title};
   navigate();
   try{
    const job=await create(ids,title);
    focusId=job.id;
   }
   catch(error){report(error.message);}
   finally{pending=null;refresh();}
  }
 };
}
