import {recordingAliases} from './recording-identity.js';
import {personalMedia,personalPlayback} from './personal-library.js';
import {authorizedLibraries,chooseLibrary,validateManifest} from './hosted-libraries.js';
import {validateTrack} from './model.js';
let active=null;
const transient=error=>['TypeError','TimeoutError','NetworkError'].includes(error?.name)||[408,429,500,502,503,504].includes(error?.status);
const reconnecting='Reconnecting to PlaylistIQ…';
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// A background tab can be throttled or frozen. Keep checking at a lower
// frequency when possible and wake the same polling loop on return.
function waitForPoll(ms){
 const page=globalThis.document;
 if(!page?.addEventListener)return wait(ms);
 return new Promise(resolve=>{
  const timer=setTimeout(finish,page.hidden?10000:ms);
  function finish(){
   clearTimeout(timer);
   page.removeEventListener('visibilitychange',visible);
   page.defaultView?.removeEventListener('pageshow',visible);
   resolve();
  }
  function visible(){if(!page.hidden)finish();}
  page.addEventListener('visibilitychange',visible);
  page.defaultView?.addEventListener('pageshow',visible);
 });
}
export const serverlessTransport=()=>active;
export async function configureServerless(config,request=globalThis.fetch.bind(globalThis)){
 const transport=new ServerlessTransport(config,request);await transport.init();active=transport;return transport;
}
export class ServerlessTransport{
 constructor(config,request){this.config=config;this.request=request;this.csrf=null;this.expiresAt=0;this.tracks=new Map();this.pending=new Map();}
 async fetchJSON(path,options={}){
  const url=new URL(path,this.config.origin);if(url.origin!==this.config.origin||url.username||url.password)throw Error('Invalid library address.');
  const scoped=this.library&&url.pathname.startsWith('/api/')&&!url.pathname.startsWith('/api/session');
  const response=await this.request(url,{credentials:'same-origin',cache:'no-store',redirect:'error',...options,headers:{...(options.headers??{}),...(this.user?{'X-Resonant-User':this.user.id}:{}),...(scoped?{'X-Resonant-Library':this.library.id}:{})},signal:options.signal??AbortSignal.timeout(15000)});
  if(response.status===401&&typeof location!=='undefined')location.replace('/login/index.html');
  let data;try{data=await response.json();}catch(error){
   if(response.ok&&transient(error))throw error;
   throw Object.assign(Error('The service response could not be read.'),{status:response.status});
  }
  if(!response.ok)throw Object.assign(Error(data.error||(response.status===403||response.status===401?'Your access has expired. Open the sign-in page to continue.':'The service is temporarily unavailable.')),{status:response.status});
  return data;
 }
 get scope(){return this.user.id+(this.library?':library:'+this.library.id:'');}
 get basePath(){return this.library?.basePath??'/library/';}
 get legacy(){return !this.library||this.library.legacy;}
 checkAccess(session){
  if(this.user&&this.user.id!==session.user?.id){
   globalThis.location?.replace('/login/index.html');
   throw Error('Account changed. Reload to continue.');
  }
  if(this.library&&!authorizedLibraries(session).some(row=>row.id===this.library.id&&row.releaseId===this.library.releaseId))
   throw Error('The library changed. Reload to continue.');
 }
 async session(){const session=await this.fetchJSON('/api/session');this.checkAccess(session);this.user=session.user;this.csrf=session.csrf;this.expiresAt=session.expiresAt;return session;}
 async refresh(){if(!this.csrf)await this.session();const s=await this.fetchJSON('/api/session/refresh',{method:'POST',headers:{'Content-Type':'application/json','X-Resonant-CSRF':this.csrf},body:'{}'});if(this.library||s.user)this.checkAccess(s);this.csrf=s.csrf;this.expiresAt=s.expiresAt;this.mediaRefreshed=Date.now();}
 // A media credential can expire or be replaced while the account session
 // remains valid. Only retry a static catalog read, never a job submission.
 async libraryJSON(path,{signal}={}){
  if(path==='/api/personal'||/^\/api\/personal\/page-[0-9]+\.json$/.test(path))return this.fetchJSON(path,{signal});
  if(!path.startsWith('/library/'))throw Error('Invalid catalog path.');
  try{return await this.fetchJSON(path,{signal});}
  catch(error){
   if(error.status!==403 || signal?.aborted)throw error;
  }
  await this.refresh();
  try{return await this.fetchJSON(path,{signal});}
  catch(error){
   if(error.status===403)throw Object.assign(Error('Library access could not be renewed. Sign in again to continue.'),{status:403});
   throw error;
  }
 }
 async init(){
  const session=await this.session();
  this.libraries=authorizedLibraries(session);
  this.library=chooseLibrary(this.libraries,session);
  recordingAliases(session.user.role!=='owner'||this.library?.id==='default'?[]:this.library?.aliases??session.aliases);
  const path=this.library?.manifestPath??'/library/current.json';
  this.manifest=validateManifest(await this.libraryJSON(path),this.library);
  this.pendingKey='resonant:pending-cloud-jobs:'+this.scope;
  try{this.pending=new Map(JSON.parse(globalThis.sessionStorage?.getItem(this.pendingKey)??'[]'));}catch{}
  if(typeof window!=='undefined'){
   this.timer=setInterval(()=>{if(this.expiresAt&&(this.expiresAt-Date.now()<300000||Date.now()-(this.mediaRefreshed??0)>12*3600000)&&!document.hidden)void this.refresh().catch(()=>{});},60000);
   window.addEventListener('pagehide',()=>clearInterval(this.timer),{once:true});
  }
 }
 async readCatalog(manifest,library,signal){
  const tracks=[],rows=new Map();
  for(const path of manifest.pages){
   const page=await this.libraryJSON(path,{signal});
   if(page.releaseId!==manifest.releaseId||(library?.personalApi&&page.revision!==manifest.revision)||
      !Array.isArray(page.tracks)||page.tracks.length>25)throw Error('The library changed. Refresh to try again.');
   for(const raw of page.tracks){
    const t=validateTrack({...raw,kind:'cloud'});
    if(rows.has(t.id)||(library&&t.status!=='ready'&&!(library.personalApi&&t.status==='analyzing'))||
       !/^[a-f0-9]{64}$/.test(raw.fileHash))throw Error('Invalid library track.');
    const entry={sourceVersion:t.sourceVersion,fileHash:raw.fileHash};
    if(library?.personalApi){
     if(/^[a-f0-9]{64}$/.test(raw.coverSha256)&&t.id===raw.fileHash)entry.coverSha256=raw.coverSha256;
     const legacyPath='/media/'+raw.fileHash+'.mp3';
     if(raw.mediaUrl===legacyPath&&this.user.role==='owner'&&t.status==='ready')entry.legacyPath=legacyPath;
     else if(raw.mediaUrl)entry.media=personalMedia(raw.mediaUrl,this.user.id,raw.fileHash,manifest.uploadOrigin);
    }
    rows.set(t.id,entry);tracks.push(t);
   }
  }
  if(tracks.length!==manifest.trackCount||
     (library?.personalApi&&tracks.filter(row=>row.status==='ready').length!==library.readyCount))
   throw Error('The library is incomplete. Refresh to try again.');
  return {tracks,rows};
 }
 async listTracks({signal}={}){
  const {tracks,rows}=await this.readCatalog(this.manifest,this.library,signal);
  this.tracks=rows;
  return tracks;
 }
 async updatePersonal(){
  // Do not swap partial pages into a playing library. If a publication
  // races these reads, keep the previous snapshot until the next check.
  const session=await this.fetchJSON('/api/session');
  if(this.user.id!==session.user?.id)this.checkAccess(session);
  const libraries=authorizedLibraries(session);
  const selected=libraries.find(row=>row.id===this.library?.id);
  if(!selected)throw Error('This library is no longer available.');
  if(selected.id==='default'){
   this.libraries=libraries;return;
  }
  if(!selected.personalApi||selected.revision===this.library.revision&&selected.releaseId===this.library.releaseId&&selected.readyCount===this.library.readyCount)return;
  const manifest=validateManifest(await this.libraryJSON(selected.manifestPath),selected);
  const {tracks,rows}=await this.readCatalog(manifest,selected);
  recordingAliases(session.user.role==='owner'?selected.aliases:[]);
  this.library=selected;this.libraries=libraries;this.manifest=manifest;this.tracks=rows;
  return tracks;
 }
 async resolvePlayback(track,{signal}={}){
  const row=this.tracks.get(track.id);
  if(!row||row.sourceVersion!==track.sourceVersion)throw Error('Track is not in the published library.');
  if(this.library?.personalApi&&!row.legacyPath){
   if(!row.media||row.media.expiresAt<Date.now()+10000){
    const {url}=await this.fetchJSON(this.library.mediaPath+encodeURIComponent(track.id),{signal});
    row.media=personalMedia(url,this.user.id,row.fileHash,this.manifest.uploadOrigin);
   }
   if(row.media.expiresAt<Date.now()+5000)throw Error('Playback link expired. Try again.');
   return personalPlayback(row.media);
  }
  if(this.expiresAt&&this.expiresAt<Date.now()+10000)await this.refresh();
  const url=new URL(row.legacyPath??(this.library?.mediaPath??'/media/')+row.fileHash+'.mp3',this.config.origin);
  return{url:url.href,expiresAt:this.expiresAt||Date.now()+900000,release:()=>{}};
 }
 async readPlaylistResult(state,manifest=this.manifest){
  const url=new URL(state.resultUrl);
  if(url.protocol!=='https:'||url.username||url.password||url.origin!==manifest.resultOrigin)throw Error('Invalid playlist result address.');
  const response=await this.request(url,{credentials:'omit',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000)});
  if(!response.ok){
   // A signed URL can expire while the device is asleep. Only the authenticated
   // status endpoint can issue a fresh one. Never resubmit to refresh a URL.
   if(response.status===403)throw Object.assign(Error('The result download expired.'),{expiredLink:true});
   throw Object.assign(Error('The result download failed.'),{status:response.status});
  }
  const bytes=await response.arrayBuffer();
  if(bytes.byteLength>32*1024*1024)throw Error('Playlist result is too large.');
  const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
  if(digest!==state.resultSha256)throw Error('Playlist result integrity check failed.');
  return JSON.parse(new TextDecoder().decode(bytes));
 }
 async playlist(body,onProgress=()=>{}){
  // Bound each outage independently. Only read operations use this loop.
  const recover=async read=>{
   for(let attempt=0;;attempt++){
    try{return await read();}catch(error){
     if(!transient(error)&&!error.expiredLink)throw error;
     const delay=Math.min(1000*2**attempt,12000);
     if(attempt>=(error.expiredLink?1:5))
      throw Error('Could not reconnect to PlaylistIQ. Check your connection, then use Find tracks again with the same prompt in this tab.');
     onProgress(reconnecting);
     await wait(delay);
    }
   }
  };
  await recover(()=>this.session());
  if(this.expiresAt<Date.now()+60000)await this.refresh();
  const manifest=this.manifest;
  const raw=new TextEncoder().encode(JSON.stringify({...body,releaseId:manifest.releaseId}));
  const fingerprint=[...new Uint8Array(await crypto.subtle.digest('SHA-256',raw))].map(b=>b.toString(16).padStart(2,'0')).join('');
  const saved=this.pending.get(fingerprint);
  const pending=saved?.until>Date.now()?saved:{key:crypto.randomUUID(),until:Date.now()+86400000};
  this.pending.set(fingerprint,pending);
  const persist=()=>{for(const [key,row]of this.pending)if(row.until<=Date.now())this.pending.delete(key);while(this.pending.size>10)this.pending.delete(this.pending.keys().next().value);try{globalThis.sessionStorage?.setItem(this.pendingKey,JSON.stringify([...this.pending]));}catch{}};
  const clear=()=>{this.pending.delete(fingerprint);persist();};persist();
  const payload={...body,releaseId:manifest.releaseId,idempotencyKey:pending.key};
  // A network retry within this submission must retain its key. Never restart
  // a completed/ambiguous paid attempt with a new key automatically.
  const submit=()=>this.fetchJSON('/api/playlist',{method:'POST',headers:{'Content-Type':'application/json','X-Resonant-CSRF':this.csrf},body:JSON.stringify(payload)});
  if(!pending.jobId){
   let job;
   try{job=await submit();}catch(error){
    if(!['TypeError','TimeoutError','NetworkError'].includes(error.name))throw error;
    onProgress(reconnecting);
    try{job=await submit();}catch(retryError){
     if(!transient(retryError))throw retryError;
     throw Error('Could not confirm the search. Reconnect and use Find tracks again with the same prompt in this tab.');
    }
   }
   pending.jobId=job.id;persist();
  }
  const deadline=Date.now()+1050000;
  let polls=0;
  for(;;){
   // A suspended tab may wake well past the server's processing deadline.
   // Always start a fresh status read before declaring the job unfinished.
   const finalCheck=Date.now()>=deadline;
   const {state,result}=await recover(async()=>{
    const state=await this.fetchJSON('/api/jobs/'+encodeURIComponent(pending.jobId));
    return {state,result:state.status==='complete'?await this.readPlaylistResult(state,manifest):null};
   });
   if(state.status==='failed'){
    clear();
    if(/another AI charge/i.test(state.error??'')){
     const reason=pending===saved?'The earlier search ended without a confirmed result.':'This search ended without a confirmed result.';
     throw Error(reason+' Select Find tracks again to start a new search. Another AI charge may apply.');
    }
    throw Error(state.error||'Playlist preparation failed.');
   }
   if(state.status==='complete'){clear();return result;}
   if(finalCheck)throw Error('PlaylistIQ has not confirmed a result yet. Use Find tracks with the same prompt in this tab to check this search again.');
   onProgress(state.message||'Preparing your playlist…');polls++;
   if(Date.now()>=deadline)continue;
   // Check frequently during a typical search. Back off for queued jobs.
   await waitForPoll((polls<=16?1500:5000)+Math.random()*250);
  }
 }
}
