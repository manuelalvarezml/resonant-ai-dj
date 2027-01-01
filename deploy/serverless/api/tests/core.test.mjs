import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,createVerify,randomUUID} from 'node:crypto';
import {hashPassword,identityKey} from '../accounts.mjs';
import {canonical,sha,signedCookies,createHandler,playlistRequest} from '../core.mjs';
const conditional=()=>Object.assign(Error('condition'),{name:'ConditionalCheckFailedException'});
const key=generateKeyPairSync('rsa',{modulusLength:2048});
class DB{
 constructor(){this.rows=new Map();}
 conditional=e=>e?.name==='ConditionalCheckFailedException';
 async get(pk){const row=this.rows.get(pk);return row?structuredClone(row):undefined;}
 async put(row){if(this.rows.has(row.pk))throw conditional();this.rows.set(row.pk,structuredClone(row));}
 async delete(pk){this.rows.delete(pk);}
 async update(Key,update,condition,names,values){
  const row=this.rows.get(Key.pk)??{...Key};
  if(names?.['#metric']){
   const metric=names['#metric'];
   row[metric]=(row[metric]??0)+1;
   row.ttl=values[':expiry'];
  }else if(names?.['#used']){
   if(row.used||!(row.ttl>values[':now']))throw conditional();
   row.used=true;
  }else if(update.includes('#n')){if((row.count??0)>=values[':limit'])throw conditional();row.count=(row.count??0)+1;row.ttl=values[':ttl'];}
  else if(update.includes('expires')){if(row.expires<=values[':now'])throw conditional();row.expires=row.ttl=values[':expiry'];}
  else if(values[':queued']){if(row.status!==values[':dispatching'])throw conditional();row.status=values[':queued'];}
  else{if(!['dispatching','queued','running'].includes(row.status)||row.deadline>values[':now'])throw conditional();row.status=values[':s'];}
  this.rows.set(Key.pk,row);
 }
 async transact(ops){
  for(const op of ops){if(op.Put&&this.rows.has(op.Put.Item.pk))throw conditional();if(op.Update){const u=op.Update,r=this.rows.get(u.Key.pk),v=u.ExpressionAttributeValues;if(v[':binding']&&(!r||r.binding!==v[':binding']||r.ttl<=v[':now']||r.tries>=5||(v[':proof']&&r.proof!==v[':proof'])))throw conditional();if(v[':limit']&&(r?.count??0)>=v[':limit'])throw conditional();if(v[':id']&&(v[':old']?r?.jobId!==v[':old']:r?.jobId))throw conditional();}}
  for(const op of ops){if(op.Put)this.rows.set(op.Put.Item.pk,structuredClone(op.Put.Item));else{const u=op.Update,r=this.rows.get(u.Key.pk)??{...u.Key},v=u.ExpressionAttributeValues;if(v[':binding'])r.tries=v[':proof']?5:r.tries+1;else if(v[':sub'])r.googleSub=v[':sub'];else if(v[':id'])Object.assign(r,{jobId:v[':id'],deadline:v[':deadline']});else Object.assign(r,{count:(r.count??0)+1,ttl:v[':ttl']});this.rows.set(r.pk,r);}}
 }
}
async function harness({send,sendCode,googleKeys,additionalOrigins=[]}={}){
 const db=new DB(),store=new Map(),events=[],secret={originSecret:'o'.repeat(40),signingKey:key.privateKey};
 for(const name of ['listener','other']){db.rows.set('USER#'+name,{pk:'USER#'+name,sk:'META',id:name,username:name,email:name+'@example.com',role:'owner',passwordHash:await hashPassword('listener-password')});db.rows.set(identityKey('username',name),{userId:name});}
 const config={additionalOrigins,releaseId:'a'.repeat(64),origin:'https://example.cloudfront.net',keyPairId:'KFIXTURE',tracks:[{id:'one',sha256:'b'.repeat(64)}]};
 db.rows.set('CONFIG#ACTIVE',{enabled:true,releaseId:config.releaseId});
 let now=2000000000;
 const handler=createHandler({db,config,googleKeys,sendCode,mailAvailable:async()=>!!sendCode,secrets:async()=>secret,now:()=>now,dispatch:async e=>{events.push(e);if(send)await send(e);},objects:{async immutableRequest(k,r,digest){if(store.has(k)&&sha(canonical(store.get(k)))!==digest)throw Object.assign(Error('conflict'),{status:409});store.set(k,structuredClone(r));},resultUrl:async k=>'https://state.s3.us-east-2.amazonaws.com/'+k}});
 const event=(path,method='GET',body,cookie,csrf)=>({rawPath:path,requestContext:{http:{method,sourceIp:'192.0.2.1'}},headers:{'x-resonant-user':'listener','x-resonant-origin':secret.originSecret,origin:config.origin,'content-type':'application/json',...(csrf?{'x-resonant-csrf':csrf}:{})},cookies:cookie?[cookie]:[],body:body?JSON.stringify(body):undefined});
 const login=await handler(event('/api/session/login','POST',{identifier:'listener',password:'listener-password'}));assert.equal(login.statusCode,200);
 const cookie=login.cookies[0].split(';')[0],csrf=JSON.parse(login.body).csrf;
 const request=()=>({releaseId:config.releaseId,idempotencyKey:randomUUID(),prompt:'música tranquila 🎶',tracks:config.tracks});
 return{db,store,events,config,handler,event,login,cookie,csrf,request,advance:n=>{now+=n;}};
}
test('canonical request bytes match Python Unicode escaping',()=>assert.equal(canonical({z:'🎶',a:'música'}),'{"a":"m\\u00fasica","z":"\\ud83c\\udfb6"}'));
test('signed cookies verify cryptographically and include expiry',()=>{const c=signedCookies('https://example.cloudfront.net','KEY',key.privateKey,123456);const decode=v=>Buffer.from(v.replaceAll('-','+').replaceAll('_','=').replaceAll('~','/'),'base64');const policy=decode(c[0].split(';')[0].split('=')[1]);const signature=decode(c[1].split(';')[0].split('=')[1]);assert.ok(createVerify('RSA-SHA1').update(policy).verify(key.publicKey,signature));assert.equal(JSON.parse(policy).Statement[0].Condition.DateLessThan['AWS:EpochTime'],123456);assert.ok(c.every(v=>v.includes('HttpOnly')&&v.includes('Secure')));});
test('duplicate concurrent submits count once and share immutable request',async()=>{const h=await harness(),r=h.request();const replies=await Promise.all([1,2].map(()=>h.handler(h.event('/api/playlist','POST',r,h.cookie,h.csrf))));assert.ok(replies.every(r=>r.statusCode===202));assert.equal(JSON.parse(replies[0].body).id,JSON.parse(replies[1].body).id);assert.equal([...h.db.rows.values()].filter(r=>r.pk?.startsWith('DAY#'))[0].count,1);assert.equal(h.store.size,1);});
test('same key with changed payload is rejected',async()=>{const h=await harness(),r=h.request();await h.handler(h.event('/api/playlist','POST',r,h.cookie,h.csrf));r.prompt='changed';assert.equal((await h.handler(h.event('/api/playlist','POST',r,h.cookie,h.csrf))).statusCode,409);});
test('three outstanding jobs prevent fourth; expired slot is reclaimed',async()=>{const h=await harness();for(let i=0;i<3;i++)assert.equal((await h.handler(h.event('/api/playlist','POST',h.request(),h.cookie,h.csrf))).statusCode,202);assert.equal((await h.handler(h.event('/api/playlist','POST',h.request(),h.cookie,h.csrf))).statusCode,429);h.advance(1021);assert.equal((await h.handler(h.event('/api/playlist','POST',h.request(),h.cookie,h.csrf))).statusCode,202);});
test('daily quota and CSRF deny before dispatch',async()=>{const h=await harness();const r=h.request();assert.equal((await h.handler(h.event('/api/playlist','POST',r,h.cookie,'wrong'))).statusCode,403);h.db.rows.set('DAY#'+new Date(2000000000*1000).toISOString().slice(0,10),{count:30});assert.equal((await h.handler(h.event('/api/playlist','POST',r,h.cookie,h.csrf))).statusCode,429);assert.equal(h.events.length,0);});
test('direct origin and foreign session cannot access a job',async()=>{const h=await harness();const e=h.event('/api/session');delete e.headers['x-resonant-origin'];assert.equal((await h.handler(e)).statusCode,403);const response=await h.handler(h.event('/api/playlist','POST',h.request(),h.cookie,h.csrf));const id=JSON.parse(response.body).id;const second=await h.handler(h.event('/api/session/login','POST',{identifier:'other',password:'listener-password'}));const foreign=h.event('/api/jobs/'+id,'GET',null,second.cookies[0].split(';')[0]);foreign.headers['x-resonant-user']='other';assert.equal((await h.handler(foreign)).statusCode,404);});
test('result URLs require ownership, and expired sessions fail',async()=>{const h=await harness();const r=await h.handler(h.event('/api/playlist','POST',h.request(),h.cookie,h.csrf));const id=JSON.parse(r.body).id;Object.assign(h.db.rows.get('JOB#'+id),{status:'succeeded',resultKey:'results/'+id+'.json',resultSha256:'c'.repeat(64)});const status=await h.handler(h.event('/api/jobs/'+id,'GET',null,h.cookie));assert.equal(JSON.parse(status.body).status,'complete');h.advance(30*86400+1);assert.equal((await h.handler(h.event('/api/jobs/'+id,'GET',null,h.cookie))).statusCode,401);});
test('invalid member hash is rejected before paid queue',async()=>{const h=await harness(),r=h.request();r.tracks[0]={id:'one',sha256:'d'.repeat(64)};assert.equal((await h.handler(h.event('/api/playlist','POST',r,h.cookie,h.csrf))).statusCode,400);assert.equal(h.events.length,0);});

test('uncertain dispatch retry reuses the job and quota admission',async()=>{let attempts=0;const h=await harness({send:async()=>{if(++attempts===1)throw Error('lost acknowledgement');}}),r=h.request();assert.equal((await h.handler(h.event('/api/playlist','POST',r,h.cookie,h.csrf))).statusCode,503);const retried=await h.handler(h.event('/api/playlist','POST',r,h.cookie,h.csrf));assert.equal(retried.statusCode,202);assert.equal(h.events[0].jobId,h.events[1].jobId);assert.equal([...h.db.rows.values()].find(r=>r.pk?.startsWith('DAY#')).count,1);});
test('monthly cap prevents admission with remaining daily capacity',async()=>{const h=await harness();h.db.rows.set('MONTH#'+new Date(2000000000*1000).toISOString().slice(0,7),{count:900});assert.equal((await h.handler(h.event('/api/playlist','POST',h.request(),h.cookie,h.csrf))).statusCode,429);assert.equal(h.events.length,0);});
test('expired paid attempt reports uncertainty without provider replay',async()=>{const h=await harness();const r=await h.handler(h.event('/api/playlist','POST',h.request(),h.cookie,h.csrf)),id=JSON.parse(r.body).id;Object.assign(h.db.rows.get('JOB#'+id),{status:'running',providerStarted:true});h.advance(1021);const reply=await h.handler(h.event('/api/jobs/'+id,'GET',null,h.cookie));assert.equal(JSON.parse(reply.body).status,'failed');assert.match(JSON.parse(reply.body).error,/another AI charge/);assert.equal(h.db.rows.get('JOB#'+id).status,'outcome_unknown');assert.equal(h.events.length,1);});
test('refresh extends access and logout removes API session',async()=>{const h=await harness();h.advance(100);const refreshed=await h.handler(h.event('/api/session/refresh','POST',{},h.cookie,h.csrf));assert.equal(refreshed.statusCode,200);assert.equal(JSON.parse(refreshed.body).expiresAt,(2000000100+30*86400)*1000);const logged=await h.handler(h.event('/api/session/logout','POST',{},h.cookie,h.csrf));assert.ok(logged.cookies.every(c=>c.includes('Max-Age=0')));assert.equal((await h.handler(h.event('/api/session','GET',null,h.cookie))).statusCode,401);});
test('bad password attempts are throttled',async()=>{const h=await harness();for(let i=0;i<9;i++)assert.equal((await h.handler(h.event('/api/session/login','POST',{identifier:'listener',password:'bad'}))).statusCode,401);assert.equal((await h.handler(h.event('/api/session/login','POST',{identifier:'listener',password:'listener-password'}))).statusCode,429);});
test('profile routes require existing authentication, same-origin POST and CSRF',async()=>{const h=await harness(),body={operations:[{id:randomUUID(),at:1,type:'favorite',trackId:'one',value:true}]};assert.equal((await h.handler(h.event('/api/profile'))).statusCode,401);assert.equal((await h.handler(h.event('/api/profile','POST',body,h.cookie,'wrong'))).statusCode,403);const foreign=h.event('/api/profile','POST',body,h.cookie,h.csrf);foreign.headers.origin='https://foreign.invalid';assert.equal((await h.handler(foreign)).statusCode,403);h.db.profilePage=async pk=>({items:[{key:pk}],cursor:null});const a=await h.handler(h.event('/api/profile','GET',null,h.cookie));const second=await h.handler(h.event('/api/session/login','POST',{identifier:'listener',password:'listener-password'}));const b=await h.handler(h.event('/api/profile','GET',null,second.cookies[0].split(';')[0]));assert.equal(a.statusCode,200);assert.deepEqual(JSON.parse(a.body),JSON.parse(b.body));});

test('custom domain signs only its own allowed origin and rejects lookalikes',async()=>{
 const h=await harness({additionalOrigins:['https://resonant.lat']});
 const e=h.event('/api/session/login','POST',{identifier:'listener',password:'listener-password'});e.headers.origin='https://resonant.lat';
 const reply=await h.handler(e);assert.equal(reply.statusCode,200);
 const raw=reply.cookies.find(c=>c.startsWith('CloudFront-Policy=')).split(';')[0].slice('CloudFront-Policy='.length);
 const policy=JSON.parse(Buffer.from(raw.replaceAll('-','+').replaceAll('_','=').replaceAll('~','/'),'base64'));
 assert.equal(policy.Statement[0].Resource,'https://resonant.lat/*');
 for(const origin of ['https://resonant.lat.evil.invalid','https://foreign.invalid','null',undefined]) {e.headers.origin=origin;assert.equal((await h.handler(e)).statusCode,403);}
 const refresh=h.event('/api/session/refresh','POST',{},h.cookie,h.csrf);refresh.headers.origin='https://resonant.lat';assert.equal((await h.handler(refresh)).statusCode,200);
});

async function issue(h,email){
 const response=await h.handler(h.event('/api/session/login','POST',{action:'request-code',email}));
 assert.equal(response.statusCode,202);
 assert.match(response.cookies[0],/^__Host-resonant_code=.+Secure; HttpOnly; SameSite=Lax; Max-Age=600$/);
 return response.cookies[0].split(';')[0];
}
test('public signup requires email proof and ignores caller-supplied owner role and provider subject',async()=>{
 let code;
 const h=await harness({sendCode:async(_,n)=>{code=n;}});
 const signup={email:'new@example.com',username:'newtester',password:'new-password-123',role:'owner',googleSub:'forged',emailVerified:true};
 assert.equal((await h.handler(h.event('/api/session/signup','POST',signup))).statusCode,400);
 const cookie=await issue(h,signup.email);
 const r=await h.handler(h.event('/api/session/signup','POST',{...signup,action:'verify-code',code},cookie));
 assert.equal(r.statusCode,200);
 const user=JSON.parse(r.body).user;
 assert.equal(user.role,'listener');
 assertNoMedia(r);
 assert.equal(h.db.rows.get('USER#'+user.id).googleSub,null);
 const login=await h.handler(h.event('/api/session/login','POST',{identifier:signup.email,password:signup.password}));
 assert.equal(JSON.parse(login.body).user.id,user.id);
});
test('legacy sessions and account-mismatched browser tabs cannot read private records',async()=>{const h=await harness();h.db.rows.set('SESSION#'+sha('a'.repeat(43)),{pk:'legacy',csrf:'legacy',expires:2000001000});assert.equal((await h.handler(h.event('/api/profile','GET',null,'__Host-resonant_session='+'a'.repeat(43)))).statusCode,401);const wrong=h.event('/api/profile','GET',null,h.cookie);wrong.headers['x-resonant-user']='other';assert.equal((await h.handler(wrong)).statusCode,401);delete wrong.headers['x-resonant-user'];assert.equal((await h.handler(wrong)).statusCode,401);});
test('analytics are owner-only and do not expose prompt or playlist contents',async()=>{const h=await harness();h.db.rows.get('USER#listener').role='listener';assert.equal((await h.handler(h.event('/api/admin/analytics','GET',null,h.cookie))).statusCode,403);h.db.rows.get('USER#listener').role='owner';h.db.profilePage=async(pk,prefix)=>({items:pk==='USERS'?[{id:'listener',username:'listener',role:'owner'}]:prefix==='prompt#'?[{prompt:'DO NOT EXPOSE',trackIds:['one']}]:prefix==='state#'?[{kind:'playlist',name:'DO NOT EXPOSE',trackIds:['one']}]:[],cursor:null});const r=await h.handler(h.event('/api/admin/analytics','GET',null,h.cookie));assert.equal(r.statusCode,200);assert.doesNotMatch(r.body,/DO NOT EXPOSE/);assert.equal(JSON.parse(r.body).totals.prompts,1);});
test('another session for the same account can recover its own PlaylistIQ job',async()=>{const h=await harness();const r=await h.handler(h.event('/api/playlist','POST',h.request(),h.cookie,h.csrf)),id=JSON.parse(r.body).id;const other=await h.handler(h.event('/api/session/login','POST',{identifier:'listener',password:'listener-password'}));assert.equal((await h.handler(h.event('/api/jobs/'+id,'GET',null,other.cookies[0].split(';')[0]))).statusCode,200);});

test('deck timing projects only mix cues and gain for active owner jobs in this release',async()=>{
 const h=await harness(), id=randomUUID();
 const request=()=>h.handler({...h.event('/api/mixes/'+id,'GET',null,h.cookie),queryStringParameters:{view:'timeline'}});
 const job={owner:'listener',ttl:2000000600,releaseId:h.config.releaseId,status:'complete',prefix:'private',
  plan:{estimated_duration_s:32,segments:[{track_id:'one',start_s:0,end_s:32,gain_db:-2,reason:'private'}],
   transitions:[{style:'clean_handoff_v1',reason:'private'}]}};
 h.db.rows.set('MIX#'+id,job);
 const response=await request();
 assert.equal(response.statusCode,200);
 assert.deepEqual(JSON.parse(response.body),{duration:32,segments:[{track_id:'one',start_s:0,end_s:32,gain_db:-2}],transitions:[{style:'clean_handoff_v1'}]});
 const eq={style:'section_eq_v1',duration_bars:16,overlap_s:32,swap_s:16,hold_s:28,ramp_s:.12,attack_s:.04};
 const ramp={start_s:4,end_s:22,source_bpm:122,target_bpm:128};
 job.plan.segments[0].tempo_ramp={...ramp,debug:'private'};
 job.plan.segments[0].source_bpm=123;
 job.plan.transitions=[{...eq,drift_p95_s:.02,reason:'private'}];
 const section=JSON.parse((await request()).body);
 assert.deepEqual(section.transitions,[eq]);
 assert.equal(section.segments[0].source_bpm,123);
 assert.deepEqual(section.segments[0].tempo_ramp,ramp);
 for(const change of [{owner:'other'},{ttl:1},{releaseId:'old'},{status:'cancelled'},{status:'playable',deadline:1}]){
  h.db.rows.set('MIX#'+id,{...job,...change});
  assert.equal((await request()).statusCode,404);
 }
});

test('explicit Google signup, single-use nonce, returning subject, and verified linking preserve accounts',async()=>{
 const {SignJWT,createLocalJWKSet,exportJWK}=await import('jose');
 const googleKeys=createLocalJWKSet({keys:[await exportJWK(key.publicKey)]});
 const h=await harness({googleKeys});
 h.db.rows.set('AUTH#CONFIG',{googleClientId:'fixture'});
 h.db.rows.set(identityKey('email','listener@example.com'),{userId:'listener'});
 h.db.rows.get('USER#listener').googleSub=null;
 async function challenge(sub,email){
  const response=await h.handler(h.event('/api/auth/config'));
  const {nonce}=JSON.parse(response.body);
  const credential=await new SignJWT({nonce,sub,email,email_verified:true})
   .setProtectedHeader({alg:'RS256'}).setIssuer('https://accounts.google.com')
   .setAudience('fixture').setIssuedAt().setExpirationTime('5m').sign(key.privateKey);
  const cookie=response.cookies[0].split(';')[0];
  return (link=false,csrf=h.csrf)=>h.handler(h.event('/api/session/'+(link?'link-google':'google'),
   'POST',{credential,role:'owner',username:'ignored!'},cookie+(link?'; '+h.cookie:''),csrf));
 }
 const first=await challenge('g1','one@example.com');
 const result=await first();
 assert.equal(result.statusCode,200);
 const user=JSON.parse(result.body).user;
 assert.match(user.username,/^dj_[a-f0-9]{12}$/);
 assert.equal(user.googleLinked,true);
 assertNoMedia(result);
 assert.equal(user.role,'listener');
 assert.equal((await first()).statusCode,401);
 const returning=await (await challenge('g1','different@example.com'))();
 assert.equal(JSON.parse(returning.body).user.id,user.id);
 const same=()=>challenge('g2','listener@example.com');
 const conflict=await (await same())();
 assert.equal(conflict.statusCode,409);
 assert.equal(JSON.parse(conflict.body).code,'existing_account');
 assert.equal(await h.db.get(identityKey('google','g2')),undefined);
 assert.equal((await (await same())(true,'wrong')).statusCode,403);
 assert.equal((await (await challenge('g3','wrong@example.com'))(true)).statusCode,400);
 assert.equal((await (await same())(true)).statusCode,200);
 assert.equal(JSON.parse((await (await same())()).body).user.id,'listener');
 const expired=await same();
 h.advance(601);
 assert.equal((await expired()).statusCode,401);
 assert.equal((await h.db.get('ACCOUNTS#COUNT')).count,1);
 const counts=[...h.db.rows.values()].find(row=>row.pk?.startsWith('ACCESS#'));
 assert.equal(counts.google_created,1);
 assert.equal(counts.google_signedIn,2);
 assert.equal(counts.google_conflict,1);
 assert.doesNotMatch(JSON.stringify(counts),/@|listener|credential/);
});

test('passwordless signup needs no username and access counter outages do not block sessions',async()=>{
 let code;
 const h=await harness({sendCode:async(_,n)=>{code=n;}});
 const update=h.db.update.bind(h.db);
 h.db.update=(key,...rest)=>{if(key.pk.startsWith('ACCESS#'))throw Error('offline');return update(key,...rest);};
 const email='x@example.com',cookie=await issue(h,email);
 const verify=()=>h.handler(h.event('/api/session/login','POST',{action:'verify-code',email,code},cookie));
 const result=await verify();
 assert.equal(result.statusCode,200);
 const user=JSON.parse(result.body).user;
 assert.match(user.username,/^dj_[a-f0-9]{12}$/);
 assert.equal((await h.db.get('USER#'+user.id)).passwordHash,null);
 assert.equal((await verify()).statusCode,400);
});
test('a verified code reopens an existing account without changing password or role',async()=>{
 let code;
 const h=await harness({sendCode:async(_,n)=>{code=n;}});
 const email='listener@example.com';
 h.db.rows.set(identityKey('email',email),{userId:'listener'});
 const before=await h.db.get('USER#listener'),cookie=await issue(h,email);
 const result=await h.handler(h.event('/api/session/login','POST',{action:'verify-code',email,code,role:'owner'},cookie));
 assert.equal(JSON.parse(result.body).user.id,'listener');
 assert.deepEqual(await h.db.get('USER#listener'),before);
});

test('authenticated mix routes enforce session, CSRF and ownership, and project loop timing only',async()=>{
 const h=await harness(), id=randomUUID();
 const job={id,owner:'listener',ttl:2000010000,releaseId:h.config.releaseId,status:'complete',
  plan:{estimated_duration_s:42,segments:[{track_id:'one',loops:[{start_s:7,length_s:2,repeats:2,secret:'private'}]}],
   transitions:[]}};
 h.db.rows.set('MIX#'+id,job);
 const timeline={...h.event('/api/mixes/'+id,'GET',null,h.cookie),queryStringParameters:{view:'timeline'}};
 assert.deepEqual(JSON.parse((await h.handler(timeline)).body).segments[0].loops,[{start_s:7,length_s:2,repeats:2}]);
 Object.assign(job.plan.segments[0].loops[0],{first_section:3,last_section:4,exit:true,join:0});
 assert.deepEqual(JSON.parse((await h.handler(timeline)).body).segments[0].loops,
  [{start_s:7,length_s:2,repeats:2,first_section:3,last_section:4,exit:true}]);
 assert.equal((await h.handler(h.event('/api/mixes/'+id,'GET',null,h.cookie))).statusCode,200);
 const edit={parentId:id,transition:1,prompt:'Blend over 8 bars.',releaseId:job.releaseId,idempotencyKey:randomUUID()};
 assert.equal((await h.handler(h.event('/api/mixes','POST',edit))).statusCode,401);
 assert.equal((await h.handler(h.event('/api/mixes','POST',edit,h.cookie))).statusCode,403);
 const foreign=h.event('/api/mixes','POST',edit,h.cookie,h.csrf);
 foreign.headers.origin='https://wrong.invalid';
 assert.equal((await h.handler(foreign)).statusCode,403);
 const manifest=h.event('/api/mixes/'+id+'/manifest','GET',null,h.cookie);
 delete manifest.headers['x-resonant-user'];
 job.owner='other';
 assert.equal((await h.handler(manifest)).statusCode,404);
 assert.equal((await h.handler(h.event('/api/mixes/'+id,'GET',null,h.cookie))).statusCode,404);
});

test('edit POST on the existing mix route dispatches one private job with immutable parent membership',async()=>{
 const db=new DB(), id=randomUUID(), token='z'.repeat(43), events=[];
 const config={origin:'https://example.invalid',tracks:[{id:'one'},{id:'two'}],mixEnabled:true,mixBuild:'build',releaseId:'release'};
 db.rows.set('CONFIG#MIX',{enabled:true});
 db.rows.set('SESSION#'+sha(token),{userId:'listener',expires:2000100000,csrf:'csrf'});
 db.rows.set('USER#listener',{id:'listener',role:'owner'});
 db.rows.set('MIX#'+id,{
  id,owner:'listener',status:'complete',title:'Mix',ttl:2000100000,releaseId:'release',trackIds:['one','two'],
  prefix:'private',verification:{hashes:{'mix.m4a':'a'.repeat(64)}},
  plan:{engine:'section-eq-v1',segments:[{track_id:'one'},{track_id:'two'}],transitions:[{}]}
 });
 const handler=createHandler({db,config,secrets:async()=>({originSecret:'edge'}),now:()=>2000000000,dispatchMix:async event=>events.push(event)});
 const reply=await handler({
  rawPath:'/api/mixes',requestContext:{http:{method:'POST'}},cookies:['__Host-resonant_session='+token],
  headers:{origin:config.origin,'content-type':'application/json','x-resonant-origin':'edge','x-resonant-user':'listener','x-resonant-csrf':'csrf'},
  body:JSON.stringify({parentId:id,transition:1,prompt:'shorten the fade',idempotencyKey:randomUUID(),releaseId:'release'})
 });
 assert.equal(reply.statusCode,202);
 assert.doesNotMatch(reply.body,/shorten the fade|private/);
 const job=JSON.parse(reply.body);
 assert.deepEqual(events,[{jobId:job.id,releaseId:'release'}]);
 assert.equal(job.parentId,id);
 assert.deepEqual(db.rows.get('MIX#'+job.id).trackIds,['one','two']);
});

test('lab timeline contains only the signed-in listener’s timing and ranked styles',async()=>{
 const h=await harness(), id=randomUUID();
 const event={...h.event('/api/mixes/'+id,'GET',null,h.cookie),queryStringParameters:{view:'timeline'}};
 const job={owner:'listener',lab:true,recommendation:'tempo',ttl:2000000600,releaseId:h.config.releaseId,
  status:'complete',prefix:'private',previews:['dip','cut','fade'].map(technique=>({
   sha256:'private',measurements:{},duration_s:25,plan:{technique,estimated_duration_s:25,
    segments:[{track_id:'one',reason:'private'}],transitions:[{entry_s:1,exit_s:7,reason:'private'}]}}))};
 h.db.rows.set('MIX#'+id,job);
 const response=await h.handler(event);
 assert.equal(response.statusCode,200);
 const data=JSON.parse(response.body);
 assert.deepEqual(data.previews.map(p=>p.technique),['dip','cut','fade']);
 assert.deepEqual(data.previews[0].transitions,[{entry_s:1,exit_s:7}]);
 assert.equal(data.recommendation,'tempo');
 assert.doesNotMatch(response.body,/private|sha256|measurements|prefix/);
 Object.assign(job.previews[1].plan,{adjustments:['Limited to eight bars.'],recipe:{hidden:'private'}});
 Object.assign(job.previews[1].plan.transitions[0],{curve:'qsin',mid_s:4.5,high_s:3.5,band_s:.2});
 const updated=await h.handler(event);
 const custom=JSON.parse(updated.body).previews[1];
 assert.deepEqual(custom.adjustments,['Limited to eight bars.']);
 assert.deepEqual(custom.transitions[0],{entry_s:1,exit_s:7,curve:'qsin',mid_s:4.5,high_s:3.5,band_s:.2});
 assert.doesNotMatch(updated.body,/private|recipe|measurements/);
 Object.assign(job.previews[0].plan.transitions[0],{recipe_name:'Hall wash',fit:'tempo'});
 const ranked=JSON.parse((await h.handler(event)).body);
 assert.equal(ranked.previews[0].transitions[0].recipe_name,'Hall wash');
 job.previews.length=1;
 assert.equal((await h.handler(event)).statusCode,409);
 job.auditionOf=randomUUID();
 const single=await h.handler(event);
 assert.equal(JSON.parse(single.body).previews.length,1);
 assert.doesNotMatch(single.body,/private|sha256|measurements|prefix/);
 job.owner='other';
 assert.equal((await h.handler(event)).statusCode,404);
});

function assertNoMedia(response){
 assert.equal(JSON.parse(response.body).libraryAccess,false);
 const media=response.cookies.filter(c=>c.startsWith('CloudFront-'));
 assert.equal(media.length,3);
 assert.ok(media.every(c=>c.includes('=;')&&c.endsWith('Max-Age=0')));
}
test('only the stored owner receives media access, including on existing sessions',async()=>{
 const h=await harness();
 assert.equal(JSON.parse(h.login.body).libraryAccess,true);
 assert.ok(h.login.cookies.some(c=>c.startsWith('CloudFront-Key-Pair-Id=KFIXTURE;')));
 const id=randomUUID();
 for(const role of ['listener',undefined]){
  h.db.rows.get('USER#listener').role=role;
  const login=await h.handler(h.event('/api/session/login','POST',{identifier:'listener',password:'listener-password',role:'owner'}));
  assertNoMedia(login);
  for(const path of ['/api/session/refresh','/api/playlist','/api/mixes','/api/profile','/api/jobs/'+id,
   '/api/mixes/'+id,'/api/mixes/'+id+'/manifest','/api/mixes/'+id+'/playback']){
   const post=['/api/session/refresh','/api/playlist'].includes(path);
   const r=await h.handler(h.event(path,post?'POST':'GET',post?h.request():null,h.cookie,h.csrf));
   assert.equal(r.statusCode,403,path);
   assert.ok(r.cookies.every(c=>c.endsWith('Max-Age=0')));
  }
  assert.equal((await h.handler(h.event('/api/mixes','POST',{},h.cookie,h.csrf))).statusCode,403);
 }
 assert.equal(h.store.size,0);
 assert.equal(h.events.length,0);
 assert.equal((await h.handler(h.event('/api/session/logout','POST',{},h.cookie,h.csrf))).statusCode,200);
});

test('only a deliberate private prompt read discloses wording to the active owner',async()=>{
 const h=await harness(),id=randomUUID(),path='/api/mixes/'+id;
 const job={id,parentId:randomUUID(),transition:2,owner:'listener',releaseId:h.config.releaseId,
   status:'complete',ttl:2000000040,originalPrompt:'My private text',prompt:'Resolved text',prefix:'private/path'};
 h.db.rows.set('MIX#'+id,job);
 const view=cookie=>h.handler({...h.event(path,'GET',null,cookie),queryStringParameters:{view:'prompt'}});
 assert.equal((await view()).statusCode,401);
 const standard=await h.handler(h.event(path,'GET',null,h.cookie));
 assert.equal(standard.statusCode,200);
 assert.doesNotMatch(standard.body,/prompt|private text|Resolved text/i);
 const result=await view(h.cookie);
 assert.equal(result.statusCode,200);
 assert.equal(result.headers['cache-control'],'private,no-store');
 assert.deepEqual(JSON.parse(result.body),{prompt:job.originalPrompt,original:true});
 h.db.rows.get('USER#listener').role='listener';
 assert.equal((await view(h.cookie)).statusCode,403);
 h.db.rows.get('USER#listener').role='owner';
 job.owner='other';
 assert.equal((await view(h.cookie)).statusCode,404);
 job.owner='listener';
 h.advance(40);
 assert.equal((await view(h.cookie)).statusCode,404);
 assert.equal(h.events.length,0);
});
