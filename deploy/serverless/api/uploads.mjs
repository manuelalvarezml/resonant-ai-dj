import {randomUUID} from 'node:crypto';
import {partBytes,stagingKey} from './upload-store.mjs';

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash=/^[a-f0-9]{64}$/;
export const limits=Object.freeze({tracks:100,seconds:24000,bytes:6*1024**3});
export const empty=()=>({tracks:0,seconds:0,bytes:0});
const guard=(ok,status,message)=>{if(!ok)throw Object.assign(Error(message),{status});};
const item=(pk,fields)=>({pk,sk:'META',...fields});
const insert=Item=>({Put:{Item,ConditionExpression:'attribute_not_exists(pk)'}});
const replace=(Item,revision)=>revision==null?insert(Item):({Put:{Item,
 ConditionExpression:'revision = :r',ExpressionAttributeValues:{':r':revision}}});
const controlKey='UPLOAD#CONTROL';
const active=c=>c?.enabled===true&&c.dispatch===true&&Number.isSafeInteger(c.remainingMicros)&&
 c.remainingMicros<=30000000&&Number.isSafeInteger(c.heldMicros)&&c.heldMicros>=0&&c.remainingMicros>=c.heldMicros;
const attested=(c,now)=>active(c)&&c.trialOnly===true&&Number.isSafeInteger(c.verifiedAt)&&Number.isSafeInteger(c.expiry)&&Number.isSafeInteger(c.trialCreditsMicros)&&c.verifiedAt>now-86400&&c.verifiedAt<=now&&
 c.trialCreditsMicros>=c.remainingMicros&&c.expiry>now+2760;
const admitted=(c,owner)=>c?.audience==='trial'||c?.audience===owner;
const open=(c,now,owner)=>attested(c,now)&&admitted(c,owner)&&c.remainingMicros-c.heldMicros>=730000;
const paused='New uploads are paused. Your existing library is still available.';
const size=value=>Buffer.byteLength(JSON.stringify(value));
function clean(row){
 const {sha256,name,bytes,seconds,path='',playlist='',tags=[]}=row??{};
 const segment=v=>typeof v==='string'&&v.length>0&&v.length<=255&&v.trim()&&
  !/[\x00-\x1f\x7f/\\]/.test(v)&&v!=='.'&&v!=='..';
 guard(hash.test(sha256)&&typeof sha256==='string'&&segment(name)&&/\.(mp3|m4a|wav|flac|aiff?)$/i.test(name)&&
  Number.isSafeInteger(bytes)&&bytes>0&&bytes<=1024**3&&Number.isFinite(seconds)&&seconds>0&&seconds<=limits.seconds&&
  typeof path==='string'&&path.length<=1024&&(!path||path.split('/').every(segment))&&
  typeof playlist==='string'&&playlist.length<=80&&Array.isArray(tags)&&tags.length<=32&&
  tags.every(v=>segment(v)&&v.length<=80),400,'Check file type, path, size, duration and playlist names.');
 return {sha256,name,path,bytes,seconds:Math.ceil(seconds),playlist,tags};
}
// Bound repeated abandoned multipart transfers through the final cleanup
// interval. Five-minute bins survive draft changes but contain no filenames.
function stageTransfer(d,now,bytes){
 const slot=Math.floor(now/300);
 const recent=(d.recentTransfers??[]).filter(bin=>bin.slot>=slot-18);
 const latest=recent.at(-1);
 const bin=latest?.slot===slot?latest:{slot,bytes:0,files:0};
 bin.files++;bin.bytes+=bytes;
 if(bin!==latest)recent.push(bin);
 guard(recent.reduce((n,v)=>n+v.bytes,0)<=3*limits.bytes&&recent.reduce((n,v)=>n+v.files,0)<=3*limits.tracks,
  429,'Too many recent file transfers. Resume this upload after temporary files have been cleaned up.');
 d.recentTransfers=recent;
}
function charged(d,used){
 const sum={...used};
 for(const f of Object.values(d.entries)){
  if(['skipped','duplicate'].includes(f.status))continue;
  sum.tracks++;
  sum.seconds+=Math.ceil(f.result?.seconds??f.seconds);
  sum.bytes+=f.bytes+(/\.mp3$/i.test(f.name)?0:f.result?.bytes??Math.ceil(f.seconds*40000));
 }
 guard(Object.keys(limits).every(k=>Number.isSafeInteger(sum[k])&&sum[k]<=limits[k]),409,
  'This collection exceeds the remaining track, time or storage allowance.');
 return sum;
}
const reserve=(d,used)=>{
 const seconds=charged(d,used).seconds-used.seconds;
 return seconds?Math.max(730000,Math.ceil(130000+seconds*96)):0;
};
function funding(c,delta,now){
 guard(attested(c,now)&&c.heldMicros+delta<=c.remainingMicros,409,paused);
 return {Update:{Key:item(controlKey),UpdateExpression:'ADD heldMicros :delta',
  ConditionExpression:'#enabled = :yes AND #dispatch = :yes AND expiry > :deadline AND trialOnly = :yes AND verifiedAt = :attestation AND trialCreditsMicros = :credit AND audience = :audience AND remainingMicros = :balance AND heldMicros = :held',
  ExpressionAttributeNames:{'#enabled':'enabled','#dispatch':'dispatch'},
  ExpressionAttributeValues:{':yes':true,':deadline':now+2760,':attestation':c.verifiedAt,':credit':c.trialCreditsMicros,':audience':c.audience,':delta':delta,':balance':c.remainingMicros,':held':c.heldMicros}}};
}
const release=n=>({Update:{Key:item(controlKey),UpdateExpression:'ADD heldMicros :minus',
 ConditionExpression:'heldMicros >= :n',ExpressionAttributeValues:{':minus':-n,':n':n}}});
const draftView=d=>({id:d.id,state:d.state,revision:d.revision,targetUploadId:d.targetUploadId,
 files:d.files.map(row=>{
  const f=d.entries[row.sha256];
  return {...row,status:f.status,parts:f.parts??[],...(f.error?{error:f.error}:{})};
 })});
const tasks=(rows,work)=>Promise.all(rows.map(work));

export function uploads({db,store,now,accept,preview}){
 return async (...args)=>{
  for(let i=0;;i++){
   try{return await handle(...args);}
   catch(error){if(!error.race||i>=4)throw error;}
  }
 };
 async function handle(owner,method,body,query={},legacy=[]){
  guard(uuid.test(owner),403,'Account unavailable.');
  const t=now(),account='LIBRARY#'+owner,draftKey='UPLOAD#'+owner;
  const [control,library,current]=await Promise.all([db.get(controlKey),db.get(account),db.get(draftKey)]);
  const used=library?.used??empty();
  const enabled=!!store&&open(control,t,owner);
  const d=current&&structuredClone(current);
  const running=d&&['draft','uploading'].includes(d.state);
  const keyFor=f=>stagingKey(owner,d.id,f.sha256);
  const prepKey=f=>'PREP#'+owner+'#'+d.id+'#'+f.sha256;
  const commit=async ops=>{
   try{await db.transact(ops);}
   catch(e){if(!db.conditional(e))throw e;throw Object.assign(Error('The upload changed. Refresh its status before retrying.'),{status:409,race:true});}
  };
  const save=async(ops=[])=>{
   d.revision++;
   guard(size(d)<320000,413,'Too many names or folder tags in one collection.');
   await commit([replace(d,current.revision),...ops]);
   return {draft:draftView(d)};
  };
  async function sync(){
   if(!running)return false;
   let changed=false;
   const pending=Object.values(d.entries).filter(f=>f.status==='preparing');
   for(let i=0;i<pending.length;i+=10)await tasks(pending.slice(i,i+10),async f=>{
    const prep=await db.get(prepKey(f));
    if(prep?.attempt!==f.attempt)return;
    if(prep.status==='ready'){
     f.result=prep.result;f.status='ready';changed=true;
    }else if(prep.status==='failed'||(prep.prepUntil?prep.prepUntil+60:prep.started+3600+960)<t){
     f.status='failed';f.error='Could not prepare this file. Retry or skip it.';changed=true;
    }
   });
   return changed;
  }
  if(method==='GET'){
   const info={enabled,limits,used,uploadOrigin:store?.origin??null,groups:library?.groups??[],imports:[]};
   if(running){
    let changed=await sync();
    const file=hash.test(query.sha256)?d.entries[query.sha256]:null;
    if(store&&file?.transfer&&file.status==='pending'){
     try{file.parts=(await store.parts(keyFor(file),file.transfer)).map(p=>p.PartNumber);}
     catch(error){
      if(error.name!=='NoSuchUpload')throw error;
      file.versionId=await store.finish(keyFor(file),file.transfer,file.bytes);
      file.parts=Array.from({length:Math.ceil(file.bytes/partBytes)},(_,i)=>i+1);
     }
     changed=true;
    }
    if(changed)await save();
    info.draft=draftView(d);
   }
   const history=library?.imports??[];
   info.imports=await tasks(history.slice(-10),async rec=>{
    const job=await db.get('ANALYSIS#'+owner+'#'+rec.id);
    const {id,uploadedAt,ready,total}=rec;
    const progress=job?.progress??{};
    const visible=['updatedAt','elapsedSeconds','firstTenSeconds','firstTenRange','remainingSeconds','remainingRange','delayReason','ready','total'];
    return {id,uploadedAt,ready,total,state:job?.state??rec.state,
     ...Object.fromEntries(visible.filter(k=>Object.hasOwn(progress,k)).map(k=>[k,progress[k]]))};
   });
   return info;
  }
  guard(method==='POST'&&uuid.test(body.id)&&typeof body.id==='string',400,'Invalid upload.');
  const {action,id}=body;
  const closedKey='COLLECTION#'+owner+'#'+id;
  const closed=await db.get(closedKey);
  if(closed)return {draft:{id,state:closed.state,files:[],uploadedAt:closed.uploadedAt??null}};
  if(action==='begin'){
   if(running&&d.id===id)return {draft:draftView(d)};
   guard(!running,409,'Resume or cancel your current upload first.');
   guard(enabled,409,paused);
   guard(!body.targetUploadId||library?.groups?.some(g=>g.uploadId===body.targetUploadId),400,'Select an existing import.');
   const next=item(draftKey,{owner,id,state:'draft',started:t,expires:t+86400,revision:(current?.revision??0)+1,
    recentTransfers:current?.recentTransfers??[],entries:{},files:[],targetUploadId:body.targetUploadId??null,reservedMicros:0});
   await commit([replace(next,current?.revision),insert({pk:'UPLOAD#PENDING',sk:owner+'#'+id,expires:next.expires})]);
   return {draft:draftView(next)};
  }
  guard(running&&d.id===id,404,'Upload not found.');
  if(action==='cancel'){
   d.state='cancelled';
   const result=await save([insert(item(closedKey,{state:d.state})),...(d.reservedMicros?[release(d.reservedMicros)]:[])]);
   // Queue cleanup even if the request dies during the first abort. Lifecycle
   // handles transfers begun just before cancellation or a lost response.
   await Promise.allSettled(Object.values(d.entries).filter(f=>f.transfer).map(f=>store.abort(keyFor(f),f.transfer)));
   return result;
  }
  guard(store&&d.expires>t,409,'Upload expired. Cancel it and start again.');
  if(action==='append'){
   guard(d.state==='draft'&&Array.isArray(body.files)&&body.files.length>0&&body.files.length<=20,400,'Invalid upload page.');
   const existing=new Map([...legacy,...(library?.tracks??[])].map(row=>[row.sha256,row.id]));
   for(const raw of body.files){
    const file=clean(raw),h=file.sha256;
    const old=d.entries[h];
    guard(!old||old.bytes===file.bytes,400,'The file changed. Select it again.');
    if(!old)d.entries[h]={...file,status:existing.has(h)?'duplicate':'pending',existingId:existing.get(h)??null};
    if(!d.files.some(v=>v.sha256===h&&v.name===file.name&&v.path===file.path))d.files.push(file);
   }
   guard(d.files.length<=1000,400,'Too many playlist entries.');
   charged(d,used);
   return save();
  }
  if(action==='seal'){
   if(d.state==='uploading')return {draft:draftView(d)};
   guard(d.files.length&&enabled,409,paused);
   if(preview)await preview({owner,d,library,db,store});
   d.reservedMicros=reserve(d,used);d.state='uploading';
   return save([funding(control,d.reservedMicros,t)]);
  }
  guard(d.state==='uploading',409,'Finish selecting files first.');
  if(action==='accept'){
   guard(accept&&admitted(control,owner),409,'Upload acceptance is disabled.');
   await sync();
   guard(Object.values(d.entries).every(f=>['duplicate','ready','skipped'].includes(f.status)),409,'Retry or skip unfinished files first.');
   guard(d.files.some(v=>d.entries[v.sha256].status!=='skipped'),409,'There are no files to import.');
   const reserved=reserve(d,used);
   const ops=await accept({owner,d,library,db,legacy,used:charged(d,used),reserved,now:t});
   const retained=ops[0].Put.Item;
   const keep=retained.tracks.filter(row=>row.uploadId===id).flatMap(row=>[[row.sourceKey,row.versionId],[row.originalKey,row.originalVersionId],
    ...(row.artwork?[[row.artwork.key,row.artwork.versionId]]:[])]);
   const ref=retained.imports.at(-1).manifest;
   keep.push([ref.key,ref.versionId]);
   d.state='accepted';
   return save([funding(control,reserved-d.reservedMicros,t),insert(item(closedKey,{state:d.state,keep,uploadedAt:new Date(t*1000).toISOString()})),...ops]);
  }
  const f=d.entries[body.sha256];
  guard(hash.test(body.sha256)&&f,404,'File not found.');
  if(action==='skip'){
   f.status='skipped';
   return save();
  }
  guard(attested(control,t)&&admitted(control,owner),409,paused);
  if(action==='part'){
   guard(f.status==='pending'&&Number.isInteger(body.part)&&body.part>=1&&body.part<=Math.ceil(f.bytes/partBytes)&&
    typeof body.checksum==='string'&&/^[A-Za-z0-9+/]{43}=$/.test(body.checksum),400,'Invalid upload part.');
   if(!f.transfer){
    stageTransfer(d,t,f.bytes);
    f.transfer=await store.start(keyFor(f));
    try{await save();}catch(e){await store.abort(keyFor(f),f.transfer);throw e;}
   }
   return store.grant(keyFor(f),f.transfer,body.part,Math.min(partBytes,f.bytes-(body.part-1)*partBytes),body.checksum);
  }
  guard(['complete','retry'].includes(action)&&f.transfer&&!['duplicate','skipped'].includes(f.status),400,'Invalid file state.');
  if(['ready','preparing'].includes(f.status))return {draft:draftView(d)};
  guard(f.status!=='failed'||action==='retry',409,'Retry or skip this file.');
  guard((f.attempts??0)<3,409,'Preparation failed three times. Skip this file.');
  f.versionId??=await store.finish(keyFor(f),f.transfer,f.bytes);
  f.attempt=randomUUID();f.attempts=(f.attempts??0)+1;f.status='preparing';delete f.error;
  f.parts=Array.from({length:Math.ceil(f.bytes/partBytes)},(_,i)=>i+1);
  const {sha256,bytes,name,versionId,attempt}=f;
  await save([{Put:{Item:item(prepKey(f),{attempt,status:'preparing',started:t,ttl:t+172800})}}]);
  await store.prepare({owner,uploadId:d.id,sha256,bytes,name,versionId,attempt});
  return {draft:draftView(d)};
 };
}
