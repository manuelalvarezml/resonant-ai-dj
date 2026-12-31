import {funnelReport} from './funnel.mjs';
const fail=(status,message)=>{throw Object.assign(Error(message),{status});};
export const views=new Set(['library','favorites','playlists','playlist','analysis','playlistiq','mixes','lab','status','account']);
export async function recordEvents(db,userId,sessionId,body,now){
 if(!Array.isArray(body.events)||!body.events.length||body.events.length>20)fail(400,'Invalid event batch.');
 const clean=body.events.map(e=>{
  if(!e||!['view','click','error','visit'].includes(e.type)||!views.has(e.view)||!/^[a-z0-9_-]{1,64}$/.test(e.action??'')||!/^[a-f0-9-]{36}$/.test(e.id??'')||!Number.isSafeInteger(e.at)||Math.abs(e.at-now*1000)>86400000)fail(400,'Invalid product event.');
  return{id:e.id,at:e.at,type:e.type,view:e.view,action:e.action,session:sessionId.slice(0,16)};
 });
 try{await db.update({pk:`EVENTLIMIT#${userId}#${Math.floor(now/86400)}`,sk:'META'},'SET #n = if_not_exists(#n,:zero) + :one, #ttl = :ttl','attribute_not_exists(#n) OR #n < :limit',{'#n':'count','#ttl':'ttl'},{':zero':0,':one':1,':limit':300,':ttl':now+172800});}catch(e){if(db.conditional(e))fail(429,'Event limit reached.');throw e;}
 for(const data of clean){try{await db.transact([{Put:{Item:{pk:'EVENTS#'+userId,sk:'event#'+data.at+'#'+data.id,ttl:now+90*86400,data},ConditionExpression:'attribute_not_exists(pk)'}}]);}catch(e){if(!db.conditional(e))throw e;}}
 return{saved:clean.map(e=>e.id)};
}
async function all(db,pk,prefix,limit=5000){let cursor='',items=[];do{const p=await db.profilePage(pk,prefix,cursor,false);items.push(...p.items);cursor=p.cursor;}while(cursor&&items.length<limit);return{items,truncated:!!cursor};}
// Fixed server-side buckets only. No credentials, IPs, user IDs or client event names.
const methods={delivery:['sent','failed'],code:['created','signedIn','failed'],google:['created','signedIn','conflict','failed'],signup:['created','failed'],password:['signedIn','failed']};
const accessKey=day=>'ACCESS#'+day;
export async function countAccess(db,method,outcome,now){
 if(!Object.hasOwn(methods,method)||!methods[method].includes(outcome))return;
 const day=Math.floor(now/86400);
 try{
  await db.update({pk:accessKey(day),sk:'META'},'SET #ttl = :expiry ADD #metric :one',undefined,
   {'#ttl':'ttl','#metric':method+'_'+outcome},{':expiry':(day+8)*86400,':one':1});
 }catch{ /* An analytics write must never change the authentication result. */ }
}
async function accessSummary(db,now){
 const days=await Promise.all(Array.from({length:7},(_,i)=>db.get(accessKey(Math.floor(now/86400)-i))));
 return Object.fromEntries(Object.entries(methods).map(([method,outcomes])=>[method,
  Object.fromEntries(outcomes.map(outcome=>[outcome,days.reduce((n,d)=>n+(d?.[method+'_'+outcome]??0),0)]))]));
}
export async function adminAnalytics(db,now,config={}){
 const users=(await all(db,'USERS','',20)).items,rows=[];
 for(const u of users){
  const legacy='PROFILE#'+u.id,keys=config.dualLibrary?[legacy+'#default']:[legacy];
  if(config.dualLibrary&&u.id===config.personalUserId)keys.push(legacy);
  const aggregate=async prefix=>{
   const pages=await Promise.all(keys.map(key=>all(db,key,prefix)));
   return {items:pages.flatMap(page=>page.items),truncated:pages.some(page=>page.truncated)};
  };
  const state=await aggregate('state#'),prompts=await aggregate('prompt#'),events=await all(db,'EVENTS#'+u.id,'event#',1000);
  const listens=state.items.filter(i=>i.kind==='track-stats'),recent=events.items.filter(e=>e.at>(now-90*86400)*1000),counts={};for(const e of recent){const key=e.type+':'+e.view+':'+e.action;counts[key]=(counts[key]??0)+1;}
  const activeDays=new Set(recent.filter(e=>e.at<=now*1000&&e.at>=now*1000-7*86400000).map(e=>Math.floor(e.at/86400000))).size;
  rows.push({signupMethod:u.signupMethod??'unknown',activeDays,id:u.id,username:u.username,role:u.role,seconds:listens.reduce((n,i)=>n+i.seconds,0),starts:listens.reduce((n,i)=>n+i.starts,0),qualified:listens.reduce((n,i)=>n+i.qualified,0),completed:listens.reduce((n,i)=>n+i.completed,0),skipped:listens.reduce((n,i)=>n+i.skipped,0),playlists:state.items.filter(i=>i.kind==='playlist'&&!i.deleted).length,prompts:prompts.items.length,events:recent.length,eventCounts:counts,recentPath:recent.slice(0,100).reverse(),truncated:state.truncated||prompts.truncated||events.truncated});
 }
 const listeners=rows.filter(r=>r.role==='listener');
 const activation=['google','email','unknown','code'].map(method=>{
  const group=listeners.filter(r=>r.signupMethod===method);
  return {method,listeners:group.length,played:group.filter(r=>r.qualified>0).length,
   searched:group.filter(r=>r.prompts>0).length,saved:group.filter(r=>r.playlists>0).length,
   returned:group.filter(r=>r.activeDays>=2).length};
 });
 return{funnel:await funnelReport(db,users,now),access:await accessSummary(db,now),activation,users:rows,generatedAt:now*1000,retentionDays:90,totals:{users:rows.length,seconds:rows.reduce((n,r)=>n+r.seconds,0),prompts:rows.reduce((n,r)=>n+r.prompts,0),events:rows.reduce((n,r)=>n+r.events,0)}};
}
