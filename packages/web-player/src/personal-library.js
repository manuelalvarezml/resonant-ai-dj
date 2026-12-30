import {escapeHTML as esc} from './model.js';

// These capabilities stay only in the transport, never in track objects,
// persisted profile state, links in the UI or PlaylistIQ requests.
export function personalMedia(value,owner,hash,allowedOrigin){
 let url;
 try{url=new URL(value);}catch{throw Error('Invalid personal playback link.');}
 const [start,root,account,collection,file,...rest]=url.pathname.split('/');
 const params=url.searchParams;
 const stamp=params.get('X-Amz-Date')?.match(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/);
 const seconds=Number(params.get('X-Amz-Expires'));
 if(url.protocol!=='https:'||url.port||url.username||url.password||url.hash||
   !/^resonant-uploads-[a-z0-9-]+\.s3\.us-east-2\.amazonaws\.com$/.test(url.hostname)||
   (allowedOrigin&&allowedOrigin!==url.origin)||start||root!=='accepted'||account!==owner||
   !/^[a-f0-9-]{36}$/.test(collection)||file!==hash+'.mp3'||rest.length||
   params.getAll('versionId').length!==1||!params.get('versionId')||params.get('versionId')==='null'||
   !params.get('X-Amz-Signature')||!stamp||
   !Number.isInteger(seconds)||seconds<1||seconds>604800)throw Error('Invalid personal playback link.');
 const [,y,m,d,h,i,s]=stamp;
 return {url:url.href,expiresAt:Date.UTC(y,m-1,d,h,i,s)+seconds*1000};
}

export function personalPlayback(media){
 let element;
 return {...media,attach(audio){
  // Without CORS the Web Audio media source would output silence.
  element=audio;
  audio.crossOrigin='anonymous';
  audio.src=media.url;
  audio.load();
 },release(){element?.removeAttribute('crossorigin');element=null;}};
}

export function folderPath(playlist,folders){
 const names=[],seen=new Set();
 const byId=new Map((folders??[]).map(row=>[row.id,row]));
 for(let node=byId.get(playlist.folderId);node&&!seen.has(node.id);node=byId.get(node.parentId)){
  names.unshift(node.name);seen.add(node.id);
 }
 if(names.at(-1)===playlist.name)names.pop();
 return names;
}
export function playlistRows(playlists,folders){
 const entries=playlists.map(p=>({p,parents:folderPath(p,folders)}));
 const search=folders?.length?'<input type="search" class="text-input" id="folder-search" placeholder="Find a folder or playlist" aria-label="Find a folder or playlist">':'';
 return search+entries.map(({p,parents})=>
  `<a class="nav-link" href="#playlist/${esc(p.id)}" data-library-playlist>
   <span>${parents.length?`<small>${parents.map(esc).join(' / ')}</small>`:''}${esc(p.name)}</span>
   <span>${p.trackIds.length} ${p.trackIds.length===1?'track':'tracks'}</span>
  </a>`).join('');
}
export function uploadDetails(track){
 const stamp=track.uploadedAt;
 const status=track.status==='analyzing'?'<p>Playable now. PlaylistIQ and DJMix will include this track after analysis.</p>':'';
 const uploaded=stamp?`<p>Uploaded <time datetime="${esc(stamp)}">${esc(new Date(stamp).toLocaleString())}</time></p>`:'';
 const tags=track.tags?.length?`<p class="personal-tags">${track.tags.map(t=>`<span>${esc(t)}</span>`).join('')}</p>`:'';
 return status+uploaded+tags;
}
