// Private uploaded libraries are addressed by the authenticated account.
// The server signs a single accepted version only when playback is requested.
import {createHash} from 'node:crypto';
import {importedFolders} from './folder-service.mjs';
const digest=v=>createHash('sha256').update(v).digest('hex');
const hash=/^[a-f0-9]{64}$/;
const requireAccess=ok=>{if(!ok)throw Object.assign(Error('Personal library unavailable.'),{status:403});};
const check=ok=>{if(!ok)throw Error('Invalid private catalog');};

export function personalCatalog(user,record,config,access){
 const legacy=user.id===config.personalUserId&&user.role==='owner';
 if(user.id===config.personalUserId&&!legacy)return null;
 if(!access.libraryAccess||!record||!record.tracks?.length&&!(legacy&&record.folderRef))return null;
 requireAccess(record.owner===user.id&&record.pk==='LIBRARY#'+user.id&&record.tracks.length<=100);
 const previous=legacy?config.tracks:[];
 const originals=new Map(previous.map(t=>[t.id,t.sha256]));
 const members=[...previous],ids=new Set(originals.keys());
 for(const row of record.tracks){
  check(hash.test(row.id)&&row.playableSha256===row.id&&!ids.has(row.id)&&
   row.sourceKey==='accepted/'+user.id+'/'+row.uploadId+'/'+row.id+'.mp3'&&
   row.versionId&&row.versionId!=='null'&&/^[0-9a-f-]{36}$/.test(row.uploadId));
  ids.add(row.id);
  if(row.status==='ready'){
   check(hash.test(record.engineReleaseId)&&hash.test(row.featuresSha256)&&
    new RegExp('^catalogs/[0-9a-f]{64}/display/'+row.id+'[.]json$').test(row.featuresKey));
   members.push({id:row.id,sha256:row.playableSha256});
  }
 }
 const releaseId=record.engineReleaseId??(legacy?config.releaseId:digest('playback-only/'+user.id));
 check(hash.test(releaseId)&&releaseId!==config.libraries.find(c=>c.id==='default').releaseId&&
       (legacy||releaseId!==config.releaseId));
 const descriptor={id:'personal',basePath:'/api/personal/',manifestPath:'/api/personal',mediaPath:'/api/personal/media/',
  trackCount:ids.size,readyCount:members.length,releaseId,revision:record.revision,
  ...(legacy?{aliases:config.aliases??[]}:{} )};
 const catalog={...config,libraryId:'personal',personalAccount:user.id,personalReleaseId:config.releaseId,tracks:members,releaseId,
  personalHistory:new Set([...(record.engineHistory??[]),...(legacy?[config.releaseId]:[])])};
 return {record,descriptor,catalog,legacy,originals,ids};
}

export async function personalView(path,owner,personal,store){
 requireAccess(personal?.record?.owner===owner&&store);
 const {record,descriptor,legacy,originals}=personal;
 const {releaseId,revision,trackCount}=descriptor;
 const cover=path.match(/^\/api\/personal\/cover-([a-f0-9]{64})\.json$/);
 if(cover){
  const row=record.tracks.find(t=>t.id===cover[1]);
  requireAccess(row?.artwork?.key==='accepted/'+owner+'/'+row?.uploadId+'/artwork/'+cover[1]+'.jpg'&&
   hash.test(row.artwork.sha256)&&row.artwork.versionId&&row.artwork.versionId!=='null');
  return {sha256:row.artwork.sha256,jpeg:await store.artwork(row.artwork)};
 }
 const match=path.match(/^\/api\/personal\/media\/([a-f0-9]{64})$/);
 if(match){
  const track=record.tracks.find(row=>row.id===match[1]);
  requireAccess(track);
  return {url:await store.play(track)};
 }
 const org=await importedFolders(store,record);
 const oldPages=Math.ceil(originals.size/25);
 const count=oldPages+Math.ceil(record.tracks.length/25);
 if(path==='/api/personal'){
  return {contract_version:'resonant-player/static-library/1',releaseId,revision,trackCount,
   pages:Array.from({length:count},(_,i)=>'/api/personal/page-'+i+'.json'),folders:org?.folders??[],
   uploadOrigin:store.origin,resultOrigin:store.resultOrigin};
 }
 const part=path.match(/^\/api\/personal\/page-(0|[1-9][0-9]?)\.json$/);
 requireAccess(part&&Number(part[1])<count);
 const page=Number(part[1]);
 let tracks;
 if(page<oldPages){
  requireAccess(legacy);
  const before=await store.page(personal.catalog.personalReleaseId,page);
  check(before.releaseId===personal.catalog.personalReleaseId&&before.tracks.every(t=>originals.has(t.id)&&originals.get(t.id)===t.fileHash));
  tracks=before.tracks.map(t=>({...t,mediaUrl:'/media/'+t.fileHash+'.mp3',tags:org?.tagsByTrack[t.id]??[]}));
 }else{
  const start=(page-oldPages)*25;
  tracks=await Promise.all(record.tracks.slice(start,start+25).map(async(row,i)=>{
   const ready=row.status==='ready',features=ready?await store.features(row):null;
   if(ready)check(features.sha256===row.id&&features.policy==='maest-top6-v1'&&features.status==='complete');
   return {id:row.id,sourceVersion:row.id,fileHash:row.id,title:row.metadata.title,
    artist:row.metadata.artist,album:row.metadata.album,duration:row.seconds,color:(start+i)%6,
    status:ready?'ready':'analyzing',features,kind:'cloud',evidence:[],...(row.artwork?{coverSha256:row.artwork.sha256}:{}),uploadedAt:row.uploadedAt,
    addedAt:Date.parse(row.uploadedAt),tags:org?.tagsByTrack[row.id]??[]};
  }));
 }
 return {releaseId,revision,tracks};
}
