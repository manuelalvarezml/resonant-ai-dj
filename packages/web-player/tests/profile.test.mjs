import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileProfileStore} from '../scripts/profile-service.mjs';
import {UserProfile} from '../src/user-profile.js';
import {validateProfileOperation,mutateProfileItem,preferencesFromItems} from '../src/profile-model.js';
import {attachListeningStats,listenedDelta} from '../src/listening-stats.js';
import {Player} from '../src/player.js';
import {characterFeatures,listeningSummary} from '../src/profile-views.js';
const op=value=>({id:randomUUID(),at:Date.now(),...value});
const memory=()=>{const map=new Map();return{get length(){return map.size;},key:i=>[...map.keys()][i],getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)};};
async function fixture(t){const dir=await mkdtemp(path.join(tmpdir(),'resonant-profile-'));t.after(()=>rm(dir,{recursive:true,force:true}));const file=path.join(dir,'account.json');return{file,store:fileProfileStore(file,new Set(['a','b','c']))};}
test('saved loves, playlists and prompt results survive store restart; retry counts once',async t=>{
 const {file,store}=await fixture(t);const listening=op({type:'listen',trackId:'a',seconds:42,starts:1,qualified:1,requestId:'request-a',playlistId:'playlist-a'});
 await store.apply([op({type:'favorite',trackId:'a',value:true}),op({type:'playlist',playlistId:'playlist-a',action:'create',name:'Evening',trackIds:['a','a','b']}),op({type:'prompt',requestId:'request-a',requestAt:1,prompt:'Warm house',status:'complete',trackIds:['a','b']}),listening]);
 const restarted=fileProfileStore(file,new Set(['a','b','c']));await restarted.apply([listening]);const {items}=await restarted.list();assert.deepEqual(preferencesFromItems(items).favorites,['a']);assert.deepEqual(preferencesFromItems(items).playlists[0].trackIds,['a','b']);assert.equal(items.find(r=>r.kind==='track-stats').seconds,42);assert.deepEqual(items.find(r=>r.kind==='request-stats').qualifiedTrackIds,['a']);assert.equal((await restarted.list('prompt')).items[0].prompt,'Warm house');
 await assert.rejects(restarted.apply([{...listening,seconds:99}]),/already used/);
});
test('concurrent playlist additions merge without stale snapshots overwriting newer tracks',async t=>{const{store}=await fixture(t);await store.apply([op({type:'playlist',playlistId:'p',action:'create',name:'List',trackIds:['a']})]);await Promise.all(['b','c'].map(id=>store.apply([op({type:'playlist',playlistId:'p',action:'add',trackIds:[id]})])));await store.apply([op({type:'playlist',playlistId:'p',action:'order',trackIds:['b','a']})]);assert.deepEqual((await store.list()).items[0].trackIds,['b','a','c']);});
test('history paginates newest first without dropping older prompts',async t=>{const{store}=await fixture(t);await store.apply(Array.from({length:105},(_,i)=>op({type:'prompt',requestId:'request-'+i,requestAt:i,prompt:'Prompt '+i,status:'requested'})));const first=await store.list('prompt'),second=await store.list('prompt',first.cursor);assert.equal(first.items.length,100);assert.equal(first.items[0].prompt,'Prompt 104');assert.equal(second.items.length,5);assert.equal(second.cursor,null);});
test('unknown tracks and invalid counters cannot enter the profile',()=>{assert.throws(()=>validateProfileOperation(op({type:'listen',trackId:'other',seconds:20}),new Set(['a'])),/Unknown track/);assert.throws(()=>validateProfileOperation(op({type:'listen',trackId:'a',seconds:-1})),/duration/);assert.throws(()=>validateProfileOperation(op({type:'favorite',trackId:'a',value:'true'})),/love/);});
test('ambiguous network acknowledgement keeps local save and retry does not double listening',async t=>{
 const{store}=await fixture(t),storage=memory();let lose=true;const client=new UserProfile({storage,request:async(url,options)=>{if(options.method==='POST'){const result=await store.apply(JSON.parse(options.body).operations);if(lose){lose=false;throw Error('Connection lost after commit');}return Response.json(result);}return Response.json(await store.list());}});t.after(()=>clearTimeout(client.timer));client.enqueue({type:'listen',trackId:'a',seconds:40,starts:1,qualified:1});await client.sync();assert.equal(client.pending().length,1);await client.sync();assert.equal(client.pending().length,0);assert.equal(client.items.find(r=>r.kind==='track-stats').seconds,40);
});
test('two tabs keep independent pending changes and cache projection',t=>{const storage=memory(),a=new UserProfile({storage}),b=new UserProfile({storage});t.after(()=>{clearTimeout(a.timer);clearTimeout(b.timer);});a.enqueue({type:'favorite',trackId:'a',value:true});b.enqueue({type:'favorite',trackId:'b',value:true});assert.equal(a.pending().length,2);assert.deepEqual(a.preferences({}).favorites.sort(),['a','b']);});
test('playlist deletion is not resurrected by delayed edits',()=>{const row=mutateProfileItem(null,op({type:'playlist',playlistId:'p',action:'create',name:'List'}),'state#playlist#p');const deleted=mutateProfileItem(row,op({type:'playlist',playlistId:'p',action:'delete'}),row.key);assert.equal(mutateProfileItem(deleted,op({type:'playlist',playlistId:'p',action:'add',trackIds:['a']}),row.key).deleted,true);});
test('seek jumps, paused time and invalid progress do not count',()=>{assert.equal(listenedDelta({position:60,previousPosition:1,elapsed:1,playing:true,seeking:false}),0);assert.equal(listenedDelta({position:2,previousPosition:1,elapsed:1,playing:false,seeking:false}),0);assert.equal(listenedDelta({position:2,previousPosition:1,elapsed:1,playing:true,seeking:true}),0);assert.equal(listenedDelta({position:2,previousPosition:1,elapsed:1,playing:true,seeking:false}),1);});
class AudioFake extends EventTarget{src='';currentTime=0;duration=600;readyState=0;paused=true;pause(){this.paused=true;this.dispatchEvent(new Event('pause'));}removeAttribute(){this.src='';this.currentTime=0;}load(){if(this.src){this.readyState=1;this.dispatchEvent(new Event('loadedmetadata'));}}async play(){this.paused=false;this.dispatchEvent(new Event('playing'));}}
test('listening keeps request attribution, excludes seeks, and counts renewal as the same visit',async t=>{
 const oldDoc=globalThis.document,oldWin=globalThis.window;globalThis.document=new EventTarget();globalThis.window=new EventTarget();t.after(()=>{globalThis.document=oldDoc;globalThis.window=oldWin;});
 const audio=new AudioFake(),p=new Player(audio,async()=>({url:'blob:test',release(){}})),events=[];let now=0;attachListeningStats(p,{enqueue:row=>events.push(row),sync:async()=>{},onError:message=>assert.fail(message)},{clock:()=>now});
 await p.setQueue([{id:'a',duration:600},{id:'b',duration:600}],0,{requestId:'prompt-a'});now+=31000;audio.currentTime=31;p.emit('progress');await p.load(31,true);now+=10000;audio.currentTime=41;p.emit('progress');audio.currentTime=200;audio.dispatchEvent(new Event('seeking'));now+=2000;audio.currentTime=202;p.emit('progress');p.toggle();await p.next();assert.equal(events.reduce((s,e)=>s+e.seconds,0),43);assert.equal(events.reduce((s,e)=>s+(e.starts??0),0),1);assert.equal(events.reduce((s,e)=>s+(e.qualified??0),0),1);assert.ok(events.every(e=>e.trackId==='a'&&e.requestId==='prompt-a'));
});
test('long background progress is split without dropping listened seconds',async t=>{const oldDoc=globalThis.document,oldWin=globalThis.window;globalThis.document=new EventTarget();globalThis.window=new EventTarget();t.after(()=>{globalThis.document=oldDoc;globalThis.window=oldWin;});let now=0;const audio=new AudioFake(),p=new Player(audio,async()=>({url:'blob:test',release(){}})),events=[];attachListeningStats(p,{enqueue:e=>events.push(e),sync:async()=>{},onError:assert.fail},{clock:()=>now});await p.setQueue([{id:'a',duration:600}]);now=400000;audio.currentTime=400;p.emit('progress');assert.equal(events.reduce((s,e)=>s+e.seconds,0),400);assert.ok(events.every(e=>e.seconds<=300));assert.equal(events.reduce((s,e)=>s+(e.starts??0),0),1);});
test('track details immediately shows five ranked characters and cosine values without provenance',()=>{const descriptors=Object.fromEntries(Array.from({length:8},(_,i)=>['d'+i,{label:'Character '+i,mean:i/10}]));const html=characterFeatures({features:{algorithms:[{algorithm_id:'semantic_audio',values:{descriptors}}]}});assert.equal((html.match(/<li>/g)||[]).length,5);assert.ok(html.indexOf('Character 7')<html.indexOf('Character 6'));assert.match(html,/0\.700/);assert.doesNotMatch(html,/<details|<summary|provenance|Character 0/);});
test('preference summaries weight BPM and artists by actual listening time',()=>{const rows=[{kind:'track-stats',id:'a',seconds:60,starts:1,qualified:1,completed:0,skipped:0},{kind:'track-stats',id:'b',seconds:180,starts:1,qualified:1,completed:0,skipped:0}];const tracks=[100,140].map((bpm,i)=>({id:i?'b':'a',title:'Track'+i,artist:'Artist'+i,features:{algorithms:[{algorithm_id:'rhythm',values:{bpm}}]}}));const s=listeningSummary(rows,tracks);assert.equal(s.averageBpm,130);assert.equal(s.artists[0][0],'Artist1');assert.equal(s.unique,2);});
test('UI edits after sync cannot mutate the saved baseline and disappear',async t=>{const{store}=await fixture(t);let visible;const client=new UserProfile({storage:memory(),onChange:p=>{visible=p;},request:async(url,options)=>Response.json(options.method==='POST'?await store.apply(JSON.parse(options.body).operations):await store.list())});t.after(()=>clearTimeout(client.timer));await client.sync();visible.playlists.push({id:'new-playlist',name:'New playlist',trackIds:['a']});client.savePreferences(visible);assert.equal(client.pending().length,1);await client.sync();assert.equal((await store.list()).items[0].name,'New playlist');});

test('only a catalog with the example can record playback of it',()=>{
 const listen=op({type:'listen',trackId:'mix-house-example',seconds:5});
 assert.throws(()=>validateProfileOperation(listen,new Set(['a'])),/Unknown track/);
 assert.equal(validateProfileOperation(listen,new Set(['mix-house-example'])),listen);
});

test('a rendered mix is listenable only with explicit ownership in this library',()=>{
 const trackId='mix:'+randomUUID(),listen=op({type:'listen',trackId,seconds:5});
 assert.throws(()=>validateProfileOperation(listen,new Set(['a'])),/Unknown track/);
 assert.throws(()=>validateProfileOperation(listen),/Unknown track/);
 assert.throws(()=>validateProfileOperation(op({type:'favorite',trackId,value:true}),new Set([trackId])),/Unknown track/);
 assert.equal(validateProfileOperation(listen,new Set([trackId])),listen);
});
