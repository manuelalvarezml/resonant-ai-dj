import {probeAudio} from './adapters.js';

export const extensions='.mp3,.m4a,.wav,.flac,.aif,.aiff';
export const partSize=8*1024**2;
export const fileSizeLimit=1024**3;
const hex=bytes=>Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
// The server reserves against the first occurrence of a repeated hash.
export function uniqueFiles(files){
 const unique=new Map();
 for(const file of files)if(!unique.has(file.sha256))unique.set(file.sha256,file);
 return [...unique.values()];
}
export const readyToAccept=files=>files.length>0&&files.every(f=>['ready','duplicate','skipped'].includes(f.status))&&files.some(f=>f.status!=='skipped');
export const bytesLabel=value=>value<=0?'0 MiB':value>=1024**3?(value/1024**3).toFixed(1)+' GiB':Math.max(0.1,value/1024**2).toFixed(1)+' MiB';
export const etaLabel=seconds=>{
 if(!Number.isFinite(seconds)||seconds<=0)return 'Estimating…';
 const minutes=Math.ceil(seconds/60);
 if(minutes<60)return 'about '+minutes+' min';
 return 'about '+Math.floor(minutes/60)+' hr'+(minutes%60?' '+minutes%60+' min':'');
};
const invalidSegment=value=>!value.trim()||value.length>255||value==='.'||value==='..'||
 /^[a-z]:/i.test(value)||/[\\\u0000-\u001f\u007f]/.test(value);
export function folderDestination(value){
 const path=value.normalize('NFC');
 if(!path.trim())return '';
 const parts=path.split('/');
 if(path.length>1024||parts.some(invalidSegment))throw Error('Use a relative folder path with / between folder names.');
 if(parts.at(-1).length>80)throw Error('Use up to 80 characters for the playlist name at the end of the path.');
 return path;
}
export function uploadPath(file){
 const segments=(file.webkitRelativePath||file.name).normalize('NFC').split('/');
 if(segments.some(invalidSegment))throw Error('Invalid folder or file name.');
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
 const sum={tracks:0,bytes:0,seconds:0,storageBytes:0};
 for(const row of uniqueFiles(files)){
  const seconds=Math.ceil(row.seconds);
  sum.tracks++;
  sum.bytes+=row.bytes;
  sum.seconds+=seconds;
  sum.storageBytes+=row.bytes+(/\.mp3$/i.test(row.name)?0:40000*seconds);
 }
 return sum;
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
