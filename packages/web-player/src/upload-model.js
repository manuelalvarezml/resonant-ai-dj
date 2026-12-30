import {probeAudio} from './adapters.js';

export const extensions='.mp3,.m4a,.wav,.flac,.aif,.aiff';
export const partSize=8*1024**2;
export const fileSizeLimit=1024**3;
const hex=bytes=>Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
export const uniqueFiles=files=>[...new Map(files.map(f=>[f.sha256,f])).values()];
export const readyToAccept=files=>files.length>0&&files.every(f=>['ready','duplicate','skipped'].includes(f.status))&&files.some(f=>f.status!=='skipped');
export const bytesLabel=value=>value<=0?'0 MiB':value>=1024**3?(value/1024**3).toFixed(1)+' GiB':Math.max(0.1,value/1024**2).toFixed(1)+' MiB';
export const etaLabel=seconds=>{
 if(!Number.isFinite(seconds)||seconds<=0)return 'Estimating…';
 const minutes=Math.ceil(seconds/60);
 if(minutes<60)return 'about '+minutes+' min';
 return 'about '+Math.floor(minutes/60)+' hr'+(minutes%60?' '+minutes%60+' min':'');
};
export function uploadPath(file){
 const segments=(file.webkitRelativePath||file.name).normalize('NFC').split('/');
 if(segments.some(value=>!value.trim()||value.length>255||value==='.'||value==='..'||/[\\\u0000-\u001f\u007f]/.test(value)))throw Error('Invalid folder or file name.');
 const name=segments.pop();
 if(name!==file.name.normalize('NFC'))throw Error('Folder and file name do not match.');
 if(!extensions.split(',').some(ext=>name.toLowerCase().endsWith(ext)))throw Error('Unsupported format.');
 if(!file.size||file.size>fileSizeLimit)throw Error(file.size?'Over 1 GiB.':'Empty file.');
 if(segments.join('/').length>1024)throw Error('Folder path too long.');
 return {name,path:segments.join('/')};
}

// Safari and Chrome differ in native AIFF support. The common chunk has
// both the frame count and the 80-bit sample rate, independent of audio data.
async function aiffDuration(file){
 const data=new DataView(await file.slice(0,65536).arrayBuffer());
 if(data.getUint32(0)!==0x464f524d)return;
 for(let pos=12;pos+26<=data.byteLength;){
  const size=data.getUint32(pos+4);
  if(data.getUint32(pos)===0x434f4d4d&&size>=18){
   const rate=Number(data.getBigUint64(pos+18))*2**(data.getUint16(pos+16)-16383-63);
   if(rate>=1000&&rate<=768000)return data.getUint32(pos+10)/rate;
   return;
  }
  pos+=8+size+(size%2);
 }
}
export async function describeFile(file,signal){
 const {name,path}=uploadPath(file);
 signal.throwIfAborted();
 const aiff=/\.aiff?$/i.test(name)?await aiffDuration(file).catch(()=>null):null;
 const duration=aiff||await probeAudio(file).catch(()=>null);
 signal.throwIfAborted();
 return {name,path,bytes:file.size,seconds:duration?Math.ceil(duration):240,provisional:!duration};
}

// Web Crypto is fast for small files. Bound memory for lossless imports by
// yielding after each 1 MiB read instead of buffering a whole gigabyte.
export async function sourceHash(file,signal){
 signal.throwIfAborted();
 if(file.size<=partSize){
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer())));
 }
 const {Sha256Js}=await import('./vendor/smithy/Sha256Js.js');
 const digest=new Sha256Js();
 for(let offset=0;offset<file.size;offset+=1024**2){
  signal.throwIfAborted();
  digest.update(new Uint8Array(await file.slice(offset,offset+1024**2).arrayBuffer()));
 }
 return hex(await digest.digest());
}

export function totals(files){
 return uniqueFiles(files).reduce((total,row)=>({
  tracks:total.tracks+1,bytes:total.bytes+row.bytes,seconds:total.seconds+row.seconds
 }),{tracks:0,bytes:0,seconds:0});
}
export function transferProgress(files,completed){
 let loaded=0,total=0;
 for(const row of uniqueFiles(files)){
  if(['duplicate','skipped'].includes(row.status))continue;
  total+=row.bytes;
  if(['preparing','ready','failed'].includes(row.status)){loaded+=row.bytes;continue;}
  for(const part of new Set([...(row.parts??[]),...(completed.get(row.sha256)??[])])){
   const remaining=row.bytes-(part-1)*partSize;
   if(Number.isInteger(part)&&part>0&&remaining>0)loaded+=Math.min(remaining,partSize);
  }
 }
 return {loaded,total};
}
export function manifestPages(files){
 const pages=[];
 let bytes=0,group=[];
 for(const file of files){
  const size=new TextEncoder().encode(JSON.stringify(file)).length+1;
  if(size>60000)throw Error('Shorten this file or folder name.');
  if(group.length>=20||bytes+size>60000){pages.push(group);bytes=0;group=[];}
  group.push(file);
  bytes+=size;
 }
 if(group.length)pages.push(group);
 return pages;
}
