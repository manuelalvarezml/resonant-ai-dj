import {personalCatalog,personalView} from './personal.mjs';
import {organize,importedFolders} from './folder-service.mjs';
import {collectionAcceptance} from './accept.mjs';
import {uploads} from './uploads.mjs';
import {land,submission,authenticated,milestones,profileSignals} from './funnel.mjs';
import {createMixJobs} from './mixes.mjs';
import {libraryDirectory,stateOwner,jobScope,ownsJob} from './libraries.mjs';
import {recordEvents,adminAnalytics,countAccess} from './analytics.mjs';
import {createProfileStore} from './profile.mjs';
import {createHash,randomBytes,createSign,timingSafeEqual} from 'node:crypto';
import {mailReady,requestReset,resetPassword,requestCode,verifyCode} from './recovery.mjs';
import {createAccounts,publicUser,verifyGoogle,identityKey} from './accounts.mjs';
export const canonical=value=>JSON.stringify(Array.isArray(value)?value.map(v=>JSON.parse(canonical(v))):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,JSON.parse(canonical(value[k]))])):value).replace(/[\u007f-\uffff]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
export const sha=value=>createHash('sha256').update(value).digest('hex');
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const terminal=new Set(['succeeded','needs_clarification','failed','expired','outcome_unknown','dispatch_failed']);
const fail=(status,message)=>{throw Object.assign(Error(message),{status});};
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const cookie=(name,value,age=86400,path='/')=>`${name}=${value}; Path=${path}; Secure; HttpOnly; SameSite=Lax; Max-Age=${age}`;
const encode=s=>Buffer.from(s).toString('base64').replaceAll('+','-').replaceAll('=','_').replaceAll('/','~');
export function signedCookies(origin,keyPairId,privateKey,expires,path='/'){
 const policy=JSON.stringify({Statement:[{Resource:origin+path+'*',Condition:{DateLessThan:{'AWS:EpochTime':expires}}}]});
 const signature=createSign('RSA-SHA1').update(policy).sign(privateKey);
 return [cookie('CloudFront-Policy',encode(policy),86400,path),cookie('CloudFront-Signature',encode(signature),86400,path),cookie('CloudFront-Key-Pair-Id',keyPairId,86400,path)];
}
const clearPath=path=>['CloudFront-Policy','CloudFront-Signature','CloudFront-Key-Pair-Id'].map(name=>cookie(name,'',0,path));
export function playlistRequest(body,member){
 if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['prompt','tracks','clarifications','estimator_profile','releaseId','idempotencyKey'].includes(k))||typeof body.prompt!=='string'||!body.prompt.trim()||body.prompt.length>4000||!uuid.test(body.idempotencyKey??'')||!Array.isArray(body.tracks)||!body.tracks.length||body.tracks.length>member.size)fail(400,'Invalid playlist request.');
 const ids=new Set();const tracks=body.tracks.map(row=>{const saved=member.get(row?.id);if(!saved||row.sha256!==saved.sha256||ids.has(row.id))fail(400,'Invalid library selection.');ids.add(row.id);return{id:row.id,sha256:saved.sha256};});
 const profile=body.estimator_profile??'reference';if(!['reference','quality','music2emo','musicnn-dance','supervised'].includes(profile))fail(400,'Invalid estimator profile.');
 const answers=body.clarifications??[];if(!Array.isArray(answers)||answers.length>3||answers.some(a=>!a||Object.keys(a).some(k=>!['question','answer'].includes(k))||typeof a.question!=='string'||!a.question.trim()||a.question.length>500||typeof a.answer!=='string'||!a.answer.trim()||a.answer.length>1000))fail(400,'Invalid clarification.');
 return{prompt:body.prompt,tracks,clarifications:answers,estimator_profile:profile};
}
export function createHandler({db,objects,uploadStore,dispatch,dispatchMix,secrets,config,googleKeys,sendCode,mailAvailable=()=>process.env.AWS_LAMBDA_FUNCTION_NAME?mailReady():false,now=()=>Math.floor(Date.now()/1000)}){
 const directory=libraryDirectory(config);
 const scopes=new Map(directory.configs.map(c=>[c.libraryId,{
  config:c,members:new Map(c.tracks.map(t=>[t.id,t])),
  mixJobs:createMixJobs({db,objects,dispatchMix,config:c,now})
 }]));
 const clearMedia=()=>directory.paths.flatMap(clearPath);
 async function accessFor(user){
  const original=directory.access(user);
  const record=directory.dual&&uploadStore?await db.get('LIBRARY#'+user.id):null;
  const personal=personalCatalog(user,record,config,original);
  const access=personal?{...original,libraries:[original.libraries[0],personal.descriptor]}:original;
  return {access,personal,original};
 }
 function issueMedia(origin,access,values,user){
  const grants=directory.grants(access,user);
  return directory.paths.flatMap(path=>grants.includes(path)
   ?signedCookies(origin,config.keyPairId,values.signingKey,now()+86400,path):clearPath(path));
 }
 const allowedOrigins=new Set([config.origin,...(config.additionalOrigins??[])]);
 const accounts=createAccounts(db,now);
 const upload=uploads({db,store:uploadStore,now,preview:args=>organize({...args,personalUserId:config.personalUserId}),
  accept:collectionAcceptance(uploadStore,args=>organize({...args,personalUserId:config.personalUserId}))});
 const cookieValue=(event,headers,name)=>(event.cookies??[headers.cookie??'']).join(';').split(';').map(x=>x.trim()).find(x=>x.startsWith(name+'='))?.slice(name.length+1);
 async function sessionFor(user,origin,values){
  const token=randomBytes(32).toString('base64url'),csrf=randomBytes(32).toString('base64url'),expires=now()+30*86400;
  await db.put({pk:'SESSION#'+sha(token),sk:'META',userId:user.id,authVersion:user.authVersion??0,csrf,expires,ttl:expires});
  const {access,original}=await accessFor(user);
  const media=issueMedia(origin,original,values,user);
  return response(200,{csrf,expiresAt:expires*1000,user:publicUser(user),...access},[cookie('__Host-resonant_session',token,30*86400),...media]);
 }
 const response=(status,body,cookies)=>({statusCode:status,headers:{'content-type':'application/json','cache-control':'private,no-store','x-content-type-options':'nosniff'},...(cookies?{cookies}:{}),body:JSON.stringify(body)});
 async function googleIdentity(event,headers,body){
  const auth=await db.get('AUTH#CONFIG'),nonce=cookieValue(event,headers,'__Host-resonant_nonce');
  if(!auth?.googleClientId)fail(503,'Google sign-in is not configured yet. Use email and password.');
  if(!nonce||nonce.length!==43||typeof body.credential!=='string'||body.credential.length>10000)fail(401,'Restart Google sign-in.');
  const saved=await db.get('NONCE#'+sha(nonce));if(!saved||saved.used||saved.ttl<=now())fail(401,'Restart Google sign-in.');
  const g=await verifyGoogle(body.credential,auth.googleClientId,nonce,googleKeys);
  try{await db.update({pk:saved.pk,sk:'META'},'SET #used = :yes','attribute_not_exists(#used) AND #ttl > :now',{'#used':'used','#ttl':'ttl'}, {':yes':true,':now':now()});}catch(e){if(db.conditional(e))fail(401,'Restart Google sign-in.');throw e;}
  return g;
 }
 async function expire(job){
  if(!job||terminal.has(job.status)||job.deadline>now())return job;
  const status=job.providerStarted?'outcome_unknown':'expired';
  try{await db.update({pk:job.pk,sk:'META'},'SET #s = :s','#s IN (:a,:b,:c) AND deadline <= :now',{'#s':'status'},{':s':status,':a':'dispatching',':b':'queued',':c':'running',':now':now()});}catch(e){if(!db.conditional(e))throw e;}
  return await db.get(job.pk);
 }
 async function send(job){
  if(job.status!=='dispatching')return{id:job.id};
  try{await dispatch({jobId:job.id,releaseId:job.releaseId});}
  catch{fail(503,'Dispatch could not be confirmed. Retry this request with the same request key.');}
  try{await db.update({pk:job.pk,sk:'META'},'SET #s = :queued','#s = :dispatching',{'#s':'status'},{':queued':'queued',':dispatching':'dispatching'});}catch(e){if(!db.conditional(e))throw e;}
  return{id:job.id};
 }
 async function submit(body,owner,{config:catalog,members}){
  if(body.releaseId!==catalog.releaseId)fail(409,'The library changed. Refresh before creating a playlist.');
  const active=await db.get('CONFIG#ACTIVE');if(!active?.enabled||active.releaseId!==config.releaseId)fail(503,'PlaylistIQ is temporarily unavailable. Library playback is still available.');
  const request=playlistRequest(body,members),digest=sha(canonical(request));
  const hex=sha(stateOwner(catalog,owner)+'\n'+body.idempotencyKey).slice(0,32),id=[hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
  const pk='JOB#'+id;
  let job=await db.get(pk);
  if(job){if(!ownsJob(catalog,job,owner)||job.requestSha256!==digest)fail(409,'This request key was already used for different inputs.');if(job.ttl<=now())fail(410,'This request has expired. Start a new request.');return send(await expire(job));}
  await objects.immutableRequest('requests/'+id+'.json',request,digest);
  const stamp=now(),day=new Date(stamp*1000).toISOString().slice(0,10),month=day.slice(0,7);
  job={pk,sk:'META',id,owner,...jobScope(catalog),releaseId:catalog.releaseId,requestSha256:digest,status:'dispatching',created:stamp,deadline:stamp+1020,ttl:stamp+86400};
  for(let slot=0;slot<3;slot++){
   const slotPK='SLOT#'+slot,old=await db.get(slotPK);let previous;
   if(old?.jobId){previous=await expire(await db.get('JOB#'+old.jobId));if(old.deadline>stamp&&(!previous||!terminal.has(previous.status)))continue;}
   const guard=old?.jobId?'jobId = :old':'attribute_not_exists(jobId)';
   const operations=[{Put:{Item:job,ConditionExpression:'attribute_not_exists(pk)'}},
    {Update:{Key:{pk:slotPK,sk:'META'},UpdateExpression:'SET jobId = :id, deadline = :deadline',ConditionExpression:guard,ExpressionAttributeValues:{':id':id,':deadline':job.deadline,...(old?.jobId?{':old':old.jobId}:{})}}},
    ...[[`DAY#${day}`,30,stamp+172800],[`MONTH#${month}`,900,stamp+5356800]].map(([counter,limit,ttl])=>({Update:{Key:{pk:counter,sk:'META'},UpdateExpression:'SET #n = if_not_exists(#n,:zero) + :one, #ttl = :ttl',ConditionExpression:'attribute_not_exists(#n) OR #n < :limit',ExpressionAttributeNames:{'#n':'count','#ttl':'ttl'},ExpressionAttributeValues:{':zero':0,':one':1,':limit':limit,':ttl':ttl}}}))];
   try{await db.transact(operations);return send(job);}catch(e){if(!db.conditional(e))throw e;const existing=await db.get(pk);if(existing){if(!ownsJob(catalog,existing,owner)||existing.requestSha256!==digest)fail(409,'Conflicting request key.');return send(await expire(existing));}}
  }
  fail(429,'The playlist request limit or queue capacity has been reached. Try again later.');
 }
 return async event=>{
  try{
   const values=await secrets();
   const headers=Object.fromEntries(Object.entries(event.headers??{}).map(([k,v])=>[k.toLowerCase(),v]));
   if(!equal(headers['x-resonant-origin'],values.originSecret))fail(403,'Access denied.');
   const method=event.requestContext?.http?.method,path=event.rawPath;
   if(method==='POST'&&!allowedOrigins.has(headers.origin))fail(403,'Invalid request origin.');
   const bytes=event.isBase64Encoded?Buffer.from(event.body??'','base64'):Buffer.from(event.body??'');
   if(bytes.length>65536)fail(413,'Request too large.');
   let body={};if(bytes.length){if(!headers['content-type']?.toLowerCase().startsWith('application/json'))fail(415,'JSON required.');try{body=JSON.parse(bytes.toString('utf8'));}catch{fail(400,'Invalid JSON.');}}
   if(!body||typeof body!=='object'||Array.isArray(body))fail(400,'Invalid JSON object.');
   const visit=cookieValue(event,headers,'__Host-resonant_visit');
   // Measurement failures must never turn a successful login or save into an error.
   const measure=async task=>{try{return await task();}catch(error){if(!db.conditional(error))console.warn('Funnel write unavailable');}};
   if(method==='GET'&&path==='/api/auth/config'){
    const auth=await db.get('AUTH#CONFIG'),nonce=randomBytes(32).toString('base64url');
    await db.put({pk:'NONCE#'+sha(nonce),sk:'META',ttl:now()+600});
    const cookies=[cookie('__Host-resonant_nonce',nonce,600)];
    const [available,token]=await Promise.all([mailAvailable(),event.queryStringParameters?.landing==='1'?measure(()=>land(db,visit,now())):null]);
    if(token)cookies.push(cookie('__Host-resonant_visit',token,1800));
    return response(200,{passwordRecovery:available,emailCodes:available,googleClientId:auth?.googleClientId??null,nonce},cookies);
   }
   if(method==='POST'&&['/api/session/login','/api/session/signup','/api/session/google'].includes(path)){
    const throttle='LOGIN#'+sha(values.originSecret+'\n'+(headers['x-forwarded-for']?.split(',').at(-1).trim()||event.requestContext.http.sourceIp))+'#'+Math.floor(now()/300);
    try{await db.update({pk:throttle,sk:'META'},'SET #n = if_not_exists(#n,:zero) + :one, #ttl = :ttl','attribute_not_exists(#n) OR #n < :limit',{'#n':'count','#ttl':'ttl'},{':zero':0,':one':1,':ttl':now()+600,':limit':10});}catch(e){if(db.conditional(e))fail(429,'Too many sign-in attempts. Wait a few minutes.');throw e;}
    if(path==='/api/session/login'&&body.action==='request-reset'){
     if(!await mailReady())fail(503,'Email recovery is temporarily unavailable.');
     await requestReset({db,accounts,now,email:body.email});
     return response(202,{accepted:true});
    }
    if(path==='/api/session/login'&&body.action==='reset-password'){
     await resetPassword({db,now,token:body.token,password:body.password});
     return response(200,{changed:true});
    }
    await measure(()=>submission(db,visit,now()));
    const codeOptions={db,secret:values.originSecret,now,email:body.email};
    if(path==='/api/session/login'&&body.action==='request-code'){
     let outcome='failed';
     try{
      if(!await mailAvailable())fail(503,'Email is temporarily unavailable. Use Google or a password.');
      const challenge=await requestCode({...codeOptions,previous:cookieValue(event,headers,'__Host-resonant_code'),send:sendCode});
      if(challenge.pending){outcome='resumed';return response(202,challenge);}
      outcome='sent';
      return response(202,{expiresIn:600,resendIn:60},[cookie('__Host-resonant_code',challenge,600)]);
     }finally{await countAccess(db,'delivery',outcome,now());}
    }
    const signup=path.endsWith('/signup');
    const methodName=path.endsWith('/google')?'google':signup||body.action==='verify-code'?'code':'password';
    let outcome='failed',created=false;
    try{
     let user;
     if(methodName==='code'){
      if(body.action!=='verify-code')fail(400,'Verify your email with a code to create an account.');
      const email=await verifyCode({...codeOptions,browser:cookieValue(event,headers,'__Host-resonant_code'),code:body.code});
      user=await accounts.lookup('email',email);
      if(user?.disabled)fail(401,'This account is unavailable.');
      if(!user){
       user=await accounts.register({email,emailVerified:true,password:signup?body.password:undefined});
       created=true;
      }
     }else if(methodName==='google'){
      const g=await googleIdentity(event,headers,body);
      user=await accounts.lookup('google',g.sub);
      if(!user){
       if(await accounts.lookup('email',g.email.toLowerCase())){
        outcome='conflict';
        return response(409,{code:'existing_account',email:g.email,error:'Sign in with an email code or password first. Then open Account to link Google.'});
       }
       user=await accounts.register({email:g.email,googleSub:g.sub});
       created=true;
      }
      if(user.disabled)fail(401,'This account is unavailable.');
     }else user=await accounts.login(body.identifier,body.password);
     const result=await sessionFor(user,headers.origin,values);
     if(visit){
      await measure(()=>authenticated(db,visit,user,created,methodName,now()));
      result.cookies.push(cookie('__Host-resonant_visit','',0));
     }
     if(methodName==='code')result.cookies.push(cookie('__Host-resonant_code','',0));
     outcome=created?'created':'signedIn';
     return result;
    }finally{
     await countAccess(db,methodName,outcome,now());
    }
   }
   const raw=(event.cookies??[headers.cookie??'']).join(';').split(';').map(x=>x.trim()).find(x=>x.startsWith('__Host-resonant_session='))?.slice('__Host-resonant_session='.length);
   if(!raw||!/^[A-Za-z0-9_-]{43}$/.test(raw))fail(401,'Sign in to continue.');
   const session=await db.get('SESSION#'+sha(raw));
   if(!session?.userId||session.expires<=now())fail(401,'Your session has expired. Sign in again.');
   const user=await db.get('USER#'+session.userId);if(!user||user.disabled||(session.authVersion??0)!==(user.authVersion??0))fail(401,'Sign in to continue.');
   const mixManifest=method==='GET'&&/^\/api\/mixes\/[a-f0-9-]{36}\/manifest$/.test(path);
   if(!mixManifest&&!path.startsWith('/api/session')&&!equal(headers['x-resonant-user'],user.id))fail(401,'Account changed. Sign in to continue.');
   if(method==='POST'&&!equal(headers['x-resonant-csrf'],session.csrf))fail(403,'Refresh the page before retrying.');
   if(method==='POST'&&path==='/api/session/logout'){
    await db.delete(session.pk);return response(200,{signedOut:true},[cookie('__Host-resonant_session','',0),...clearMedia()]);
   }
   const owner=user.id,{access,personal,original}=await accessFor(user);
   if(method==='GET'&&path==='/api/session')return response(200,{csrf:session.csrf,expiresAt:session.expires*1000,user:publicUser(user),...access});
   // Deny legacy sessions before issuing new credentials or reading library data,
   // including historical job results, profiles, manifests and download URLs.
   if(!access.libraryAccess)return response(403,{error:'The current music library is private.'},clearMedia());
   // Native HLS cannot attach application headers. Its manifest URL includes
   // the same explicit selector and still requires an authorized session.
   const header=headers['x-resonant-library'];
   const query=mixManifest?event.queryStringParameters?.libraryId:undefined;
   const selection=header??query;
   if(directory.dual){
    if(header!==undefined&&query!==undefined&&header!==query)fail(400,'Conflicting library selection.');
    if(selection!==undefined&&!access.libraries.some(c=>c.id===selection))fail(403,'Library access denied.');
    const shared=path.startsWith('/api/session/')||path==='/api/events'||path==='/api/admin/analytics';
    if(selection===undefined&&!shared)fail(400,'Select a library before continuing.');
   }
   if(method==='POST'&&path==='/api/session/refresh'){
    const expires=now()+30*86400;await db.update({pk:session.pk,sk:'META'},'SET expires = :expiry, #ttl = :expiry','expires > :now',{'#ttl':'ttl'},{':expiry':expires,':now':now()});
    return response(200,{csrf:session.csrf,expiresAt:expires*1000,user:publicUser(user),...access},[cookie('__Host-resonant_session',raw,30*86400),...issueMedia(headers.origin,original,values,user)]);
   }
   if(path==='/api/session/link-google'&&method==='POST'){
    // A failed provider challenge must not invalidate a valid app session.
    let g;
    try{g=await googleIdentity(event,headers,body);}
    catch(error){if(error.status===401)fail(400,'Try linking Google again.');throw error;}
    if(g.email.toLowerCase()!==user.email)fail(400,'Choose the Google account with the same email as your Resonant account.');
    if(user.googleSub===g.sub)return response(200,{linked:true});
    if(user.googleSub)fail(409,'A Google account is already linked.');
    try{await db.transact([{Put:{Item:{pk:identityKey('google',g.sub),sk:'META',userId:user.id},ConditionExpression:'attribute_not_exists(pk)'}},{Update:{Key:{pk:user.pk,sk:'META'},UpdateExpression:'SET googleSub = :sub',ConditionExpression:'googleSub = :empty',ExpressionAttributeValues:{':sub':g.sub,':empty':null}}}]);}catch(e){if(db.conditional(e))fail(409,'This Google account is already linked.');throw e;}
    return response(200,{linked:true});
   }
   if(path==='/api/uploads'&&directory.dual){
    if(!uploadStore){
     if(method==='GET')return response(200,{enabled:false,imports:[],groups:[]});
     fail(409,'New uploads are paused.');
    }
    if(owner===config.personalUserId&&user.role!=='owner')fail(403,'Personal library unavailable.');
    const legacy=owner===config.personalUserId?config.tracks:[];
    return response(200,await upload(owner,method,body,event.queryStringParameters??{},legacy));
   }
   if(path==='/api/personal'||path.startsWith('/api/personal/')){
    if(method!=='GET'||selection!=='personal'||!personal)fail(403,'Personal library unavailable.');
    return response(200,await personalView(path,owner,personal,uploadStore));
   }
   const dynamic=selection==='personal'&&personal;
   const scope=dynamic?{config:personal.catalog,members:new Map(personal.catalog.tracks.map(t=>[t.id,t])),
    mixJobs:createMixJobs({db,objects,dispatchMix,config:personal.catalog,now})}:scopes.get(directory.dual?selection??'default':undefined);
   const {mixJobs,members,config:catalog}=scope;
   const personalProfile=!!uploadStore&&path==='/api/profile'&&catalog.libraryId==='personal';
   const personalLibrary=personalProfile?personal?.record:null;
   const folders=personalProfile?await importedFolders(uploadStore,personalLibrary):null;
   const profileMembers=new Set(dynamic?personal.ids:members.keys()),profile=createProfileStore(db,profileMembers,'PROFILE#'+stateOwner(catalog,owner),
    personalProfile?{owner,folders,revision:personalLibrary?.revision}:null);
   if(!directory.dual||catalog.libraryId==='personal'&&owner===config.personalUserId)profileMembers.add('mix-house-example');
   // Explicit projection for the owner's deck view. Keep the plan, storage
   // keys, verification hashes and source versions out of public responses.
   if(method==='GET'&&path.startsWith('/api/mixes/')&&event.queryStringParameters?.view==='timeline'){
    const id=path.slice('/api/mixes/'.length);
    if(!uuid.test(id))fail(404,'Mix not found.');
    const job=await db.get('MIX#'+id);
    if(!ownsJob(catalog,job,owner)||!(job.ttl>now())||(!directory.dual&&job.releaseId!==catalog.releaseId)||
       !['complete','playable','verifying'].includes(job.status)||
       (job.status!=='complete'&&!(job.deadline>now())))fail(404,'Mix not found.');
    function timeline(plan){
     if(!plan?.segments?.every(s=>members.has(s.track_id))||!plan.transitions)fail(409,'Mix timing unavailable.');
     return {
      duration:plan.estimated_duration_s,
      segments:plan.segments.map(({track_id,start_s,end_s,start_downbeat_index,end_downbeat_index,target_bpm,source_bpm,gain_db,tempo_ramp:r,loops})=>
        ({track_id,start_s,end_s,start_downbeat_index,end_downbeat_index,target_bpm,source_bpm,gain_db,
          tempo_ramp:r?{start_s:r.start_s,end_s:r.end_s,source_bpm:r.source_bpm,target_bpm:r.target_bpm}:undefined,
          loops:loops?.map(({start_s,length_s,repeats,exit,first_section,last_section})=>({
            start_s,length_s,repeats,...(Number.isInteger(first_section)?{first_section,last_section,exit:exit===true}:{})
          }))})),
      transitions:plan.transitions.map(({style,duration_bars,handoff_fade_s,overlap_s,swap_s,hold_s,ramp_s,attack_s,entry_s,exit_s,curve,mid_s,high_s,band_s,recipe_name,fit})=>({
       style,duration_bars,handoff_fade_s,overlap_s,swap_s,hold_s,ramp_s,attack_s,entry_s,exit_s,curve,mid_s,high_s,band_s,recipe_name,fit
      }))
     };
    }
    if(job.lab){
     if(job.status!=='complete'||job.previews?.length!==(job.auditionOf?1:3))fail(409,'Mix timing unavailable.');
     return response(200,{recommendation:job.recommendation,
      previews:job.previews.map(({plan,duration_s})=>({...timeline(plan),technique:plan.technique,duration_s,
       adjustments:plan.adjustments}))});
    }
    return response(200,timeline(job.plan));
   }
   if(path==='/api/mixes'&&method==='POST')return response(202,await mixJobs.submit(body,owner));
   if(path==='/api/mixes'&&method==='GET'&&event.queryStringParameters?.view==='levels'){
    // Only admitted tracks in this session's library. The client supplies no cache key.
    const track=members.get(event.queryStringParameters.trackId);
    if(!track)fail(404,'Track not found.');
    const pk='LEVELS#1#'+owner+'#'+(catalog.libraryId??'personal')+'#'+track.sha256;
    const frames=(await db.get(pk))?.frames;
    const valid=typeof frames==='string'&&frames.length>0&&frames.length<=96000&&
      Buffer.byteLength(frames,'base64')%2===0&&Buffer.from(frames,'base64').toString('base64')===frames;
    return response(200,{version:1,frames:valid?frames:null});
   }
   if(path==='/api/mixes'&&method==='GET')return response(200,await mixJobs.list(owner,event.queryStringParameters?.view==='lab',event.queryStringParameters?.auditionOf));
   const mixMatch=path?.match(/^\/api\/mixes\/([a-f0-9-]{36})(?:\/(cancel|playback|manifest))?$/);
   if(mixMatch){const [,id,action]=mixMatch;
    if(method==='GET'&&!action&&event.queryStringParameters?.view==='prompt')
     return response(200,await mixJobs.editPrompt(id,owner));
    if(method==='GET'&&!action)return response(200,await mixJobs.status(id,owner));
    if(method==='POST'&&action==='cancel')return response(200,await mixJobs.cancel(id,owner));
    if(method==='GET'&&action==='playback')return response(200,await mixJobs.playback(id,owner,values));
    if(method==='GET'&&action==='manifest')return {statusCode:200,headers:{'content-type':'application/vnd.apple.mpegurl','cache-control':'private,no-store','x-content-type-options':'nosniff'},body:await mixJobs.manifest(id,owner,values)};
   }
   if(path==='/api/events'&&method==='POST'){
    const saved=await recordEvents(db,owner,sha(raw),body,now());
    if(body.events.some(e=>e.type==='visit'&&e.action==='open'))await measure(()=>milestones(db,owner,['visit'],now()));
    return response(200,saved);
   }
   if(path==='/api/admin/analytics'&&method==='GET'){
    if(user.role!=='owner'||(directory.dual&&owner!==config.personalUserId))fail(403,'Owner access required.');
    return response(200,await adminAnalytics(db,now(),config));
   }
   if(path==='/api/profile'&&method==='GET')return response(200,await profile.list(event.queryStringParameters?.kind??'state',event.queryStringParameters?.cursor??''));
   if(path==='/api/profile'&&method==='POST'){
    for(const op of (Array.isArray(body.operations)?body.operations:[])){if(op.type==='listen'&&/^mix:[a-f0-9-]{36}$/.test(op.trackId??'')){const j=await db.get('MIX#'+op.trackId.slice(4));if(ownsJob(catalog,j,owner))profileMembers.add(op.trackId);}}
    const applied=[];
    const saved=await profile.apply(body.operations,op=>applied.push(op));
    await measure(()=>milestones(db,owner,profileSignals(applied),now()));
    return response(200,saved);
   }
   if(method==='POST'&&path==='/api/playlist')return response(202,await submit(body,owner,scope));
   const match=path?.match(/^\/api\/jobs\/([a-f0-9-]+)$/);
   if(method==='GET'&&match&&uuid.test(match[1])){
    let job=await db.get('JOB#'+match[1]);if(!ownsJob(catalog,job,owner)||!(job.ttl>now()))fail(404,'Job not found.');
    job=await expire(job);
    if(!ownsJob(catalog,job,owner)||!(job.ttl>now()))fail(404,'Job not found.');
    if(directory.dual&&job.resultKey&&job.resultKey!=='results/'+match[1]+'.json')fail(404,'Job not found.');
    if(['succeeded','needs_clarification'].includes(job.status))return response(200,{id:job.id,status:'complete',resultUrl:await objects.resultUrl(job.resultKey),resultSha256:job.resultSha256});
    if(terminal.has(job.status))return response(200,{id:job.id,status:'failed',error:job.status==='outcome_unknown'?'The previous attempt could not be confirmed. A new retry may incur another AI charge.':'Playlist preparation did not finish. Please retry.'});
    return response(200,{id:job.id,status:'running',message:job.status==='running'?'Preparing your playlist…':'Your playlist request is queued…'});
   }
   return response(404,{error:'Not found.'});
  }catch(e){return response(e.status??503,{error:e.status?e.message:'The service is temporarily unavailable. Please retry shortly.'});}
 };
}
