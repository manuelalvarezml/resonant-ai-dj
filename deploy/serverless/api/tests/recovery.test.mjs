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
