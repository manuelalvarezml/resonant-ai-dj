import {createHash} from 'node:crypto';
const insert=Item=>({Put:{Item,ConditionExpression:'attribute_not_exists(pk)'}});
const fail=message=>{throw Object.assign(Error(message),{status:409});};
const sha=body=>createHash('sha256').update(body).digest('hex');
const version=v=>typeof v==='string'&&v&&v!=='null';

export function collectionAcceptance(store,organize){
 return async ({owner,d,library,used,reserved,now,db,legacy=[]})=>{
  const uploadedAt=new Date(now*1000).toISOString(),id=d.id;
  const tracks=[],inputs=[];
  const prefix='accepted/'+owner+'/'+id+'/';
  const known=new Set([...legacy.map(t=>t.sha256),...(library?.tracks??[]).map(t=>t.playableSha256)]);
  for(const f of Object.values(d.entries)){
   if(f.status==='duplicate'||f.status==='skipped')continue;
   const r=f.result;
   if(!r||f.status!=='ready'||!/^[0-9a-f]{64}$/.test(r.sha256)||!version(r.versionId)||!version(r.originalVersionId)||
      r.sourceKey!==prefix+r.sha256+'.mp3'||r.originalKey!==(f.sha256===r.sha256?r.sourceKey:prefix+'originals/'+f.sha256)||
      !(Number.isSafeInteger(r.bytes)&&r.bytes>0&&r.bytes<=1024**3)||!(Number.isFinite(r.seconds)&&r.seconds>0&&r.seconds<=24000))
    fail('A verified playback file is missing. Retry or skip it.');
   if(known.has(r.sha256))fail('Two original files resolve to the same MP3. Skip one of the copies.');
   known.add(r.sha256);
   const {sourceKey,versionId,originalKey,originalVersionId,bytes,seconds,artwork,encoder}=r;
   if(typeof encoder!=='string'||!encoder.length||encoder.length>120||
      (f.sha256===r.sha256)!==(encoder==='unchanged'))fail('Missing playback conversion profile.');
   if(artwork&&!(artwork.key===prefix+'artwork/'+r.sha256+'.jpg'&&version(artwork.versionId)&&
      /^[a-f0-9]{64}$/.test(artwork.sha256)&&Number.isInteger(artwork.bytes)&&artwork.bytes>0&&artwork.bytes<=65536))
    fail('Invalid cover image. Retry or skip this file.');
   const metadata={title:r.title||f.name,artist:r.artist||'',album:r.album||''};
   tracks.push({id:r.sha256,sha256:f.sha256,playableSha256:r.sha256,seconds,bytes,sourceKey,versionId,
    originalKey,originalVersionId,encoder,...(artwork?{artwork}:{}),uploadedAt,uploadId:id,metadata,status:'analyzing'});
   inputs.push({sha256:r.sha256,sourceKey,versionId,bytes,durationMs:Math.ceil(seconds*1000)});
  }
  const collection={owner,uploadId:id,uploadedAt,tracks,files:d.files.filter(f=>d.entries[f.sha256].status!=='skipped')};
  const next={...library,pk:'LIBRARY#'+owner,sk:'META',revision:(library?.revision??0)+1,owner,used,
   tracks:[...library?.tracks??[],...tracks],imports:[...library?.imports??[],{
    id,uploadedAt,ready:0,total:inputs.length,state:inputs.length?'queued':'complete'}]};
  const edits=organize?await organize({owner,d,library,db,next,collection,uploadedAt,store}):[];
  const raw=JSON.stringify(collection),digest=sha(raw);
  const ref=await store.manifest(prefix+'manifests/'+digest+'.json',raw,digest);
  next.imports.at(-1).manifest=ref;
  if(collection.organization)next.folderRef=ref;
  if(Buffer.byteLength(JSON.stringify(next))>320000)fail('The library metadata is too large. Contact support.');
  const write=library?{Put:{Item:next,ConditionExpression:'revision = :r',ExpressionAttributeValues:{':r':library.revision}}}:insert(next);
  const ops=[write,...edits];
  if(inputs.length){
   const job={schema:'resonant/analysis-job/1',owner,uploadId:id,generation:1,tracks:inputs};
   ops.push(insert({pk:'ANALYSIS#'+owner+'#'+id,sk:'META',state:'queued',job,createdAt:now,
    progress:{ready:0,total:inputs.length,state:'queued',firstTenSeconds:null,remainingSeconds:null,updatedAt:now},
    reservedMicros:reserved}),insert({pk:'ANALYSIS#QUEUE',sk:owner+'#'+id}));
  }
  return ops;
 };
}
