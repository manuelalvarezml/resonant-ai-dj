import {mergeImportFolders} from './import-folders.mjs';

// Projections are published by a single manifest pointer. Later playlist
// edits remain ordinary profile operations, with an import generation marker.
export async function importedFolders(store,library){
 if(!library?.folderRef)return null;
 const data=await store.readManifest(library.folderRef,library.owner);
 if(data.owner!==library.owner||data.uploadId!==library.folderUploadId)throw Error('Stale folder import');
 return data.organization;
}
const versionKey=owner=>({pk:'PLAYLISTREV#'+owner,sk:'META'});
export function edited(owner){
 return {Update:{Key:versionKey(owner),UpdateExpression:'ADD revision :one',ExpressionAttributeValues:{':one':1}}};
}
export function overlay(previous,live){
 if(!previous)return live;
 const map=new Map(live.map(row=>[row.id,row]));
 for(const p of previous.playlists){
  if(map.get(p.id)?.importVersion===previous.uploadId)continue;
  map.set(p.id,{...p,kind:'playlist',key:'state#playlist#'+p.id,importVersion:previous.uploadId});
 }
 return [...map.values()];
}

export async function organize({owner,d,library,db,next,collection,uploadedAt,store,personalUserId}){
 const before=await db.get(versionKey(owner).pk);
 const previous=await importedFolders(store,library);
 const live=[];
 let cursor;
 do{
  const page=await db.profilePage('PROFILE#'+owner+(owner===personalUserId?'':'#personal'),'state#playlist#',cursor,true);
  live.push(...page.items);cursor=page.cursor;
 }while(cursor);
 const files=d.files.filter(v=>d.entries[v.sha256].status!=='skipped').map(v=>{
  const entry=d.entries[v.sha256];
  return {...v,trackId:entry.existingId??entry.result?.sha256??v.sha256};
 });
 const data=mergeImportFolders({owner,uploadId:d.id,uploadedAt:uploadedAt??new Date(d.started*1000).toISOString(),
  files,previous,targetUploadId:d.targetUploadId,playlists:overlay(previous,live)});
 if(!collection)return;
 // Manual playlists are counted for conflicts but always owned by the profile.
 const importedIds=new Set(data.history.map(row=>row.playlistId));
 data.playlists=data.playlists.filter(p=>importedIds.has(p.id));
 if(Buffer.byteLength(JSON.stringify(data))>4*1024**2)throw Object.assign(Error('Folder metadata exceeds 4 MiB.'),{status:409});
 collection.organization=data;
 next.groups=data.groups;
 next.folderUploadId=d.id;
 return [{ConditionCheck:{Key:versionKey(owner),...(before?
  {ConditionExpression:'revision = :version',ExpressionAttributeValues:{':version':before.revision}}:
  {ConditionExpression:'attribute_not_exists(pk)'})}}];
}
