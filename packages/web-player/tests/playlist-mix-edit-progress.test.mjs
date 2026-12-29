import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {editing, editLabel, editProgress, visibleOverlap} from '../src/edit-progress.js';

const input={parentId:'original',transition:5,prompt:'a private prompt'};
const job={parentId:'original',transition:5,id:'child',status:'preparing',editStage:'rendering'};
const complete={...job,status:'complete'};
function fixture({saved,request,submit=async()=>job}) {
  const page=new EventTarget(),win=new EventTarget(),events=[];
  let stored=saved;
  page.documentElement={toggleAttribute(name,on){assert.equal(name,'data-editing-mix');page.busy=on;}};
  win.sessionStorage={getItem:()=>stored,setItem:(key,s)=>{stored=s;},removeItem:()=>{stored=null;}};
  const tracker=editProgress({request,submit,sessionKey:'owner/release',page,win});
  tracker.subscribe(next=>events.push(next));
  return {tracker,events,win,page,stored:()=>stored};
}
async function until(check) {
  for(let n=0;n<100 && !check();n++) await delay(5);
  assert.ok(check());
}

test('only the targeted overlap is marked, clipped to the waveform viewport',()=>{
  const join={start:80,end:100};
  assert.deepEqual(visibleOverlap(join,0,200),{left:.4,width:.1});
  assert.deepEqual(visibleOverlap(join,78,4),{left:.5,width:.5});
  assert.deepEqual(visibleOverlap(join,85,4),{left:0,width:1});
  assert.deepEqual(visibleOverlap(join,99,4),{left:0,width:.25});
  assert.equal(visibleOverlap(join,70,10),null);
  assert.equal(visibleOverlap(join,100,4),null);
  assert.equal(visibleOverlap(null,72,40),null);
});

test('worker stages are distinct and no intermediate stages are invented',async()=>{
  const stages=['starting','interpreting','preparing','rendering','stitching','verifying','saving'];
  assert.equal(new Set(stages.map(editStage=>editLabel({...job,editStage}))).size,stages.length);
  assert.equal(editing({...job,parentId:null}),false);
  const {tracker,events,page,stored}=fixture({request:async()=>complete});
  await tracker.start(input);
  assert.equal(page.busy,true);
  assert.deepEqual(JSON.parse(stored()),{id:'child',parentId:'original',transition:5});
  await assert.rejects(tracker.start(input),/already/);
  await until(()=>!page.busy);
  assert.deepEqual(events.map(j=>j.status),['submitting','preparing','complete']);
  assert.equal(stored(),null);
  tracker.resume(job);
  assert.equal(tracker.job,complete);
});

test('reload and return recover one job without replay, even after a transient outage',async()=>{
  let reads=0,posts=0;
  const {tracker,page,stored}=fixture({
    saved:JSON.stringify({id:'child',parentId:'original',transition:5}),
    submit:async()=>{posts++;},
    request:async path=>{
      assert.equal(path,'/api/mixes/child');
      if(++reads===1) throw Error('Offline');
      return reads===2?job:complete;
    }
  });
  await until(()=>reads===1);
  assert.match(editLabel(tracker.job),/Reconnecting/);
  page.dispatchEvent(new Event('visibilitychange'));
  await until(()=>tracker.job===job);
  page.dispatchEvent(new Event('visibilitychange'));
  await until(()=>tracker.job===complete);
  assert.equal(reads,3);
  assert.equal(posts,0);
  assert.equal(stored(),null);
});

test('a delayed response cannot replace a newer completion after focus',async()=>{
  let late,reads=0;
  const {tracker,win,page}=fixture({request:()=>++reads===1?new Promise(resolve=>{late=resolve;}):complete});
  tracker.resume(job);
  await until(()=>late);
  win.dispatchEvent(new Event('focus'));
  await until(()=>tracker.job===complete);
  late(job);
  await delay(5);
  assert.equal(tracker.job,complete);
  assert.equal(page.busy,false);
});

test('cancellation targets only the revision and clears tracking',async()=>{
  const calls=[];
  const {tracker,page,stored}=fixture({request:async(path,body)=>{
    calls.push([path,body]);
    return {...job,status:'cancelled'};
  }});
  await tracker.start(input);
  await tracker.cancel();
  assert.equal(page.busy,false);
  assert.equal(stored(),null);
  assert.deepEqual(calls,[['/api/mixes/child/cancel',{}]]);
});

test('failed submission, terminal errors and cached completion leave no pending edit',async()=>{
  const {tracker,page}=fixture({submit:async()=>{throw Error('Cannot fit');}});
  await assert.rejects(tracker.start(input),/Cannot fit/);
  assert.equal(page.busy,false);
  for (const status of ['expired','cancelled','failed','complete']) {
    const f=fixture({submit:async()=>({...job,status})});
    await f.tracker.start(input);
    assert.equal(f.page.busy,false);
    assert.equal(f.stored(),null);
  }
});
