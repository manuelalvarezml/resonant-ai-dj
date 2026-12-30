import assert from 'node:assert/strict';
import test from 'node:test';
import {ServerlessTransport} from '../src/serverless.js';
import {canPlay,filterTracks,cleanPreferences} from '../src/model.js';
import {personalMedia,personalPlayback,playlistRows,uploadDetails} from '../src/personal-library.js';
import {playPlaylistMatch} from '../src/playlistiq.js';

const id='a'.repeat(64),releaseId='b'.repeat(64),owner='listener';
const uploadOrigin='https://resonant-uploads-test.s3.us-east-2.amazonaws.com';
const collection='b91a93a7-0979-4f9d-b786-d405a7b4200e';
const stamp=new Date().toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z');
const signed=uploadOrigin+'/accepted/'+owner+'/'+collection+'/'+id+'.mp3?versionId=v1&X-Amz-Signature=fixture&X-Amz-Date='+stamp+'&X-Amz-Expires=1800';

function catalog(){
 const requests=[];
 const defaultRelease='c'.repeat(64),basePath='/library/catalogs/'+defaultRelease+'/';
 const common={id:'default',releaseId:defaultRelease,trackCount:1,basePath,manifestPath:basePath+'current.json',mediaPath:basePath+'media/'};
 const personal={id:'personal',releaseId,trackCount:1,readyCount:0,revision:1,basePath:'/api/personal/',manifestPath:'/api/personal',mediaPath:'/api/personal/media/'};
 const page={releaseId,revision:1,tracks:[{id,fileHash:id,status:'analyzing',title:'First',artist:'Test',duration:72,tags:['Room/Set','<warm>'],uploadedAt:'2026-12-15T22:00:00Z'}]};
 const cloud=new ServerlessTransport({origin:'https://resonant.test'},async(url,options)=>{
  const path=url.pathname;
  requests.push(path);
  if(path==='/api/session')return Response.json({user:{id:owner,role:'listener'},libraries:[common,personal],libraryId:'personal'});
  assert.equal(options.headers['X-Resonant-Library'],'personal');
  assert.equal(options.headers['X-Resonant-User'],owner);
  if(path===personal.manifestPath)return Response.json({contract_version:'resonant-player/static-library/1',releaseId,revision:personal.revision,trackCount:1,pages:['/api/personal/page-0.json'],uploadOrigin});
  if(path==='/api/personal/page-0.json')return Response.json(page);
  if(path===personal.mediaPath+id)return Response.json({url:signed});
  throw Error('Unexpected request '+path);
 });
 return {cloud,requests,personal,page};
}

test('only account-owned, pinned, versioned private S3 links reach audio with anonymous CORS',()=>{
 for(const value of [
  signed.replace(owner,'another'),signed.replace(id,releaseId),signed.replace('https:','http:'),
  signed.replace('test.s3','other.s3'),signed.replace('accepted/','temp/'),signed+'&versionId=v2',
  signed.replace('versionId=v1','versionId=null'),signed.replace('X-Amz-Expires=1800','X-Amz-Expires=NaN')
 ])assert.throws(()=>personalMedia(value,owner,id,uploadOrigin));
 const audio={load(){this.loaded=true;},removeAttribute(attr){this.removed=attr;}};
 const link=personalPlayback(personalMedia(signed,owner,id,uploadOrigin));
 link.attach(audio);
 assert.equal(audio.crossOrigin,'anonymous');
 assert.equal(audio.loaded,true);
 assert.equal(audio.src,signed);
 link.release();
 assert.equal(audio.removed,'crossorigin');
});

test('pending tracks are searchable and playable without entering PlaylistIQ or storing signed links',async()=>{
 const {cloud,requests,page}=catalog();
 page.tracks[0].mediaUrl=signed.replace(stamp,'20010101T000000Z');
 await cloud.init();
 const [track]=await cloud.listTracks();
 assert.equal(canPlay(track),true);
 assert.equal(filterTracks([track],{search:'room/set warm 2026-12-15'}).length,1);
 assert.match(uploadDetails(track),/&lt;warm&gt;/);
 assert.equal(JSON.stringify(track).includes('Signature'),false);
 await assert.rejects(playPlaylistMatch({},[track],[{track:{track_id:id}}],id),/no longer available/);
 assert.equal((await cloud.resolvePlayback(track)).url,signed);
 await cloud.resolvePlayback(track);
 assert.equal(requests.filter(path=>path.includes('/media/')).length,1);
});

test('a publication race preserves the previous catalog until every page matches',async()=>{
 const {cloud,personal,page}=catalog();
 await cloud.init();
 const [track]=await cloud.listTracks();
 personal.revision=2;personal.readyCount=1;
 await assert.rejects(cloud.updatePersonal(),/library changed/);
 page.revision=2;
 await assert.rejects(cloud.updatePersonal(),/incomplete/);
 assert.equal(cloud.library.revision,1);
 assert.equal((await cloud.resolvePlayback(track)).url,signed);
 page.tracks[0].mediaUrl='/media/'+id+'.mp3';
 page.tracks[0].status='ready';
 await assert.rejects(cloud.updatePersonal(),/Invalid personal/);
 delete page.tracks[0].mediaUrl;
 const [published]=await cloud.updatePersonal();
 assert.equal(published.status,'ready');
 assert.equal(cloud.library.revision,2);
 assert.equal(await cloud.updatePersonal(),undefined);
});

test('nested playlist ancestry survives profile normalization, escapes names and stops on cycles',()=>{
 const {playlists}=cleanPreferences({playlists:[{id:'set',name:'Night',trackIds:[id],folderId:'leaf'}]});
 const html=playlistRows(playlists,[{id:'root',name:'<club>',parentId:'leaf'},{id:'leaf',name:'Night',parentId:'root'}]);
 assert.match(html,/&lt;club&gt;<\/small>Night/);
 assert.doesNotMatch(html,/<club>/);
});
