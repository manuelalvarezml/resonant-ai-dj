// The client receives only a short-lived grant for one checksummed part.
// The bucket and every key are derived from server-side records.
import {
 GetObjectCommand, PutObjectCommand, AbortMultipartUploadCommand, CompleteMultipartUploadCommand,
 CreateMultipartUploadCommand, HeadObjectCommand, ListPartsCommand, UploadPartCommand
} from '@aws-sdk/client-s3';
import {getSignedUrl} from '@aws-sdk/s3-request-presigner';
import {createHash} from 'node:crypto';
import {InvokeCommand} from '@aws-sdk/client-lambda';

export const partBytes=8*1024**2;
export const stagingKey=(owner,id,sha256)=>'staging/'+owner+'/'+id+'/'+sha256+'/source';
export function uploadStore(s3,lambda,env){
 const Bucket=env.RESONANT_UPLOAD_BUCKET,FunctionName=env.RESONANT_PREPARE_ALIAS;
 if(!/^resonant-uploads-[a-z0-9-]+$/.test(Bucket)||!FunctionName)return null;
 async function readJSON(Bucket,Key,checksum){
  const obj=await s3.send(new GetObjectCommand({Bucket,Key}));
  if(obj.ContentLength>5*1024**2){obj.Body.destroy();throw Error('Display object too large');}
  const bytes=await obj.Body.transformToByteArray();
  if(checksum&&createHash('sha256').update(bytes).digest('hex')!==checksum)throw Error('Display checksum mismatch');
  return JSON.parse(Buffer.from(bytes).toString());
 }
 return {
  resultOrigin:'https://'+env.RESONANT_STATE_BUCKET+'.s3.us-east-2.amazonaws.com',
  features:row=>readJSON(env.RESONANT_STATE_BUCKET,row.featuresKey,row.featuresSha256),
  page:(release,n)=>readJSON(env.RESONANT_MEDIA_BUCKET,'library/releases/'+release+'/page-'+n+'.json'),
  play:row=>getSignedUrl(s3,new GetObjectCommand({Bucket,Key:row.sourceKey,VersionId:row.versionId}),{expiresIn:1800}),
  origin:'https://'+Bucket+'.s3.us-east-2.amazonaws.com',
  async artwork(ref){
   const response=await s3.send(new GetObjectCommand({Bucket,Key:ref.key,VersionId:ref.versionId}));
   if(response.VersionId!==ref.versionId||response.ContentLength!==ref.bytes||ref.bytes>65536){
    response.Body.destroy();throw Error('Incorrect artwork version');
   }
   const bytes=Buffer.from(await response.Body.transformToByteArray());
   if(bytes.length!==ref.bytes||createHash('sha256').update(bytes).digest('hex')!==ref.sha256||
     bytes.readUInt16BE()!==0xffd8)throw Error('Artwork verification failed');
   return bytes.toString('base64');
  },
  async readManifest(ref,owner){
   if(!ref.key.startsWith('accepted/'+owner+'/')||!ref.key.endsWith('/manifests/'+ref.sha256+'.json')||!ref.versionId)
    throw Error('Unexpected collection reference');
   const data=await s3.send(new GetObjectCommand({Bucket,Key:ref.key,VersionId:ref.versionId}));
   if(data.ContentLength>5*1024**2){data.Body.destroy();throw Error('Collection too large');}
   const raw=await data.Body.transformToByteArray();
   if(createHash('sha256').update(raw).digest('hex')!==ref.sha256)throw Error('Collection checksum failed');
   return JSON.parse(Buffer.from(raw).toString());
  },
  async manifest(Key,Body,sha256){
   const ChecksumSHA256=Buffer.from(sha256,'hex').toString('base64');
   let result;
   try{
    result=await s3.send(new PutObjectCommand({Bucket,Key,Body,ContentType:'application/json',
     CacheControl:'private,no-store',ServerSideEncryption:'AES256',IfNoneMatch:'*',ChecksumSHA256}));
   }catch(error){
    if(error.$metadata?.httpStatusCode!==412)throw error;
    result=await s3.send(new HeadObjectCommand({Bucket,Key,ChecksumMode:'ENABLED'}));
   }
   if(result.ChecksumSHA256!==ChecksumSHA256||!result.VersionId||result.VersionId==='null')throw Error('Unverified manifest');
   return {key:Key,versionId:result.VersionId,sha256};
  },
  async start(Key){
   const result=await s3.send(new CreateMultipartUploadCommand({Bucket,Key,
    ContentType:'application/octet-stream',ServerSideEncryption:'AES256',ChecksumAlgorithm:'SHA256'}));
   return result.UploadId;
  },
  async abort(Key,UploadId){
   try{await s3.send(new AbortMultipartUploadCommand({Bucket,Key,UploadId}));}
   catch(error){if(error.name!=='NoSuchUpload')throw error;}
  },
  async grant(Key,UploadId,PartNumber,ContentLength,ChecksumSHA256){
   const command=new UploadPartCommand({Bucket,Key,UploadId,PartNumber,ContentLength,ChecksumSHA256});
   const url=await getSignedUrl(s3,command,{expiresIn:300,
    signableHeaders:new Set(['content-length']),unhoistableHeaders:new Set(['x-amz-checksum-sha256'])});
   const signed=new URL(url).searchParams.get('X-Amz-SignedHeaders')?.split(';')??[];
   if(!['content-length','x-amz-checksum-sha256'].every(h=>signed.includes(h)))throw Error('Grant not bounded');
   return {url,headers:{'x-amz-checksum-sha256':ChecksumSHA256}};
  },
  async parts(Key,UploadId){
   const result=await s3.send(new ListPartsCommand({Bucket,Key,UploadId,MaxParts:129}));
   if(result.IsTruncated)throw Error('Too many parts');
   return result.Parts??[];
  },
  async finish(Key,UploadId,bytes){
   try{
    const rows=await this.parts(Key,UploadId);
    if(rows.length!==Math.ceil(bytes/partBytes)||rows.some((p,i)=>p.PartNumber!==i+1||
     p.Size!==Math.min(partBytes,bytes-i*partBytes)||!p.ChecksumSHA256))
      throw Object.assign(Error('Upload all file parts before preparing playback.'),{status:409});
    const result=await s3.send(new CompleteMultipartUploadCommand({Bucket,Key,UploadId,
     IfNoneMatch:'*',MultipartUpload:{Parts:rows.map(({ETag,PartNumber,ChecksumSHA256})=>({ETag,PartNumber,ChecksumSHA256}))}}));
    if(result.VersionId&&result.VersionId!=='null')return result.VersionId;
   }catch(error){if(error.name!=='NoSuchUpload'&&error.$metadata?.httpStatusCode!==412)throw error;}
   // The completion response can be lost after S3 has persisted the object.
   const head=await s3.send(new HeadObjectCommand({Bucket,Key}));
   if(head.ContentLength!==bytes||!head.VersionId||head.VersionId==='null')throw Error('Unverified upload');
   return head.VersionId;
  },
  async prepare(task){
   const r=await lambda.send(new InvokeCommand({FunctionName,InvocationType:'Event',Payload:Buffer.from(JSON.stringify(task))}));
   if(r.StatusCode!==202)throw Error('Preparation not confirmed');
  }
 };
}
