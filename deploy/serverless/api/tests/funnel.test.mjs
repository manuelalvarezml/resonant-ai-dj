import test from 'node:test';
import assert from 'node:assert/strict';
import {land,submission,authenticated,milestones,profileSignals,funnelReport} from '../funnel.mjs';

function fixture(){
 const rows=new Map();
 return {
  rows,get:async pk=>structuredClone(rows.get(pk)),
  async transact(ops){
   const next=structuredClone(rows);
   for(const op of ops){
    if(op.Put){
     const row=op.Put.Item;
     if(next.has(row.pk))throw Error('Duplicate');
     next.set(row.pk,row);
    }else{
     const {Key,ExpressionAttributeNames:n,ExpressionAttributeValues:v}=op.Update;
     const r=next.get(Key.pk)??{...Key};
     if(n['#step']){
      if(r.done||r[n['#step']]||r.ttl<=v[':now'])throw Error('Expired step');
      r[n['#step']]=v[':now'];
     }else{
      const field=n['#count'];
      r[field]=(r[field]??0)+1;
     }
     next.set(Key.pk,r);
    }
   }
   rows.clear();for(const [k,r] of next)rows.set(k,r);
  },
  async update(key,expr,condition,names,values){
   const row=rows.get(key.pk);
   for(const field of Object.values(names))row[field]??=values[':now'];
  }
 };
}
test('landing to return keeps a single ordered cohort across midnight, reloads, skips and retries',async()=>{
 const db=fixture(),start=86400*50-10,user={id:'listener',role:'listener'},report=t=>funnelReport(db,[user],start+t);
 const id=await land(db,null,start);
 assert.equal(await land(db,id,start+2),undefined);
 await submission(db,id,start+3);
 await submission(db,id,start+5);
 await authenticated(db,id,user,true,'code',start+12);
 await authenticated(db,id,user,true,'code',start+13);
 const apply=(signals,t)=>milestones(db,user.id,signals,start+t);
 await apply(['visit','playlist'],13);
 await apply(profileSignals([{type:'listen',seconds:0,starts:1,trackId:'song'},{type:'listen',seconds:20,trackId:'mix:123'}]),14);
 const early=await report(15);
 for(const k of ['landed','started','signedIn','joined','opened','anyPlaylist'])assert.equal(early[k],1,k);
 assert.equal(early.played,0);
 await apply(['play','play'],17);
 assert.equal((await report(18)).playlist,0);
 await apply(profileSignals([{type:'playlist',action:'create',name:'private'}]),19);
 await apply(['visit'],86400);
 assert.equal((await report(86400)).returned,0);
 await apply(['visit'],86400+12);
 const late=await report(86400+13);
 assert.equal(late.returned,1);
 assert.equal(late.medianSeconds,17);
 assert.equal(late.weekEligible,0);
 const mature=await report(86400*8+12);
 assert.equal(mature.weekReturns,1);
 assert.equal(mature.weekEligible,1);
 assert.equal((await report(86400*30)).joined,0);
 assert(!JSON.stringify([...db.rows]).includes(id));
 assert(!JSON.stringify(mature).includes('private'));
});
test('abandonment, expired visits and returning sign-ins never inflate new accounts',async()=>{
 const db=fixture(),user={role:'listener',id:'existing'},t=86400;
 const id=await land(db,null,t);
 const next=await land(db,id,t+1801);
 await submission(db,id,t+1802);
 await submission(db,next,t+1803);
 await authenticated(db,next,user,false,'google',t+1804);
 await milestones(db,user.id,['play','playlist'],t+1805);
 const f=await funnelReport(db,[user],t+1806);
 assert.deepEqual([f.landed,f.started,f.signedIn,f.joined,f.played],[2,1,1,0,0]);
});
