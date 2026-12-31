import {manifestPages,partSize,uniqueFiles} from './upload-model.js';

const transient=e=>['TypeError','NetworkError','TimeoutError'].includes(e.name)||[408,429,500,502,503,504].includes(e.status);
async function retry(task,signal){
 for(let attempt=0;;attempt++){
  signal.throwIfAborted();
  try{return await task();}
  catch(error){
   if(attempt>=2||!transient(error))throw error;
   await new Promise(resolve=>setTimeout(resolve,500*2**attempt+Math.random()*250));
  }
 }
}
export function signedPartUrl(value,{origin,owner,id,sha256,part}){
 const url=new URL(value);
 if(url.protocol!=='https:'||!/^resonant-uploads-[a-z0-9-]+\.s3\.us-east-2\.amazonaws\.com$/.test(url.hostname)||
    url.origin!==origin||url.port||url.username||url.password||url.hash||
    url.pathname!=='/staging/'+owner+'/'+id+'/'+sha256+'/source'||
    url.searchParams.get('partNumber')!==String(part)||!url.searchParams.get('uploadId'))throw Error('Unexpected upload destination.');
 return url;
}

export class UploadService{
 constructor(cloud,put=globalThis.fetch.bind(globalThis)){this.cloud=cloud;this.put=put;this.queue=Promise.resolve();}
 // A revision covers the entire collection. Keep signing and state changes
 // ordered while up to three independent byte transfers run concurrently.
 serialize(work){
  const result=this.queue.then(work);
  this.queue=result.catch(()=>{});
  return result;
 }
 async resume(draft,sources,signal){
  for(const row of uniqueFiles(draft.files)){
   if(row.status!=='pending'||!sources.has(row.sha256))continue;
   const data=await this.serialize(()=>this.cloud.fetchJSON('/api/uploads?sha256='+encodeURIComponent(row.sha256),
    {signal:AbortSignal.any([signal,AbortSignal.timeout(30000)])}));
   if(data.draft?.id!==draft.id)throw Error('This collection changed. Check upload progress.');
   draft=data.draft;
  }
  return draft;
 }
 async get(signal){
  const status=await this.cloud.fetchJSON('/api/uploads',{signal});
  this.origin=status.uploadOrigin;
  return status;
 }
 send(action,id,options={},signal=new AbortController().signal){
  const body=JSON.stringify({action,id,...options});
  return this.serialize(()=>retry(()=>this.cloud.fetchJSON('/api/uploads',{
   method:'POST',headers:{'Content-Type':'application/json','X-Resonant-CSRF':this.cloud.csrf},body,
   signal:AbortSignal.any([signal,AbortSignal.timeout(30000)])
  }),signal));
 }
 async create(id,files,signal,targetUploadId){
  const pages=manifestPages(files);
  await this.send('begin',id,{targetUploadId},signal);
  for(const page of pages)await this.send('append',id,{files:page},signal);
  return (await this.send('seal',id,{},signal)).draft;
 }
 async uploadPart(id,sha256,file,part,signal){
  const data=await file.slice((part-1)*partSize,part*partSize).arrayBuffer();
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',data));
  const checksum=btoa(String.fromCharCode(...digest));
  // A grant can resend identical bytes until expiry. Never forward app headers,
  // browser credentials, referrer or a redirect to a storage destination.
  await retry(async()=>{
   const {url,headers}=await this.send('part',id,{sha256,part,checksum},signal);
   const target=signedPartUrl(url,{origin:this.origin,owner:this.cloud.user.id,id,sha256,part});
   if(headers?.['x-amz-checksum-sha256']!==checksum)throw Error('Upload checksum mismatch.');
   const result=await this.put(target,{method:'PUT',headers:{'x-amz-checksum-sha256':checksum},body:data,
    redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',
    signal:AbortSignal.any([signal,AbortSignal.timeout(180000)])});
   if(!result.ok)throw Object.assign(Error('Part upload failed. Try again.'),{status:result.status});
  },signal);
 }
 async transfer(draft,sources,signal,onPart=()=>{},onResult=()=>{}){
  const pending=uniqueFiles(draft.files).filter(row=>row.status==='pending'&&sources.has(row.sha256));
  const failures=new Set();
  const worker=async()=>{
   while(pending.length){
    signal.throwIfAborted();
    const {sha256,bytes,parts=[]}=pending.shift();
    try{
     const source=sources.get(sha256);
     if(source.size!==bytes)throw Error('The selected file changed.');
     for(let part=1;part<=Math.ceil(bytes/partSize);part++){
      signal.throwIfAborted();
      if(parts.includes(part))continue;
      await this.uploadPart(draft.id,sha256,source,part,signal);
      signal.throwIfAborted();
      onPart(sha256,part);
     }
     const {draft:next}=await this.send('complete',draft.id,{sha256},signal);
     signal.throwIfAborted();
     onResult(sha256,next);
    }catch(error){
     signal.throwIfAborted();
     failures.add(sha256);
    }
   }
  };
  await Promise.all(Array.from({length:Math.min(pending.length,3)},worker));
  return failures;
 }
}
