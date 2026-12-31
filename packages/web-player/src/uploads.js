import {escapeHTML as esc} from './model.js';
import {extensions,bytesLabel,describeFile,etaLabel,folderDestination,readyToAccept,sourceHash,totals,transferProgress,uniqueFiles} from './upload-model.js';
import {UploadService} from './upload-service.js';

const terminal=new Set(['complete','ready','failed','cancelled','paused','blocked','review']);
const activeDraft=draft=>draft&&['draft','uploading'].includes(draft.state);
const plural=n=>n===1?'track':'tracks';
const button=(action,label,other='')=>`<button type="button" class="button secondary" data-upload="${action}" ${other}>${label}</button>`;
const date=iso=>Number.isFinite(Date.parse(iso))?new Date(iso).toLocaleString():null;
const picker=resume=>`<div class="upload-actions">
 ${button('files',resume?'Reselect files':'Choose files')}
 ${button('folder',resume?'Reselect folder':'Choose folder')}
 <input type="file" id="upload-files" multiple accept="${extensions}" hidden>
 <input type="file" id="upload-folder" multiple webkitdirectory hidden>
</div>`;

// Times are measured from the worker snapshot, not from the last poll.
// Avoid a countdown to a promise when a heartbeat or forecast has expired.
function estimate(range,seconds,age){
 if(Array.isArray(range)&&range.length===2&&range.every(Number.isFinite)&&range[0]>=0&&range[1]>=range[0]){
  const [low,high]=range.map(n=>Math.max(0,Math.ceil((n-age)/60)));
  if(!high)return '';
  if(!low||low===high)return low?etaLabel(high*60):'up to '+etaLabel(high*60);
  if(high<60)return 'about '+low+'–'+high+' min';
  return etaLabel(low*60)+' to '+etaLabel(high*60).replace(/^about /,'');
 }
 return Number.isFinite(seconds)&&seconds>age?etaLabel(seconds-age):'';
}

function forecast(row,now){
 if(row.delayReason==='paused')return 'Analysis is paused. Completed results are saved.';
 if(row.delayReason==='offline')return 'Analysis is temporarily offline. Completed results are saved.';
 if(row.delayReason==='retry')return 'Retrying an analysis step. Estimates will return after it succeeds.';
 const age=now-row.updatedAt;
 if(!Number.isFinite(row.updatedAt)||age>180||age< -60)return 'Updating estimate…';
 const since=Math.max(0,age);
 const ten=row.total>10&&row.ready<10?estimate(row.firstTenRange,row.firstTenSeconds,since):'';
 const all=estimate(row.remainingRange,row.remainingSeconds,since);
 if(!ten&&!all)return row.state==='queued'?'Waiting for an analysis slot.':row.state==='publishing'?'Making results available…':'Estimating time remaining…';
 return [ten&&'First 10 in '+ten,all&&'All ready in '+all].filter(Boolean).join(' · ');
}

export function importSummary(row,now=Date.now()/1000){
 const ready=Number(row.ready)||0,total=Number(row.total)||0;
 const done=total>0&&ready===total&&row.state!=='publishing';
 const progress=total?` · ${ready} of ${total} ready`:'';
 const states={failed:'Needs attention',review:'Needs review',paused:'Paused',cancelled:'Cancelled',queued:'Queued',blocked:'Waiting for capacity',publishing:'Publishing results'};
 const state=row.state==='complete'&&!total?'Organization updated':done?'Ready':states[row.state]??'Analyzing';
 const eta=done||terminal.has(row.state)?'':forecast(row,now);
 const detail=row.state==='review'?'Some tracks need review before PlaylistIQ and DJMix can use them.':eta;
 return `<li><strong>${state}${progress}</strong>${total?`<progress aria-label="Tracks ready for PlaylistIQ and DJMix" value="${ready}" max="${total}"></progress>`:''}
 ${detail?`<span>${detail}</span>`:''}<small>Uploaded ${esc(date(row.uploadedAt)??'recently')}</small></li>`;
}

// A second device may have won the race. Only the persisted state can
// tell us which operation completed, including after a lost HTTP reply.
export function closureMessage(action,id,draft){
 if(draft?.id!==id||!['accepted','cancelled'].includes(draft.state))throw Error('Could not confirm the collection. Check progress before trying again.');
 if(draft.state==='cancelled')return action==='cancel'?'Upload cancelled.':'Upload cancelled on another device. Analysis will not start.';
 return action==='accept'?'Upload complete. Follow analysis progress in Uploads.':'This collection was already accepted. Follow its progress in Uploads.';
}

function quota({limits,used}){
 if(!limits||!used)return '';
 return `<p class="upload-quota">Remaining · ${Math.max(0,limits.tracks-used.tracks)} tracks · ${Math.max(0,Math.floor((limits.seconds-used.seconds)/60))} min · ${bytesLabel(Math.max(0,limits.bytes-used.bytes))}</p>`;
}
function choices(groups){
 if(!groups?.length)return '';
 return `<label>Folder playlists<select name="targetUploadId" class="text-input"><option value="">Create new playlists</option>
  ${groups.map(g=>`<option value="${esc(g.uploadId)}">Add to ${esc(g.name)} · ${esc(date(g.uploadedAt)??'')}</option>`).join('')}
  </select></label><small>Adding to an earlier import keeps existing tracks and your edits.</small>`;
}
function folderPreview(files){
 const folders=new Map();
 for(const file of files){
  if(!file.path)continue;
  if(!folders.has(file.path))folders.set(file.path,new Set());
  folders.get(file.path).add(file.sha256);
 }
 const entries=[...folders].sort(([a],[b])=>a.localeCompare(b));
 if(!entries.length)return '';
 return `<details><summary>Review ${entries.length} folder ${entries.length===1?'playlist':'playlists'}</summary>
  <p>Each path becomes a playlist and a tag. Use / to nest folders. Matching paths merge. Clear a path to skip its playlist and tag.</p>
  <ul class="upload-files">${entries.map(([path,hashes])=>`<li>
   <label>${esc(path)} · ${hashes.size} ${plural(hashes.size)}
    <input class="text-input" maxlength="1024" data-folder="${esc(path)}" value="${esc(path)}" autocomplete="off">
   </label></li>`).join('')}</ul>
 </details>`;
}
function form(selection,{groups,used,limits}){
 const {files}=selection;
 if(!files.length)return picker(false)+'<p class="muted">MP3, M4A, WAV, FLAC or AIFF · up to 1 GiB per file</p>';
 const count=totals(files),preview=folderPreview(files);
 const over=limits&&used&&(count.tracks>limits.tracks-used.tracks||
  count.seconds>limits.seconds-used.seconds||count.storageBytes>limits.bytes-used.bytes);
 return `<form id="upload-review">
  <h3>${count.tracks} ${plural(count.tracks)} · ${Math.ceil(count.seconds/60)} min</h3>
  <p>${bytesLabel(count.bytes)} to upload · Estimated storage ${bytesLabel(count.storageBytes)} including playback MP3s.</p>
  ${over?'<p role="status">This selection may exceed your remaining allowance. Existing tracks won’t count against it again.</p>':''}
  ${files.some(f=>f.provisional)?'<p>Duration is provisional. Files this browser cannot read count as four minutes each until verification.</p>':''}
  ${preview}${preview?choices(groups):''}
  ${files.length>count.tracks?'<p>Repeated files keep their folder memberships and transfer once.</p>':''}
  <details><summary>Review files</summary><ul class="upload-files">${files.map(f=>`<li>${esc([f.path,f.name].filter(Boolean).join('/'))}</li>`).join('')}</ul></details>
  <label>Extra playlist for this collection <span>(optional)</span><input name="playlist" class="text-input" maxlength="80" placeholder="Friday night"></label>
  <label>Tags <span>(optional)</span><input name="tags" class="text-input" maxlength="300" placeholder="warm-up, house"></label>
  <p class="muted">Resonant stores your originals and playback MP3s privately on AWS. You can cancel the entire upload until all files are prepared or skipped. Resonant then accepts the collection automatically and uses temporary copies on Google Cloud to analyze new tracks.</p>
  <label class="upload-check"><input type="checkbox" required> I have permission to upload and privately process this music.</label>
  <div class="upload-actions"><button class="button primary" type="submit">Start upload</button>${button('reset','Clear selection')}</div>
 </form>`;
}

export function draftPanel(draft,completed,failures,transferSeconds,blocked=false){
 const files=uniqueFiles(draft.files);
 const {loaded,total}=transferProgress(files,completed);
 const pending=files.filter(f=>f.status==='pending');
 const failed=files.filter(f=>f.status==='failed'||failures.has(f.sha256));
 const verifying=files.filter(f=>f.status==='preparing').length;
 const done=files.filter(f=>f.status==='ready'||f.status==='duplicate').length;
 const state=pending.length?'Uploading':verifying?'Preparing':failed.length?'Review files':'Checking upload';
 const percent=total?Math.min(100,Math.floor(loaded/total*100)):0;
 return `<section class="upload-progress"><h3>${state} · ${done} of ${files.length} prepared</h3>
  ${total?`<progress value="${loaded}" max="${total}" aria-label="Uploaded bytes"></progress>
    <small>${bytesLabel(loaded)} of ${bytesLabel(total)} · ${percent}% ${pending.length&&transferSeconds?'· '+etaLabel(transferSeconds)+' to upload':''}</small>`:''}
  ${failed.length?'<p>Retry or skip failed files before analysis can start.</p>':''}
  <ul class="upload-files">${files.map(row=>{
   const error=failures.has(row.sha256)||row.status==='failed';
   const canSkip=blocked&&row.status==='ready';
   const label=error?'Failed':({ready:'Prepared',duplicate:'Already in library',skipped:'Skipped',pending:'Pending',preparing:'Preparing'})[row.status]??'Checking';
   return `<li><span>${esc(row.name)}</span><small>${label}</small>
   ${error||canSkip?`<div class="upload-actions">${error?button('retry','Retry','data-hash="'+esc(row.sha256)+'"'):''}${button('skip','Skip','data-hash="'+esc(row.sha256)+'"')}</div>`:''}</li>`;
  }).join('')}</ul></section>`;
}

// One active transfer per account. Only the server can confirm readiness.
// A closed panel keeps transferring. A new browser reselects missing sources.
export function mountUploads({cloud,trigger,openDialog,notice,onCatalogChange}){
 const api=new UploadService(cloud);
 const sources=new Map(),completed=new Map();
 let status={},selection={files:[],warnings:[]},failures=new Set();
 let previousImports='',retryCatalog=false,confirmation='';
 async function publication(){
  const fingerprint=JSON.stringify((status.imports??[]).map(r=>[r.id,r.ready,r.state]));
  if(!onCatalogChange){retryCatalog=false;return;}
  if(!retryCatalog&&fingerprint===previousImports)return;
  if(!previousImports&&fingerprint==='[]'){previousImports=fingerprint;retryCatalog=false;return;}
  try{await onCatalogChange();previousImports=fingerprint;retryCatalog=false;}
  catch{retryCatalog=true;}
 }
 let root,activity='',task=null,draftId='',timer,revision=0,error='',rateStart,eta;
 const current=()=>activeDraft(status.draft)?status.draft:null;
 const activeImport=row=>!terminal.has(row.state)&&(row.ready<row.total||row.state==='publishing');
 const pendingImports=()=>status.imports?.some(activeImport);
 const storageKey=id=>'resonant:account:v1:'+cloud.user.id+':upload:'+id;
 const forget=id=>{try{localStorage.removeItem(storageKey(id));}catch{}};
 const reset=()=>{
  selection={files:[],warnings:[]};sources.clear();completed.clear();failures.clear();draftId='';eta=null;error='';
 };
 function render(){
  const draft=current();
  trigger.hidden=!status.enabled&&!draft&&!activity&&!status.imports?.length;
  trigger.querySelector('span').textContent=activity||draft||pendingImports()||!status.enabled?'Uploads':'Add music';
  const active=status.imports?.find(activeImport);
  const label=trigger.querySelector('span').textContent;
  trigger.title=active?label+' · '+active.ready+' of '+active.total+' ready · '+forecast(active,Date.now()/1000):label;
  trigger.setAttribute('aria-label',trigger.title);
  if(document.querySelector('#library-source'))document.querySelector('#library-source').disabled=Boolean(task&&activity);
  if(!root?.isConnected||!root.closest('dialog').open)return;
  const imports=[...(status.imports??[])].sort((a,b)=>Number(activeImport(b))-Number(activeImport(a)));
  const reviewing=!draft&&!activity&&selection.files.length;
  const oldForm=reviewing&&root.querySelector('form');
  if(oldForm){
   root.querySelector('[data-error]').textContent=error;
   return;
  }
  const scroll=root.querySelector('.upload-files')?.scrollTop;
  const missing=draft?.files.some(row=>row.status==='pending'&&!sources.has(row.sha256));
  root.innerHTML=`<p>Music goes to your private Personal library. Analysis starts once every file is prepared or skipped.</p>
   ${status.enabled?'':'<p role="status">New uploads are paused. Your existing library is still available.</p>'}
   ${quota(status)}<p class="error-text" role="alert" data-error>${esc(error)}</p>
   ${activity||confirmation?`<p role="status">${esc(activity||confirmation)}</p>`:''}
   ${selection.warnings.length?`<details><summary>${selection.warnings.length} files excluded</summary><ul class="upload-files">${selection.warnings.map(w=>`<li>${esc(w)}</li>`).join('')}</ul></details>`:''}
   ${draft?draftPanel(draft,completed,failures,eta,Boolean(error)):''}
   ${!activity&&draft?.state==='uploading'&&missing?'<p>Reselect the original files or folder. Verified parts will be reused.</p>'+picker(true):''}
   ${!activity&&draft?.state==='draft'?button('resume','Resume import'):''}
   ${activity==='Cancelling upload…'||activity==='Starting analysis…'?'':activity||draft?button('cancel',draftId||draft?'Cancel upload':'Cancel selection'):status.enabled?form(selection,status):''}
   ${!activity&&draft&&error?button('refresh','Check progress'):''}
   ${imports.length?`<h3>Recent imports</h3>${active?'<p class="muted">Play uploaded tracks in Personal now. PlaylistIQ and DJMix use ready tracks. Estimates change as analysis progresses.</p>':''}<ul class="upload-history" aria-live="polite">${imports.map(row=>importSummary(row)).join('')}</ul>`:''}`;
  // Keep unsent edits only for this in-memory selection while the user
  // closes the panel to browse. A new selection gets a fresh consent box.
  const review=root.querySelector('#upload-review');
  if(review&&selection.review)review.replaceWith(selection.review);
  else if(review)selection.review=review;
  const list=root.querySelector('.upload-files');
  if(list&&scroll)list.scrollTop=scroll;
  if(root.querySelector('#upload-folder')&&!('webkitdirectory' in root.querySelector('#upload-folder')))root.querySelector('[data-upload=folder]').hidden=true;
 }
 function schedule(){
  clearTimeout(timer);
  if(task||selection.files.length&&!current())return;
  const watching=current()?.files.some(f=>f.status==='preparing')||error==='Could not refresh uploads. Trying again when connected.';
  if(watching||pendingImports()||retryCatalog)timer=setTimeout(refresh,document.hidden?30000:watching?4000:15000);
 }
 async function refresh(){
  if(task||selection.files.length&&!current())return;
  const stamp=++revision;
  try{
   const data=await api.get();
   if(stamp!==revision)return;
   status=data;
   const draft=current();
   if(draft)draftId=draft.id;
   if(error==='Could not refresh uploads. Trying again when connected.')error='';
   if(draft?.state==='uploading'&&readyToAccept(draft.files)&&!error)return run('Starting analysis…',accept);
   if(!draft&&draftId)reset();
   await publication();
  }catch{
   if(stamp!==revision)return;
   if(status.enabled||current())error='Could not refresh uploads. Trying again when connected.';
  }
  render();schedule();
 }
 async function run(label,operation){
  if(task)return;
  clearTimeout(timer);
  ++revision;
  const controller=task=new AbortController();
  error='';confirmation='';activity=label;render();
  try{await operation(controller.signal);}
  catch(err){
   if(task===controller&&!controller.signal.aborted){
    error=err.message||'Upload interrupted. Try again.';
    if(draftId&&!current()){
     try{
      const data=await api.get(controller.signal);
      controller.signal.throwIfAborted();
      status=data;
      if(current())draftId=current().id;
     }catch{}
    }
   }
  }finally{
   if(task===controller){
    task=null;activity='';render();schedule();
   }
  }
 }
 async function settle(action,id,signal){
  const {draft}=await api.send(action,id,{},signal);
  signal.throwIfAborted();
  const message=closureMessage(action,id,draft);
  status.draft=null;
  forget(id);reset();
  if(root?.isConnected&&root.closest('dialog').open)confirmation=message;else notice(message);
  // A connectivity failure after settlement must retry status only.
  retryCatalog=true;
  status=await api.get(signal);
  await publication();
 }
 async function accept(signal){
  activity='Starting analysis…';render();
  await settle('accept',current().id,signal);
 }
 async function reconcile(signal){
  const next=await api.get(signal);
  signal.throwIfAborted();
  status=next;
  if(current()?.state==='uploading'&&readyToAccept(current().files))await accept(signal);
 }
 async function transfer(signal){
  const draft=current();
  const start=transferProgress(draft.files,completed);
  rateStart=performance.now();
  activity='Keep this tab open while files transfer.';render();
  failures=await api.transfer(draft,sources,signal,(sha,part)=>{
   if(!completed.has(sha))completed.set(sha,new Set());
   completed.get(sha).add(part);
   const {loaded,total}=transferProgress(draft.files,completed);
   const seconds=(performance.now()-rateStart)/1000;
   eta=seconds>=2&&loaded>start.loaded?(total-loaded)*seconds/(loaded-start.loaded):null;
   render();
  },(sha,next)=>{
   for(const row of draft.files.filter(f=>f.sha256===sha)){
    const result=next.files.find(f=>f.sha256===sha);
    if(result)row.status=result.status;
   }
   render();
  });
  signal.throwIfAborted();
  await reconcile(signal);
 }
 async function choose(files,signal){
  const draft=current(),wanted=draft&&new Set(draft.files.filter(f=>f.status==='pending').map(f=>f.sha256));
  const selected=[],warnings=[];
  if(files.length>1000)throw Error('Select up to 1,000 file entries at a time.');
  for(const [i,file] of files.entries()){
   signal.throwIfAborted();
   activity='Checking '+(i+1)+' of '+files.length+' files…';render();
   try{
    const description=await describeFile(file,signal);
    const sha256=await sourceHash(file,signal);
    signal.throwIfAborted();
    if(wanted&&!wanted.has(sha256))continue;
    sources.set(sha256,file);
    selected.push({...description,sha256});
   }catch(e){
    signal.throwIfAborted();
    warnings.push(file.name+' · '+e.message);
   }
  }
  signal.throwIfAborted();
  selection={files:selected,warnings};
  if(draft&&!selected.length)throw Error('No unchanged pending files matched. Choose the original files.');
  if(draft?.state==='uploading'){
   status.draft=await api.resume(draft,sources,signal);
   await transfer(signal);
  }
 }
 async function submit(files,targetUploadId,signal){
  const id=draftId||crypto.randomUUID();
  draftId=id;
  // A tab can disappear between manifest pages. Keep only the missing
  // manifest until seal; never persist a file, URL or access credential.
  try{localStorage.setItem(storageKey(id),JSON.stringify({files,targetUploadId}));}catch{}
  const draft=await api.create(id,files,signal,targetUploadId);
  signal.throwIfAborted();
  status.draft=draft;forget(id);
  selection={files:[],warnings:[]};
  await transfer(signal);
 }
 async function cancel(){
  const id=draftId||current()?.id;
  ++revision;task?.abort();task=null;
  if(!id){reset();activity='';render();schedule();return;}
  await run('Cancelling upload…',signal=>settle('cancel',id,signal));
 }
 function show(){
  confirmation='';
  openDialog('Add music','<section id="upload-panel"></section>');
  root=document.querySelector('#upload-panel');
  render();
  root.onchange=event=>{
   if(!event.target.files?.length)return;
   const files=[...event.target.files];
   void run('Checking files…',signal=>choose(files,signal));
  };
  root.onsubmit=event=>{
   event.preventDefault();
   const data=new FormData(event.target),playlist=data.get('playlist').trim();
   const tags=[...new Set(data.get('tags').split(',').map(t=>t.trim()).filter(Boolean))];
   const paths=new Map();
   for(const input of event.target.querySelectorAll('[data-folder]')){
    try{paths.set(input.dataset.folder,folderDestination(input.value));}
    catch(err){
     input.closest('details').open=true;
     error=err.message;render();input.focus();return;
    }
   }
   const files=selection.files.map(({provisional,...file})=>({...file,path:paths.get(file.path)??file.path,...(playlist?{playlist}:{}),...(tags.length?{tags}:{})}));
   if(tags.length>32||tags.some(tag=>tag.length>80||/[\\/\u0000-\u001f\u007f]/.test(tag)||tag==='.'||tag==='..')){
    error='Use up to 32 tags of up to 80 characters, without slashes.';render();return;
   }
   void run('Confirming your collection…',signal=>submit(files,data.get('targetUploadId')||undefined,signal));
  };
  root.onclick=event=>{
   const command=event.target.closest('[data-upload]')?.dataset;
   if(!command)return;
   const {upload:action,hash:sha256}=command;
   if(action==='files'||action==='folder')return root.querySelector('#upload-'+action).click();
   if(action==='reset'){reset();render();schedule();return;}
   if(action==='cancel')return void cancel();
   if(action==='refresh'){error='';return void refresh();}
   if(action==='resume')return void run('Resuming…',async signal=>{
    const saved=JSON.parse(localStorage.getItem(storageKey(draftId))||'null');
    if(!saved)throw Error('Resume from the original browser or cancel and select your collection again.');
    await submit(saved.files,saved.targetUploadId,signal);
   });
   if(action==='retry'||action==='skip')void run('Updating files…',async signal=>{
    const row=current().files.find(row=>row.sha256===sha256);
    if(action==='skip'||row.status==='failed'){
     const result=await api.send(action,draftId,{sha256},signal);
     status.draft=result.draft;
    }
    failures.delete(sha256);
    if(action==='retry'){
     status.draft=await api.resume(current(),sources,signal);
     await transfer(signal);
    }else await reconcile(signal);
   });
  };
  void refresh();
 }
 trigger.onclick=show;
 window.addEventListener('online',refresh);
 document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refresh();});
 window.addEventListener('beforeunload',event=>{
  if(task&&activity!=='Starting analysis…'){event.preventDefault();event.returnValue=true;}
 });
 void refresh();
}
