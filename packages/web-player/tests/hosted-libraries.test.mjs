import test from 'node:test';
import assert from 'node:assert/strict';
import {ServerlessTransport} from '../src/serverless.js';
import {authorizedLibraries,rememberLibrary,validateManifest} from '../src/hosted-libraries.js';
import {artworkDelivery} from '../src/artwork.js';

const origin='https://resonant.test';
const fixture=(id,hex,legacy=false)=>{
 const releaseId=hex.repeat(64),basePath=legacy?'/library/':'/library/catalogs/'+releaseId+'/';
 return {id,releaseId,trackCount:1,basePath,manifestPath:basePath+'current.json',mediaPath:legacy?'/media/':basePath+'media/'};
};
const common=fixture('default','a'),personal=fixture('personal','b',true);
function session(role='owner'){
 return {user:{id:'user-'+role,role},libraryAccess:true,libraryId:'default',
  libraries:role==='owner'?[common,personal]:[common],csrf:'token',expiresAt:Date.now()+86400000};
}
function manifest(row){
 const prefix=row.basePath==='/library/'?row.basePath+'releases/'+row.releaseId+'/':row.basePath;
 return {contract_version:'resonant-player/static-library/1',releaseId:row.releaseId,trackCount:row.trackCount,
  pages:[prefix+'page-0.json'],resultOrigin:'https://state.test'};
}
function storage(ctx){
 const previous=Object.getOwnPropertyDescriptor(globalThis,'localStorage'),db=new Map();
 Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:key=>db.get(key),setItem:(k,v)=>db.set(k,v)}});
 ctx.after(()=>{if(previous)Object.defineProperty(globalThis,'localStorage',previous);else delete globalThis.localStorage;});
 return db;
}
function client(data){
 const requests=[];
 const cloud=new ServerlessTransport({origin},async(url,options)=>{
  const path=url.pathname;
  const scope=options.headers['X-Resonant-Library'];
  requests.push({path,scope});
  if(path.startsWith('/api/session'))return Response.json(data);
  if(path.startsWith('/api/'))return Response.json({});
  for(const row of data.libraries){
   const m=manifest(row);
   if(path===row.manifestPath)return Response.json(m);
   if(path===m.pages[0])return Response.json({releaseId:m.releaseId,tracks:[
    {id:row.id,sourceVersion:row.releaseId,fileHash:row.releaseId,title:row.id,artist:'',duration:30,status:'ready'}
   ]});
  }
  throw Error('Unexpected path '+path);
 });
 return {cloud,requests};
}
test('the authenticated default scopes API commands, status, playback and refresh independently of the tab preference',async ctx=>{
 storage(ctx);
 const data=session(),{cloud,requests}=client(data);
 await cloud.init();
 const [row]=await cloud.listTracks();
 assert.equal((await cloud.resolvePlayback(row)).url,origin+common.mediaPath+row.fileHash+'.mp3');
 rememberLibrary(cloud.libraries,data.user.id,'personal');
 await cloud.refresh();
 for(const path of ['/api/profile','/api/playlist','/api/jobs/1','/api/mixes','/api/mixes/1/visualization'])
  await cloud.fetchJSON(path,{headers:{'X-Resonant-Library':'personal'}});
 assert.ok(requests.slice(-5).every(req=>req.scope==='default'));
 assert.ok(requests.filter(req=>req.path.startsWith('/api/session')).every(req=>!req.scope));
 assert.equal(requests.some(req=>req.path==='/library/current.json'),false);
 const second=client(data).cloud;
 await second.init();
 const [own]=await second.listTracks();
 assert.equal((await second.resolvePlayback(own)).url,origin+'/media/'+own.fileHash+'.mp3');
 await assert.rejects(second.resolvePlayback(row),/not in the published/);
 assert.notEqual(second.scope,cloud.scope);
 assert.notEqual(second.pendingKey,cloud.pendingKey);
});
test('stale and forged preferences never grant Personal, and a revoked catalog fails closed',async ctx=>{
 storage(ctx);
 const owner=session(),listener=session('listener');
 rememberLibrary(owner.libraries,listener.user.id,'personal');
 const first=client(listener);
 await first.cloud.init();
 assert.equal(first.cloud.library.id,'default');
 assert.throws(()=>rememberLibrary(first.cloud.libraries,listener.user.id,'personal'));
 rememberLibrary(owner.libraries,owner.user.id,'personal');
 const second=client(owner);
 await second.cloud.init();
 owner.libraries=[common];
 await assert.rejects(second.cloud.refresh(),/library changed/);
 assert.equal(second.cloud.library.id,'personal');
});
test('catalog validation rejects unsafe scopes, mismatched releases, fallback pages and owner artwork',()=>{
 for(const data of [
  {...session('listener'),libraries:[common,personal]},
  {...session(),libraries:[]},
  {...session(),libraries:[common,common]},
  {...session(),libraries:[{...common,manifestPath:'/library/current.json'}]},
  {...session(),libraries:[{...common,mediaPath:'/media/'}]},
  {...session(),libraries:[{...common,basePath:'https://other.test/'}]},
  {...session(),libraries:[{...common,trackCount:-1}]}
 ])assert.throws(()=>authorizedLibraries(data));
 const m=manifest(common);
 for(const changes of [
  {releaseId:personal.releaseId},{trackCount:2},{pages:manifest(personal).pages},
  {pages:[common.basePath+'../page-0.json']},{pages:[m.pages[0],m.pages[0]]}
 ])assert.throws(()=>validateManifest({...m,...changes},common));
 const art=basePath=>({manifestURL:basePath+'artwork/releases/'+common.releaseId+'/manifest.json',imageBase:basePath+'artwork/images/'});
 assert.deepEqual(artworkDelivery(art(common.basePath),common.basePath),art(common.basePath));
 assert.throws(()=>artworkDelivery(art('/library/'),common.basePath));
});
test('a newly granted empty Personal catalog is valid and does not query any legacy page',async ctx=>{
 storage(ctx);
 const empty={...fixture('personal','d'),trackCount:0};
 const data={...session('listener'),libraries:[common,empty]};
 const libs=authorizedLibraries(data);
 rememberLibrary(libs,data.user.id,'personal');
 const {cloud,requests}=client(data);
 const request=cloud.request;
 cloud.request=(url,options)=>url.pathname===empty.manifestPath?Response.json({...manifest(empty),pages:[]}):request(url,options);
 await cloud.init();
 assert.deepEqual(await cloud.listTracks(),[]);
 assert.deepEqual(requests.map(req=>req.path),['/api/session']);
});
