import {createHash,createSign,randomUUID} from 'node:crypto';
const sha=x=>createHash('sha256').update(x).digest('hex');
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const terminal=new Set(['complete','failed','cancelled','expired']);
const fail=(status,message)=>{throw Object.assign(Error(message),{status});};
const encode=x=>Buffer.from(x).toString('base64').replaceAll('+','-').replaceAll('=','_').replaceAll('/','~');
export function mixSignature(origin,prefix,keyPairId,key,expires){
 const policy=JSON.stringify({Statement:[{Resource:origin+'/'+prefix+'*',Condition:{DateLessThan:{'AWS:EpochTime':expires}}}]});
 return new URLSearchParams({Policy:encode(policy),Signature:encode(createSign('RSA-SHA1').update(policy).sign(key)),'Key-Pair-Id':keyPairId}).toString();
}
export function createMixJobs({db,objects,dispatchMix,config,now}){
 const origin=config.mixOrigin??config.origin;
 const members=new Set(config.tracks.map(t=>t.id));
 const publicJob=j=>({id:j.id,title:j.title,status:j.status,created:j.created,duration_s:j.duration_s??null,available_s:j.available_s??0,error:j.error??null,warnings:j.warnings??[],expiresAt:j.ttl*1000});
 async function get(id,owner){
  if(!uuid.test(id??''))fail(404,'Mix not found.');
  let j=await db.get('MIX#'+id);if(!j||j.owner!==owner||j.ttl<=now())fail(404,'Mix not found.');
  if(!terminal.has(j.status)&&j.deadline<=now()){
   try{await db.update({pk:j.pk,sk:'META'},'SET #s = :expired','#s = :old',{'#s':'status'},{':expired':'expired',':old':j.status});}catch(e){if(!db.conditional(e))throw e;}
   j=await db.get(j.pk);
  }
  return j;
 }
 async function send(j){if(j.status==='dispatching'){try{await dispatchMix({jobId:j.id,releaseId:j.releaseId});}catch{fail(503,'Mix dispatch was not confirmed. Retry with the same request key.');}}return publicJob(j);}
 return {
  async submit(body,owner){
   if(!config.mixEnabled||!dispatchMix)fail(503,'DJ mix creation is not enabled on this release yet.');
   const active=await db.get('CONFIG#MIX');if(!active?.enabled)fail(503,'DJ mix creation is temporarily paused.');
   if(body.releaseId!==config.releaseId)fail(409,'The library changed. Reload before creating a mix.');
   if(Object.keys(body).some(k=>!['trackIds','title','idempotencyKey','releaseId'].includes(k))||!uuid.test(body.idempotencyKey??'')||!Array.isArray(body.trackIds)||body.trackIds.length<2||body.trackIds.length>10||new Set(body.trackIds).size!==body.trackIds.length||body.trackIds.some(id=>!members.has(id))||typeof body.title!=='string'||body.title.length>100)fail(400,'Choose 2–10 different library tracks and a short mix title.');
   const previousHash=sha(JSON.stringify([config.releaseId,config.mixBuild,body.trackIds]));
   const requestHash=sha(JSON.stringify(['section-eq-v1',previousHash]));
   const hex=sha(owner+'\n'+body.idempotencyKey).slice(0,32),id=`${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
   const existing=await db.get('MIX#'+id);
   if(existing){if(existing.owner!==owner||![requestHash,previousHash].includes(existing.requestHash))fail(409,'This request key belongs to different inputs.');return send(await get(id,owner));}
   const cached=await db.get('MIXCACHE#'+owner+'#'+requestHash);
   if(cached?.ttl>now()){const j=await get(cached.jobId,owner);if(j.status==='complete')return publicJob(j);}
   const stamp=now(),job={pk:'MIX#'+id,sk:'META',id,owner,title:body.title.trim()||'DJ mix',trackIds:body.trackIds,releaseId:config.releaseId,requestHash,status:'dispatching',created:stamp,deadline:stamp+900,ttl:stamp+7*86400};
   const slot=await db.get('MIXSLOT');if(slot?.deadline>stamp){const old=await db.get('MIX#'+slot.jobId);if(old&&!terminal.has(old.status))fail(429,'A mix is rendering. Try again when it finishes.');}
   const day=new Date(stamp*1000).toISOString().slice(0,10);
   const ops=[{Put:{Item:job,ConditionExpression:'attribute_not_exists(pk)'}},{Put:{Item:{pk:'MIXINDEX#'+owner,sk:String(stamp)+'#'+id,data:{id,created:stamp},ttl:job.ttl}}},{Update:{Key:{pk:'MIXSLOT',sk:'META'},UpdateExpression:'SET jobId = :id, deadline = :deadline',ConditionExpression:slot?'jobId = :old':'attribute_not_exists(jobId)',ExpressionAttributeValues:{':id':id,':deadline':job.deadline,...(slot?{':old':slot.jobId}:{})}}},...[[day,10,172800],[day.slice(0,7),100,5356800]].map(([period,limit,life])=>({Update:{Key:{pk:'MIXLIMIT#'+period,sk:'META'},UpdateExpression:'SET #n = if_not_exists(#n,:zero) + :one, #ttl = :ttl',ConditionExpression:'attribute_not_exists(#n) OR #n < :limit',ExpressionAttributeNames:{'#n':'count','#ttl':'ttl'},ExpressionAttributeValues:{':zero':0,':one':1,':ttl':stamp+life,':limit':limit}}}))];
   try{await db.transact(ops);}catch(e){if(!db.conditional(e))throw e;const j=await db.get(job.pk);if(j?.requestHash===requestHash&&j.owner===owner)return send(j);fail(429,'The mix queue or render allowance is full. Try later.');}
   return send(job);
  },
  async list(owner){const page=await db.profilePage('MIXINDEX#'+owner,'','',false);const jobs=await Promise.all(page.items.map(async row=>{try{return publicJob(await get(row.id,owner));}catch(e){if(e.status===404)return null;throw e;}}));return {mixes:jobs.filter(Boolean)};},
  async status(id,owner){return publicJob(await get(id,owner));},
  async cancel(id,owner){const j=await get(id,owner);if(!terminal.has(j.status)){try{await db.update({pk:j.pk,sk:'META'},'SET #s = :cancel','#s = :old',{'#s':'status'},{':cancel':'cancelled',':old':j.status});}catch(e){if(!db.conditional(e))throw e;}}return publicJob(await get(id,owner));},
  async playback(id,owner,values){
   const j=await get(id,owner);if(!['playable','verifying','complete'].includes(j.status)||!j.prefix)fail(409,'The mix is not ready to listen to.');
   const expires=now()+7200,signature=mixSignature(origin,j.prefix,config.keyPairId,values.signingKey,expires);
   return {...publicJob(j),manifestUrl:'/api/mixes/'+id+'/manifest',downloadUrl:j.status==='complete'?origin+'/'+j.prefix+'mix.m4a?'+signature:null,expiresAt:expires*1000};
  },
  async manifest(id,owner,values){
   const j=await get(id,owner);if(!['playable','verifying','complete'].includes(j.status)||!j.prefix)fail(409,'The mix is unavailable.');
   const text=await objects.mixManifest(j.prefix+'index.m3u8');
   const signature=mixSignature(origin,j.prefix,config.keyPairId,values.signingKey,now()+7200);
   const url=name=>{if(!/^(init\.mp4|segment-[0-9]{5}\.m4s)$/.test(name))throw Error('Invalid media name');return origin+'/'+j.prefix+name+'?'+signature;};
   return text.split('\n').map(line=>line.startsWith('#EXT-X-MAP:')?line.replace(/URI="([^"]+)"/,(_,name)=>`URI="${url(name)}"`):line&&!line.startsWith('#')?url(line):line).join('\n');
  }
 };
}
