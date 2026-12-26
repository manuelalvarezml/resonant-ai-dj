import test from 'node:test';
import assert from 'node:assert/strict';
import {mixFlow} from '../src/playlist-mixes.js';
import {beatMarkers,laneWindow} from '../src/mix-timeline.js';
import {UserProfile} from '../src/user-profile.js';

test('align measured ticks on the render clock, preserving drift, cue and stretch',()=>{
  const track={features:{algorithms:[{algorithm_id:'rhythm',values:{
    beats_s:[3,4,5.02,6,7,8],downbeats_s:[4,8]
  }}]}};
  const clip={track,start:10,end:12,cue:4,rate:2};
  const beats=beatMarkers(clip);
  assert.deepEqual(beats.map(b=>b.time),[10,10.51,11,11.5]);
  assert.deepEqual(beats.map(b=>b.bar),[true,false,false,false]);
  const a=laneWindow(clip,11,6),b=laneWindow({...clip,start:11,end:19},11,6);
  assert.equal(a.x(11),.5);
  assert.equal(a.x(11),b.x(11));
  assert.equal(a.to,12);
  assert.equal(b.from,11);
  assert.ok(laneWindow(clip,11.2,6).x(11)<.5);
});

test('one submission across navigation, no redirect when the response arrives',async()=>{
  let finish;
  const calls=[];
  const flow=mixFlow({
    navigate:()=>calls.push('navigate'),refresh:()=>calls.push('refresh'),report:assert.fail,
    create:()=>new Promise(resolve=>{calls.push('create');finish=resolve;})
  });
  const started=flow.start(['a','b'],'Example');
  assert.equal(flow.pending.title,'Example');
  await flow.start(['a','b'],'Example');
  finish({id:'reused-job'});
  await started;
  assert.equal(flow.pending,null);
  assert.equal(flow.focusId,'reused-job');
  assert.deepEqual(calls,['navigate','create','navigate','refresh']);
});

function profile(t){
  const data=new Map(),errors=[],recovered=[];
  const storage={get length(){return data.size;},key:i=>[...data.keys()][i],
    getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)};
  const client=new UserProfile({storage,onError:e=>errors.push(e),onRecovered:e=>recovered.push(e)});
  t.after(()=>clearTimeout(client.timer));
  return {client,errors,recovered};
}

test('lost profile acknowledgement and refresh retry the same saves without a false warning',async t=>{
  const {client,errors}=profile(t);
  client.recordPrompt({requestId:'test',status:'complete',trackIds:['a','b']});
  const writes=[];
  let reads=0;
  client.api=async(query,operations)=>{
    if(operations){
      writes.push(JSON.stringify(operations));
      if(writes.length===1)throw new TypeError('Failed to fetch');
      return {saved:operations.map(op=>op.id)};
    }
    if(++reads===1)throw new DOMException('timeout','TimeoutError');
    return {items:[]};
  };
  await Promise.all([client.sync(),client.sync()]);
  assert.equal(writes.length,2);
  assert.equal(writes[0],writes[1]);
  assert.equal(reads,2);
  assert.deepEqual(client.pending(),[]);
  assert.deepEqual(errors,[]);
});

test('refresh failures retry with an empty outbox and clear only their own notice',async t=>{
  const {client,errors,recovered}=profile(t);
  client.api=async()=>{throw new TypeError('Failed to fetch');};
  await client.sync();
  assert.ok(client.timer);
  assert.match(errors[0],/refresh/);
  assert.doesNotMatch(errors[0],/saved/);
  client.api=async()=>({items:[]});
  await client.sync();
  assert.deepEqual(recovered,errors);
});
