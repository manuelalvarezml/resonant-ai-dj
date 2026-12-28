// The browser token expires after 30 minutes or one sign-in. Only daily
// counters survive anonymous visits. Activation follows new listener accounts.
import {randomBytes,createHash} from 'node:crypto';
const DAY=86400,day=t=>Math.floor(t/DAY),key=pk=>({pk,sk:'META'});
const entry=id=>key('LANDING#'+createHash('sha256').update(id).digest('hex'));
const totals=t=>key('FUNNEL#'+day(t));
const listener=id=>key('JOURNEY#'+id);
const valid=id=>typeof id==='string'&&/^[-\w]{43}$/.test(id);
function increment(at,field){
 return {Update:{Key:totals(at),UpdateExpression:'SET #ttl = :ttl ADD #count :one',
  ExpressionAttributeNames:{'#ttl':'ttl','#count':field},
  ExpressionAttributeValues:{':ttl':(day(at)+31)*DAY,':one':1}}};
}
async function lookup(db,id,now){
 if(!valid(id))return;
 const row=await db.get(entry(id).pk);
 if(row?.ttl>now&&!row.done)return row;
}
export async function land(db,id,now){
 if(await lookup(db,id,now))return;
 const token=randomBytes(32).toString('base64url');
 await db.transact([{Put:{Item:{...entry(token),at:now,ttl:now+1800},ConditionExpression:'attribute_not_exists(pk)'}},increment(now,'landed')]);
 return token;
}
function stamp(row,field,now){
 return {Update:{Key:key(row.pk),UpdateExpression:'SET #step = :now',
  ConditionExpression:'attribute_not_exists(#step) AND #ttl > :now'+(field==='started'?' AND attribute_not_exists(#done)':''),
  ExpressionAttributeNames:{'#step':field,...(field==='started'?{'#done':'done'}:{}),'#ttl':'ttl'},ExpressionAttributeValues:{':now':now}}};
}
export async function submission(db,id,now){
 const row=await lookup(db,id,now);
 if(!row||row.started)return;
 await db.transact([stamp(row,'started',now),increment(row.at,'started')]);
}
export async function authenticated(db,id,user,created,method,now){
 const row=await lookup(db,id,now);
 if(!row?.started)return;
 const ops=[stamp(row,'done',now),increment(row.at,'signedIn')];
 if(created&&user.role==='listener'){
  ops.push({Put:{Item:{...listener(user.id),landing:row.at,joined:now,method,ttl:(day(row.at)+31)*DAY},ConditionExpression:'attribute_not_exists(pk)'}});
 }
 await db.transact(ops);
}
// Server receipt times only. The order of operations within a sync batch is
// preserved. No track, playlist, prompt, email or visitor ID goes in this row.
export async function milestones(db,userId,signals,now){
 if(!signals.length)return;
 const k=listener(userId),row=await db.get(k.pk);
 if(!row||row.ttl<=now)return;
 const fields=[];
 function once(name){
  if(row[name]===undefined){fields.push(name);row[name]=now;}
 }
 for(const signal of signals){
  if(signal==='visit'){
   once('opened');
   if(now>=row.joined+DAY){
    once('revisited');
    if(row.playlist!==undefined&&now>row.playlist)once('returned');
   }
  }
  if(signal==='play')once('played');
  if(signal==='playlist'){
   once('anyPlaylist');
   if(row.played!==undefined)once('playlist');
  }
 }
 if(!fields.length)return;
 const names=Object.fromEntries(fields.map(f=>['#'+f,f]));
 await db.update(k,'SET '+fields.map(f=>'#'+f+' = if_not_exists(#'+f+', :now)').join(', '),
  '#ttl > :now',{...names,'#ttl':'ttl'},{':now':now});
}
export function profileSignals(operations){
 return operations.flatMap(op=>{
  if(op.type==='listen'&&op.seconds>0&&!op.trackId.startsWith('mix:')&&op.trackId!=='mix-house-example')return ['play'];
  if(op.type==='playlist'&&op.action==='create')return ['playlist'];
  return [];
 });
}
export async function funnelReport(db,users,now){
 const first=day(now)-29;
 const days=await Promise.all(Array.from({length:30},(_,i)=>db.get('FUNNEL#'+(first+i))));
 const rows=(await Promise.all(users.filter(u=>u.role==='listener').map(u=>db.get(listener(u.id).pk))))
  .filter(r=>r&&day(r.landing)>=first&&r.landing<=now);
 const total=field=>days.reduce((sum,r)=>sum+(r?.[field]??0),0);
 const count=field=>rows.filter(r=>r[field]!==undefined).length;
 const delays=rows.filter(r=>r.played!==undefined).map(r=>r.played-r.landing).sort((a,b)=>a-b);
 const mid=Math.floor(delays.length/2);
 const mature=rows.filter(r=>now-r.joined>=8*DAY);
 return {landed:total('landed'),started:total('started'),signedIn:total('signedIn'),
  joined:rows.length,opened:count('opened'),played:count('played'),playlist:count('playlist'),
  anyPlaylist:count('anyPlaylist'),returned:count('returned'),revisited:count('revisited'),
  eligible:rows.filter(r=>r.playlist!==undefined&&now-r.joined>=DAY).length,
  medianSeconds:delays.length?Math.round((delays[mid]+delays[Math.floor((delays.length-1)/2)])/2):null,
  weekEligible:mature.length,weekReturns:mature.filter(r=>r.revisited<r.joined+8*DAY).length};
}
