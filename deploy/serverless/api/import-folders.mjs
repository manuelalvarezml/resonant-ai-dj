import {createHash} from 'node:crypto';

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const identifier=/^[a-zA-Z0-9_-]{1,128}$/;
const order=new Intl.Collator('en',{numeric:true,sensitivity:'base'});
const compare=(a,b)=>order.compare(a,b)||(a<b?-1:a>b?1:0);
const tuple=(...values)=>JSON.stringify(values);
const stableId=(type,...parts)=>type+'_'+createHash('sha256').update(tuple(...parts)).digest('hex').slice(0,32);
const limits={playlists:100,name:80,tracks:1000};
const segment=v=>typeof v==='string'&&v.length<=255&&v.trim()&&v!=='.'&&v!=='..'&&
 !/[\\/\x00-\x1f\x7f]/.test(v)&&!/^[a-zA-Z]:/.test(v);

function requireInput(value,message='Check the selected files and folders.'){
 if(!value)throw Object.assign(Error(message),{status:400});
}
function listsById(source){
 const entries=new Map();
 for(const row of source){
  requireInput(row&&identifier.test(row.id)&&!entries.has(row.id)&&Array.isArray(row.trackIds));
  if(!row.deleted)entries.set(row.id,{...row,trackIds:[...row.trackIds]});
 }
 return entries;
}
function tagMap(source){
 return new Map(Object.entries(source??{}).map(([key,values])=>[key,new Set(values)]));
}
const tagObject=map=>Object.fromEntries([...map].map(([key,values])=>[key,[...values]]));

// The previous result keeps the source identities separately from editable
// profile rows. Supply the full current playlist collection (including manual
// lists) when merging. Absence of a formerly imported list counts as deletion.
export function mergeImportFolders({owner,uploadId,uploadedAt,files,previous=null,
                                    targetUploadId=null,playlists=previous?.playlists??[]}){
 requireInput(typeof owner==='string'&&uuid.test(owner)&&typeof uploadId==='string'&&uuid.test(uploadId));
 requireInput(typeof uploadedAt==='string'&&Number.isFinite(Date.parse(uploadedAt))&&
  Array.isArray(files)&&files.length&&Array.isArray(playlists));
 requireInput(!previous||previous.owner===owner,'This import belongs to another account.');
 const groups=[...(previous?.groups??[])];
 if(targetUploadId)requireInput(groups.some(g=>g.uploadId===targetUploadId),'Select an existing import.');
 const group=targetUploadId||uploadId;
 const folders=new Map((previous?.folders??[]).map(row=>[row.id,{...row}]));
 const live=listsById(playlists);
 const history=new Map();
 for(const row of previous?.history??[]){
  history.set(tuple(row.uploadId,row.kind,row.sourcePath),{...row,seenTrackIds:new Set(row.seenTrackIds)});
 }
 const tags=tagMap(previous?.tagsByTrack);
 const seenTags=tagMap(previous?.seenTagsByTrack??previous?.tagsByTrack);
 const timestamps=new Map(Object.entries(previous?.uploadedAtByTrack??{}));
 const conflicts=[],roots=new Set();
 const conflict=(code,path)=>conflicts.push({code,path,limit:limits[code]});

 function add(kind,sourcePath,folderId,name,trackId){
  const key=tuple(group,kind,sourcePath);
  let source=history.get(key);
  if(!source){
   const playlistId=stableId('playlist',owner,key);
   requireInput(!live.has(playlistId),'Playlist identity conflict. Refresh before retrying.');
   if(name.length>limits.name)conflict('name',sourcePath);
   if(live.size>=limits.playlists)conflict('playlists',sourcePath);
   live.set(playlistId,{id:playlistId,name,folderId,trackIds:[]});
   source={uploadId:group,kind,sourcePath,playlistId,folderId,seenTrackIds:new Set()};
   history.set(key,source);
  }
  if(source.seenTrackIds.has(trackId))return;
  source.seenTrackIds.add(trackId);
  const playlist=live.get(source.playlistId);
  if(!playlist||playlist.trackIds.includes(trackId))return;
  if(playlist.trackIds.length>=limits.tracks)conflict('tracks',sourcePath);
  playlist.trackIds.push(trackId);
 }

 for(const file of files){
  requireInput(file&&segment(file.name)&&typeof file.sha256==='string'&&/^[a-f0-9]{64}$/.test(file.sha256)&&
   typeof file.trackId==='string'&&identifier.test(file.trackId));
  const {path='',playlist='',tags=[]}=file;
  requireInput(typeof path==='string'&&path.length<=1024&&(!path||path.split('/').every(segment))&&
   typeof playlist==='string'&&!/[\x00-\x1f\x7f]/.test(playlist)&&Array.isArray(tags)&&
   tags.length<=32&&tags.every(tag=>segment(tag)&&tag.length<=80));
 }
 // Sorting determines the order of new entries only. Never sort the live list.
 const sorted=[...files].sort((a,b)=>compare(a.path??'',b.path??'')||compare(a.name,b.name)||compare(a.trackId,b.trackId));
 for(const {path='',name,playlist='',trackId,tags:custom=[]} of sorted){
  const extra=playlist.trim();
  if(!timestamps.has(trackId))timestamps.set(trackId,uploadedAt);
  if(!tags.has(trackId))tags.set(trackId,new Set());
  if(!seenTags.has(trackId))seenTags.set(trackId,new Set());
  for(const value of [path,extra,...custom]){
   if(!value||seenTags.get(trackId).has(value))continue;
   seenTags.get(trackId).add(value);
   tags.get(trackId).add(value);
  }
  if(path){
   const parts=path.split('/');
   roots.add(parts[0]);
   let parentId=null;
   for(let i=0;i<parts.length;i++){
    // Exact relative segments distinguish same-named leaves in different
    // branches. Name matching, case folding and search tags never drive merges.
    const id=stableId('folder',owner,group,parts.slice(0,i+1));
    if(!folders.has(id))folders.set(id,{id,parentId,name:parts[i]});
    parentId=id;
   }
   add('folder',path,parentId,parts.at(-1),trackId);
  }
  if(extra)add('playlist',extra,null,extra,trackId);
 }
 if(conflicts.length){
  const messages={name:'Use playlist names up to 80 characters.',
   playlists:'This import would exceed 100 playlists.',tracks:'A playlist can hold up to 1,000 tracks.'};
  throw Object.assign(Error(messages[conflicts[0].code]),{status:409,conflicts});
 }
 if((roots.size||sorted.some(f=>f.playlist?.trim()))&&!groups.some(g=>g.uploadId===group)){
  const name=roots.size?[...roots][0]+(roots.size>1?' +'+(roots.size-1):''):sorted.find(f=>f.playlist?.trim()).playlist.trim();
  groups.push({uploadId:group,name,uploadedAt});
 }
 return {owner,uploadId,groups,folders:[...folders.values()],playlists:[...live.values()],
  history:[...history.values()].map(row=>({...row,seenTrackIds:[...row.seenTrackIds]})),
  tagsByTrack:tagObject(tags),seenTagsByTrack:tagObject(seenTags),uploadedAtByTrack:Object.fromEntries(timestamps)};
}
