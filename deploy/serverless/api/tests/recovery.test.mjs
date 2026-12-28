import test from 'node:test';
import assert from 'node:assert/strict';
import {requestReset,resetPassword} from '../recovery.mjs';
import {verifyPassword} from '../accounts.mjs';
import {createHandler} from '../core.mjs';

test('links are limited, hashed, expiring, single use and revoke sessions',async()=>{
 let time=1000;
 const now=()=>time,user={id:'a',pk:'USER#a',passwordHash:'old',email:'test@example.org',disabled:false};
 const rows=new Map([[user.pk,user]]),tokens=[];
 const db={
  get:async pk=>structuredClone(rows.get(pk)),conditional:e=>e.message==='conditional',
  async transact([a,b]){
   if(a.Put){
    const limit=a.Put.Item;
    if(rows.get(limit.pk)?.ttl>time)throw Error('conditional');
    rows.set(limit.pk,limit);
    rows.set(b.Put.Item.pk,b.Put.Item);
   }else{
    const v=b.Update.ExpressionAttributeValues;
    if(!rows.delete(a.Delete.Key.pk)||user.passwordHash!==v[':old'])throw Error('conditional');
    user.authVersion=v[':next'];
    user.passwordHash=v[':hash'];
   }
  }
 };
 const args={db,now,accounts:{lookup:async(_,email)=>email===user.email?user:null},email:user.email,send:async(_,t)=>tokens.push(t)};
 await Promise.all([requestReset(args),requestReset(args),requestReset({...args,email:'unknown@example.org'})]);
 assert.equal(tokens.length,1);
 assert(!JSON.stringify([...rows]).includes(tokens[0]));
 const reset=token=>resetPassword({db,now,token,password:'replacement-password'});
 time+=900;
 await assert.rejects(reset(tokens[0]),{status:400});
 await requestReset(args);
 time+=301;
 await requestReset(args);
 await assert.rejects(resetPassword({db,now,token:tokens[1],password:'short'}),{status:400});
 const handler=createHandler({db,now,secrets:async()=>({originSecret:'secret'}),config:{tracks:[]}});
 const session=async()=> (await handler({rawPath:'/api/session',headers:{'x-resonant-origin':'secret'},cookies:['__Host-resonant_session='+'a'.repeat(43)],requestContext:{http:{method:'GET'}}})).statusCode;
 const {sha}=await import('../core.mjs');
 rows.set('SESSION#'+sha('a'.repeat(43)),{userId:'a',expires:5000});
 assert.equal(await session(),200);
 const race=await Promise.allSettled([reset(tokens[1]),reset(tokens[1])]);
 assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
 assert.equal(await session(),401);
 await assert.rejects(reset(tokens[1]),{status:400});
 await assert.rejects(reset(tokens[2]),{status:400});
 assert(await verifyPassword('replacement-password',user.passwordHash));
});

import {requestCode,verifyCode} from '../recovery.mjs';
function codeFixture(){
 let time=10000,code;
 const rows=new Map(),db={
  get:async pk=>structuredClone(rows.get(pk)),conditional:e=>e.message==='conditional',
  async transact(ops){
   const next=structuredClone(rows);
   for(const op of ops){
    if(op.Put){
     const value=op.Put.Item;
     if(next.get(value.pk)?.again>time)throw Error('conditional');
     next.set(value.pk,structuredClone(value));continue;
    }
    const u=op.Update,pk=u.Key.pk,v=u.ExpressionAttributeValues,r=next.get(pk)??{};
    if(v[':limit']){
     if(r.count>=v[':limit'])throw Error('conditional');
     r.count=(r.count??0)+1;
    }else{
     if(r.binding!==v[':binding']||r.tries>=v[':max']||r.ttl<=v[':now'])throw Error('conditional');
     if(v[':proof']){
      if(v[':proof']!==r.proof)throw Error('conditional');
      r.tries=5;delete r.proof;
     }else r.tries++;
    }
    next.set(pk,r);
   }
   rows.clear();for(const [k,r] of next)rows.set(k,r);
  }
 };
 const args={db,secret:'fixture',now:()=>time,email:'example@example.org',send:async(_,n)=>{code=n;}};
 return {rows,advance:s=>time+=s,request:async(patch={})=>{
  const browser=await requestCode({...args,...patch});
  return {browser,code,verify:(patch={})=>verifyCode({...args,browser,code,...patch})};
 }};
}
test('codes are random, browser-bound, rate limited, expiring and consumed atomically',async()=>{
 const f=codeFixture();
 await assert.rejects(f.request({email:'user@example.org\nBcc:other@example.org'}),{status:400});
 const a=await f.request();
 assert.match(a.code,/^\d{6}$/);
 assert(!JSON.stringify([...f.rows]).includes(a.browser));
 assert(!JSON.stringify([...f.rows]).includes('@'));
 await assert.rejects(f.request(),{status:429});
 const resumed=await f.request({previous:a.browser});
 assert.deepEqual(resumed.browser,{pending:true,resendIn:60,expiresIn:600});
 await assert.rejects(a.verify({browser:'x'.repeat(43)}),{status:400});
 await assert.rejects(a.verify({email:'other@example.org'}),{status:400});
 f.advance(60);
 const b=await f.request();
 await assert.rejects(a.verify(),{status:400});
 const results=await Promise.allSettled([b.verify(),b.verify()]);
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
 f.advance(60);
 const c=await f.request();
 f.advance(600);
 await assert.rejects(c.verify(),{status:400});
});
test('five incorrect codes exhaust a challenge and send failure does not return a challenge',async()=>{
 const f=codeFixture(),a=await f.request();
 for(let i=0;i<5;i++)await assert.rejects(a.verify({code:a.code==='111111'?'222222':'111111'}),{status:400});
 await assert.rejects(a.verify(),{status:400});
 f.advance(61);
 await assert.rejects(f.request({send:async()=>{throw Error('provider');}}),{status:503});
});
