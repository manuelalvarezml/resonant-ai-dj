import {createHash,createSign} from 'node:crypto';
import {stateOwner,jobScope,ownsJob} from './libraries.mjs';
import {labRecipes} from './lab-recipes.mjs';
const sha=x=>createHash('sha256').update(x).digest('hex');
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const terminal=new Set(['complete','failed','cancelled','expired']);
const editStages=new Set(['interpreting','preparing','rendering','stitching','verifying','saving']);
function editStage(job){
 if(job.status==='dispatching')return 'queued';
 if(job.status==='preparing')return editStages.has(job.editStage)?job.editStage:'starting';
 // A final status always wins over the last worker update, including on cancellation.
 return undefined;
}
const fail=(status,message)=>{throw Object.assign(Error(message),{status});};
const encode=x=>Buffer.from(x).toString('base64').replaceAll('+','-').replaceAll('=','_').replaceAll('/','~');
export function mixSignature(origin,prefix,keyPairId,key,expires){
 const policy=JSON.stringify({Statement:[{Resource:origin+'/'+prefix+'*',Condition:{DateLessThan:{'AWS:EpochTime':expires}}}]});
 return new URLSearchParams({Policy:encode(policy),Signature:encode(createSign('RSA-SHA1').update(policy).sign(key)),'Key-Pair-Id':keyPairId}).toString();
}
const validPrompt=value=>typeof value==='string' && value.length<=1000 && !!value.trim() && value.isWellFormed();
// Only describe validated operations. Do not echo a private prompt or raw model response.
function description(edit) {
 const changes=[];
 const bars=n=>n+' bar'+(n===1?'':'s');
 const cue=v=>(v.occurrence===-1?'last '+v.label:v.label+' '+v.occurrence)+', bar '+v.bar;
 for(const key of ['outgoing','incoming'])if(edit[key])changes.push(key+' '+cue(edit[key]));
 const range=edit.sectionLoop;
 if(range){
   const sections=range.first===range.last?'section '+range.first:'sections '+range.first+'–'+range.last;
   changes.push(range.deck+' loop · '+sections+' × '+(range.repeats+1)+' passes · '+(range.exit?'exit after loop':'continue after loop'));
 }
 const loop=edit.loop;
 if(loop)changes.push(loop.deck+' loop from '+(loop.label?cue(loop):'bar '+loop.bar)+
    ' ('+bars(loop.bars)+' × '+loop.repeats+' extra)');
 if(edit.removeLoop)changes.push('loop removed');
 if(edit.blendBars)changes.push(bars(edit.blendBars)+' of overlap');
 if(edit.bassAfterBars)changes.push('bass after '+bars(edit.bassAfterBars));
 if(edit.fadeBars)changes.push(bars(edit.fadeBars)+' to fade out');
 return changes.join(' · ');
}
export function createMixJobs({db,objects,dispatchMix,config,now}){
 const origin=config.mixOrigin??config.origin;
 const members=new Set(config.tracks.map(t=>t.id));
 const validTracks=ids=>Array.isArray(ids)&&ids.length>=2&&ids.length<=10&&
  new Set(ids).size===ids.length&&ids.every(id=>members.has(id));
 // A revision must own a verified copy of the mix so it can be edited even
 // after its parent expires. Never use a legacy plan to regenerate the set.
 const editable=j=>!j.lab&&j.status==='complete'&&j.ttl>now()+900&&j.releaseId===config.releaseId&&
  !!j.prefix&&j.plan?.engine==='section-eq-v1'&&validTracks(j.trackIds)&&
  j.plan.segments?.length===j.trackIds.length&&j.trackIds.every((id,i)=>j.plan.segments[i].track_id===id)&&
  j.plan.transitions?.length===j.trackIds.length-1&&/^[a-f0-9]{64}$/.test(j.verification?.hashes?.['mix.m4a']??'');
 const indexFor=(owner,lab,parent)=>parent?'LABTRY#'+owner+'#'+parent:(lab?'LABINDEX#':'MIXINDEX#')+owner;
 const publicJob=j=>({
  id:j.id,title:j.title,status:j.status,created:j.created,duration_s:j.duration_s??null,
  available_s:j.available_s??0,error:j.error??null,warnings:j.warnings??[],expiresAt:j.ttl*1000,
  editable:editable(j),
  ...(j.lab?{lab:true,trackIds:j.trackIds,rendering:j.rendering}:{}),
  ...(j.lab&&j.recipes?{recipes:labRecipes(j.recipes,!!j.auditionOf)}:{}),
  ...(j.lab&&j.auditionOf?{auditionOf:j.auditionOf}:{}),
  ...(j.parentId?{parentId:j.parentId,rootId:j.rootId,revision:j.revision,
      transition:j.transition,editStage:editStage(j)}:{}),
  ...(j.status==='complete'&&Number.isFinite(j.editStart_s)?
      {editStart_s:j.editStart_s,editSummary:description(j.edit??{})}:{})
 });
 function readable(j,id,owner){
  if(!ownsJob(config,j,owner)||!(j.ttl>now()))return false;
  if(!config.dualLibrary)return true;
  // Never sign a prefix from another user's render or another attempt.
  return j.id===id&&validTracks(j.trackIds)&&
   (!j.prefix||(uuid.test(j.attempt)&&j.prefix==='mixes/'+owner+'/'+id+'/'+j.attempt+'/'));
 }
 async function get(id,owner){
  if(typeof id!=='string'||!uuid.test(id))fail(404,'Mix not found.');
  let j=await db.get('MIX#'+id);if(!readable(j,id,owner))fail(404,'Mix not found.');
  if(!terminal.has(j.status)&&j.deadline<=now()){
   try{await db.update({pk:j.pk,sk:'META'},'SET #s = :expired','#s = :old',{'#s':'status'},{':expired':'expired',':old':j.status});}catch(e){if(!db.conditional(e))throw e;}
   j=await db.get(j.pk);
   if(!readable(j,id,owner))fail(404,'Mix not found.');
  }
  return j;
 }
 // Persist ancestry independently of playback lifetime. New branches inherit
 // this in one step. Older jobs can still have only a parent pointer.
 async function rootFor(parent){
   const seen=new Set();
   let current=parent;
   while(!current.rootId && current.parentId){
     if(seen.has(current.id))fail(409,'This version history is unavailable.');
     seen.add(current.id);
     const previous=await db.get('MIX#'+current.parentId);
     if(!previous)return current.parentId;
     if(!ownsJob(config,previous,parent.owner))fail(404,'Mix not found.');
     current=previous;
   }
   return current.rootId??current.id;
 }
 async function send(j){if(j.status==='dispatching'){try{await dispatchMix({jobId:j.id,releaseId:j.releaseId});}catch{fail(503,'Mix dispatch was not confirmed. Retry with the same request key.');}}return publicJob(j);}
 return {
  async submit(body,owner){
   if(!config.mixEnabled||!dispatchMix)fail(503,'DJ mix creation is not enabled on this release yet.');
   const active=await db.get('CONFIG#MIX');if(!active?.enabled)fail(503,'DJ mix creation is temporarily paused.');
   if(body.releaseId!==config.releaseId)fail(409,'The library changed. Reload before creating a mix.');
   const editing=Object.hasOwn(body,'parentId');
   const lab=body.lab===true&&!editing;
   const audition=lab&&Object.hasOwn(body,'auditionOf');
   const allowed=editing?['parentId','transition','prompt','originalPrompt']:lab?['lab','trackIds','title','recipes','auditionOf']:['trackIds','title'];
   if(Object.keys(body).some(k=>!['releaseId','idempotencyKey',...allowed].includes(k))||
      typeof body.idempotencyKey!=='string'||!uuid.test(body.idempotencyKey))fail(400,'Invalid mix request.');
   let requestHash,previousHash,tempoHash,legacyHash,recipes,parentExpiry;
   if(editing){
    if(typeof body.parentId!=='string'||!uuid.test(body.parentId)||
       !Number.isInteger(body.transition)||body.transition<1||body.transition>9||
       !validPrompt(body.prompt)||(Object.hasOwn(body,'originalPrompt')&&!validPrompt(body.originalPrompt)))
     fail(400,'Choose a transition and describe your edit in up to 1000 characters.');
    const params=[config.releaseId,config.mixBuild,body.parentId,body.transition,body.prompt.trim()];
    requestHash=sha(JSON.stringify(['transition-edit-v1',...params]));
    // Keep lost-acknowledgement recovery, but an intentional new submission
    // must never return a cached bar edit for a numbered section request.
    if(/\b(?:blocks?|sections?)\s*#?\s*\d+/i.test(body.prompt)){
      previousHash=requestHash;
      requestHash=sha(JSON.stringify(['section-loop-v2',...params]));
    }
   }else{
    if(!validTracks(body.trackIds)||typeof body.title!=='string'||body.title.length>100)
     fail(400,'Choose 2–10 different library tracks and a short mix title.');
    if(lab){
     if(body.trackIds.length!==2)fail(400,'Choose two different tracks for Mix Lab.');
     const selected=audition||Object.hasOwn(body,'recipes')?labRecipes(body.recipes,audition):[];
     if(audition){
      const base=await get(body.auditionOf,owner);
      if(!base.lab||base.auditionOf||base.status!=='complete'||base.previews?.length!==3||
         base.releaseId!==config.releaseId||!body.trackIds.every((t,i)=>t===base.trackIds[i]))
       fail(409,'Open a completed comparison for this pair first.');
      parentExpiry=base.ttl;
      recipes=selected;
      requestHash=sha(JSON.stringify(['mix-lab-audition-v1',config.releaseId,config.mixBuild,base.id,body.trackIds,recipes]));
     }else if(selected.some(r=>r!=='auto')){
      recipes=selected;
      requestHash=sha(JSON.stringify(['mix-lab-recipes-v1',config.releaseId,config.mixBuild,body.trackIds,recipes]));
     }else{
      previousHash=sha(JSON.stringify(['mix-lab-v1',config.releaseId,config.mixBuild,body.trackIds]));
      requestHash=sha(JSON.stringify(['mix-lab-v2',previousHash]));
     }
    }else{
     legacyHash=sha(JSON.stringify([config.releaseId,config.mixBuild,body.trackIds]));
     previousHash=sha(JSON.stringify(['section-eq-v1',legacyHash]));
     tempoHash=sha(JSON.stringify(['tempo-dynamics-v1',legacyHash]));
     requestHash=sha(JSON.stringify(['transition-balance-v1',legacyHash]));
    }
   }
   // Only a retry with the original key may reconnect to a pre-ranking render.
   const priorHash=requestHash;
   if(!editing&&!audition)requestHash=sha(JSON.stringify(['ranked-recipes-v1',priorHash]));
   const partition=stateOwner(config,owner);
   const hex=sha(partition+'\n'+body.idempotencyKey).slice(0,32),id=`${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
   const existing=await db.get('MIX#'+id);
   if(existing){if(!ownsJob(config,existing,owner)||![requestHash,priorHash,previousHash,tempoHash,legacyHash].filter(Boolean).includes(existing.requestHash))fail(409,'This request key belongs to different inputs.');return send(await get(id,owner));}
   const cached=await db.get('MIXCACHE#'+owner+'#'+requestHash);
   if(cached?.ttl>now()){const j=await get(cached.jobId,owner);if(j.status==='complete')return publicJob(j);}
   let inputs;
   if(editing){
    const parent=await get(body.parentId,owner);
    if(!editable(parent))fail(409,'Choose a completed, verified section mix with at least 15 minutes left before expiry.');
    if(body.transition>parent.plan.transitions.length)fail(400,'Choose a transition in this mix.');
    const revision=(parent.revision??0)+1;
    const baseTitle=parent.revision?parent.title.replace(/ · Edit [0-9]+$/,''):parent.title;
    inputs={
     parentId:parent.id,rootId:await rootFor(parent),transition:body.transition,prompt:body.prompt.trim(),trackIds:parent.trackIds,
     // Preserve the user's wording independently of the resolved engine input.
     // Equivalent engine requests still reuse the first immutable recording.
     ...(body.originalPrompt!==undefined?{originalPrompt:body.originalPrompt}:{}),
     revision,title:baseTitle+' · Edit '+revision
    };
   }else inputs={rankVersion:1,...(lab?{lab:true}:{balanceVersion:1}),...(audition?{auditionOf:body.auditionOf}:{}),...(recipes?{recipes}:{}),title:body.title.trim()||'DJ mix',trackIds:body.trackIds};
   const stamp=now(),job={pk:'MIX#'+id,sk:'META',id,owner,...jobScope(config),...inputs,releaseId:config.releaseId,requestHash,status:'dispatching',created:stamp,deadline:stamp+900,ttl:parentExpiry??stamp+7*86400};
   const slot=await db.get('MIXSLOT');if(slot?.deadline>stamp){const old=await db.get('MIX#'+slot.jobId);if(old&&!terminal.has(old.status))fail(429,'A mix is rendering. Try again when it finishes.');}
   const day=new Date(stamp*1000).toISOString().slice(0,10);
   const ops=[{Put:{Item:job,ConditionExpression:'attribute_not_exists(pk)'}},{Put:{Item:{pk:indexFor(partition,lab,job.auditionOf),sk:String(stamp)+'#'+id,data:{id,created:stamp},ttl:job.ttl}}},{Update:{Key:{pk:'MIXSLOT',sk:'META'},UpdateExpression:'SET jobId = :id, deadline = :deadline',ConditionExpression:slot?'jobId = :old':'attribute_not_exists(jobId)',ExpressionAttributeValues:{':id':id,':deadline':job.deadline,...(slot?{':old':slot.jobId}:{})}}},...[[day,10,172800],[day.slice(0,7),100,5356800]].map(([period,limit,life])=>({Update:{Key:{pk:'MIXLIMIT#'+period,sk:'META'},UpdateExpression:'SET #n = if_not_exists(#n,:zero) + :one, #ttl = :ttl',ConditionExpression:'attribute_not_exists(#n) OR #n < :limit',ExpressionAttributeNames:{'#n':'count','#ttl':'ttl'},ExpressionAttributeValues:{':zero':0,':one':1,':ttl':stamp+life,':limit':limit}}}))];
   try{await db.transact(ops);}catch(e){if(!db.conditional(e))throw e;const j=await db.get(job.pk);if(j?.requestHash===requestHash&&readable(j,id,owner))return send(j);fail(429,'The mix queue or render allowance is full. Try later.');}
   return send(job);
  },
  async list(owner,lab=false,auditionOf){
   if(auditionOf!==undefined){
    const base=await get(auditionOf,owner);
    if(!lab||!base.lab||base.auditionOf)fail(404,'Pair not found.');
   }
   const page=await db.profilePage(indexFor(stateOwner(config,owner),lab,auditionOf),'','',false);
   const jobs=await Promise.all(page.items.map(async row=>{
    try{return publicJob(await get(row.id,owner));}
    catch(e){if(e.status===404)return null;throw e;}
   }));
   return {mixes:jobs.filter(j=>j&&j.auditionOf===auditionOf)};
  },
  async editPrompt(id,owner){
   const j=await get(id,owner);
   if(!j.parentId||j.lab||j.status!=='complete'||!(j.ttl>now())||(!config.dualLibrary&&j.releaseId!==config.releaseId))
    fail(404,'Edit prompt unavailable.');
   const original=validPrompt(j.originalPrompt);
   const prompt=original?j.originalPrompt:j.prompt;
   if(!validPrompt(prompt))fail(404,'Edit prompt unavailable.');
   return {prompt,original};
  },
  async status(id,owner){return publicJob(await get(id,owner));},
  async cancel(id,owner){const j=await get(id,owner);if(!terminal.has(j.status)){try{await db.update({pk:j.pk,sk:'META'},'SET #s = :cancel','#s = :old',{'#s':'status'},{':cancel':'cancelled',':old':j.status});}catch(e){if(!db.conditional(e))throw e;}}return publicJob(await get(id,owner));},
  async playback(id,owner,values){
   const j=await get(id,owner);if(!['playable','verifying','complete'].includes(j.status)||!j.prefix)fail(409,'The mix is not ready to listen to.');
   const expires=now()+7200,signature=mixSignature(origin,j.prefix,config.keyPairId,values.signingKey,expires);
   if(j.lab){
    if(j.status!=='complete'||j.previews?.length!==(j.auditionOf?1:3))fail(409,'The previews are still rendering.');
    return {...publicJob(j),expiresAt:expires*1000,
     previewUrls:j.previews.map((_,i)=>origin+'/'+j.prefix+'preview-'+i+'.m4a?'+signature)};
   }
   return {...publicJob(j),manifestUrl:'/api/mixes/'+id+'/manifest'+(config.dualLibrary?'?libraryId='+config.libraryId:''),downloadUrl:j.status==='complete'?origin+'/'+j.prefix+'mix.m4a?'+signature:null,expiresAt:expires*1000};
  },
  async manifest(id,owner,values){
   const j=await get(id,owner);if(!['playable','verifying','complete'].includes(j.status)||!j.prefix)fail(409,'The mix is unavailable.');
   if(j.lab)fail(409,'Mix Lab previews play directly.');
   if(j.parentId)fail(409,'Edited mixes play directly from the completed M4A.');
   const text=await objects.mixManifest(j.prefix+'index.m3u8');
   const signature=mixSignature(origin,j.prefix,config.keyPairId,values.signingKey,now()+7200);
   const url=name=>{if(!/^(init\.mp4|segment-[0-9]{5}\.m4s)$/.test(name))throw Error('Invalid media name');return origin+'/'+j.prefix+name+'?'+signature;};
   return text.split('\n').map(line=>line.startsWith('#EXT-X-MAP:')?line.replace(/URI="([^"]+)"/,(_,name)=>`URI="${url(name)}"`):line&&!line.startsWith('#')?url(line):line).join('\n');
  }
 };
}
