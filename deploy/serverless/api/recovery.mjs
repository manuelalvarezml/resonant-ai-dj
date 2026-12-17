import {randomBytes,createHash} from 'node:crypto';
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
