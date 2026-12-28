import {randomBytes,createHash,createHmac,randomInt,timingSafeEqual} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {hashPassword} from './accounts.mjs';

const digest=value=>createHash('sha256').update(value).digest('hex');
const key=pk=>({pk,sk:'META'});
const invalid=()=>{throw Object.assign(Error('This link is invalid or expired. Request a new link.'),{status:400});};

// Lambda's Node 24 runtime includes the modular AWS SDK.
let sdk,client,ready=false,until=0;
async function ses(){
 sdk??=await import('@aws-sdk/client-sesv2');
 client??=new sdk.SESv2Client({region:'us-east-2',maxAttempts:1});
 return client;
}
export async function mailReady(){
 if(Date.now()<until)return ready;
 try{
  const service=await ses();
  const account=await service.send(new sdk.GetAccountCommand({}),{abortSignal:AbortSignal.timeout(1500)});
  const domain=await service.send(new sdk.GetEmailIdentityCommand({EmailIdentity:'resonant.lat'}),{abortSignal:AbortSignal.timeout(1500)});
  ready=!!(account.ProductionAccessEnabled&&account.SendingEnabled&&domain.VerifiedForSendingStatus&&domain.DkimAttributes?.Status==='SUCCESS');
 }catch(e){console.error('Recovery readiness',e.name);ready=false;}
 until=Date.now()+60000;
 return ready;
}
export async function sendReset(email,token){
 const service=await ses();
 const link='https://resonant.lat/login/index.html#reset='+token;
 const text='Use this link within 15 minutes to choose a new Resonant password. It works once.\n\n'+link+'\n\nIf you did not request this, ignore this email. Your password has not changed.';
 await service.send(new sdk.SendEmailCommand({
  FromEmailAddress:'Resonant <noreply@resonant.lat>',Destination:{ToAddresses:[email]},
  Content:{Simple:{Subject:{Data:'Reset your Resonant password'},Body:{Text:{Data:text}}}}
 }),{abortSignal:AbortSignal.timeout(3000)});
}

export async function requestReset({db,accounts,now,email,send=sendReset}){
 const minimum=delay(1000);
 try{
  if(typeof email!=='string'||email.length>254)return;
  email=email.trim().toLowerCase();
  if(!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email))return;
  const user=await accounts.lookup('email',email);
  if(!user?.passwordHash||user.disabled||user.email!==email)return;
  const token=randomBytes(32).toString('base64url');
  const expires=now()+900;
  // One delivery per account per five minutes, independent of IP.
  await db.transact([
   {Put:{Item:{...key('RESET_LIMIT#'+user.id),ttl:now()+300},ConditionExpression:'attribute_not_exists(pk) OR #ttl <= :now',ExpressionAttributeNames:{'#ttl':'ttl'},ExpressionAttributeValues:{':now':now()}}},
   {Put:{Item:{...key('RESET#'+digest(token)),userId:user.id,version:user.authVersion??0,expires,ttl:expires},ConditionExpression:'attribute_not_exists(pk)'}}]);
  await send(email,token);
 }catch(e){
  if(!db.conditional(e))console.error('Recovery request failed',e.name);
 }finally{await minimum;}
}

export async function resetPassword({db,now,token,password}){
 if(typeof token!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(token))invalid();
 const pk='RESET#'+digest(token),ticket=await db.get(pk);
 if(!ticket||ticket.expires<=now())invalid();
 const user=await db.get('USER#'+ticket.userId);
 if(!user?.passwordHash||user.disabled||(user.authVersion??0)!==ticket.version)invalid();
 const passwordHash=await hashPassword(password);
 try{
  await db.transact([
   {Delete:{Key:key(pk),ConditionExpression:'#exp > :now',ExpressionAttributeNames:{'#exp':'expires'},ExpressionAttributeValues:{':now':now()}}},
   {Update:{Key:key(user.pk),UpdateExpression:'SET passwordHash = :hash, authVersion = :next',
    ConditionExpression:'passwordHash = :old AND #disabled = :no AND (attribute_not_exists(authVersion) OR authVersion = :version)',
    ExpressionAttributeNames:{'#disabled':'disabled'},ExpressionAttributeValues:{':old':user.passwordHash,':hash':passwordHash,':no':false,':version':ticket.version,':next':ticket.version+1}}}
  ]);
 }catch(e){if(db.conditional(e))invalid();throw e;}
}

// The code and a separate, random HttpOnly browser challenge are both required.
// Keep only keyed digests in the short-lived records, never the mailbox or code.
async function deliverCode(email,code){
 const service=await ses();
 const text=`Your Resonant sign-in code is ${code}.\n\nEnter it in the browser where you requested it. It expires in 10 minutes and works once. Never share it. If you didn’t request a code, ignore this email.`;
 await service.send(new sdk.SendEmailCommand({
  FromEmailAddress:'Resonant <noreply@resonant.lat>',Destination:{ToAddresses:[email]},
  Content:{Simple:{Subject:{Data:'Your Resonant sign-in code'},Body:{Text:{Data:text}}}}
 }),{abortSignal:AbortSignal.timeout(5000)});
}
function codeError(status,message){throw Object.assign(Error(message),{status});}
function mailbox(value){
 const email=typeof value==='string'?value.trim().toLowerCase():'';
 if(email.length>254||!/^[-a-z0-9.!#$%&'*+/=?^_`{|}~]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email))
  codeError(400,'Enter a valid email address.');
 return email;
}
const mac=(secret,...parts)=>createHmac('sha256',secret).update(JSON.stringify(['resonant-code-v1',...parts])).digest('hex');
const codeKey=(secret,email)=>key('MAILCODE#'+mac(secret,email));
function budget(pk,limit,ttl){
 return {Update:{Key:key(pk),UpdateExpression:'SET #ttl = :ttl ADD #n :one',
  ConditionExpression:'attribute_not_exists(#n) OR #n < :limit',
  ExpressionAttributeNames:{'#ttl':'ttl','#n':'count'},ExpressionAttributeValues:{':ttl':ttl,':one':1,':limit':limit}}};
}
export async function requestCode({db,secret,now,email,previous,send=deliverCode}){
 email=mailbox(email);
 const stamp=now(),browser=randomBytes(32).toString('base64url'),code=String(randomInt(1000000)).padStart(6,'0');
 const id=codeKey(secret,email),binding=digest(browser);
 const item={...id,binding,proof:mac(secret,email,browser,code),tries:0,again:stamp+60,ttl:stamp+600};
 try{
  await db.transact([
   {Put:{Item:item,ConditionExpression:'attribute_not_exists(pk) OR #again <= :now',
    ExpressionAttributeNames:{'#again':'again'},ExpressionAttributeValues:{':now':stamp}}},
   budget(id.pk+'#'+Math.floor(stamp/3600),6,stamp+7200),
   budget('MAILBUDGET#'+Math.floor(stamp/86400),100,stamp+172800)
  ]);
 }catch(error){
  if(db.conditional(error)&&typeof previous==='string'&&previous.length===43){
   const active=await db.get(id.pk);
   if(active?.binding===digest(previous)&&active.tries<5&&active.ttl>now()&&active.again>now()){
    return {pending:true,resendIn:active.again-now(),expiresIn:active.ttl-now()};
   }
  }
  if(db.conditional(error))codeError(429,'Please wait a minute before requesting another code. If you’ve reached the limit, use Google or a password.');
  throw error;
 }
 try{await send(email,code);}
 catch{
  // Keep the cooldown on delivery failures to bound repeated sends.
  codeError(503,'We couldn’t send the code. Try again in a minute or use another sign-in method.');
 }
 return browser;
}
export async function verifyCode({db,secret,now,email,browser,code}){
 const reject=()=>codeError(400,'That code is incorrect or expired. Use the latest code in the browser where you requested it.');
 email=mailbox(email);
 if(typeof code!=='string'||!/^\d{6}$/.test(code)||typeof browser!=='string'||!/^[-\w]{43}$/.test(browser))reject();
 const id=codeKey(secret,email),ticket=await db.get(id.pk);
 if(!ticket||ticket.binding!==digest(browser)||ticket.ttl<=now()||ticket.tries>=5)reject();
 const proof=mac(secret,email,browser,code);
 const ok=timingSafeEqual(Buffer.from(ticket.proof),Buffer.from(proof));
 const guard={Key:id,ConditionExpression:'#binding = :binding AND #ttl > :now AND #tries < :max',
  ExpressionAttributeNames:{'#binding':'binding','#ttl':'ttl','#tries':'tries'},
  ExpressionAttributeValues:{':binding':ticket.binding,':now':now(),':max':5}};
 if(ok){
  guard.ConditionExpression+=' AND #proof = :proof';
  guard.ExpressionAttributeNames['#proof']='proof';
  guard.ExpressionAttributeValues[':proof']=proof;
  guard.UpdateExpression='SET #tries = :max REMOVE #proof';
 }else{
  guard.UpdateExpression='ADD #tries :one';
  guard.ExpressionAttributeValues[':one']=1;
 }
 try{await db.transact([{Update:guard}]);}
 catch(error){if(db.conditional(error))reject();throw error;}
 if(!ok)reject();
 return email;
}
