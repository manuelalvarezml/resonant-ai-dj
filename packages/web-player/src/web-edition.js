import {resolveCreatedMix} from './playlist-mixes.js';
import {mountGeneratedMixes} from './generated-mixes.js';
import {mountDecks} from './mix-visualization.js';
import {serverlessTransport} from './serverless.js';
import {escapeHTML as esc,formatTime} from './model.js';
export const guideHTML=()=>`<div class="web-guide"><article><h2>Inside Resonant</h2><p>A shared music collection, ready to explore. Every included track has completed the current audio analysis pipeline.</p></article><article><h2>How to use</h2><p>Browse, filter and play the library. In PlaylistIQ, describe a moment or a mood, then play the matches or save a playlist.</p></article><article><h2>What works today</h2><p>Music playback, audio features, prompt-based playlists and one DJ mix example. Everyone explores the same library; your saved playlists and favorites stay in this browser.</p></article><article><h2>What’s next</h2><p>Better mood matching, smoother playlist flow and more DJ mix controls.</p></article></div>`;
export const mixTrackDetails=[{title:'My Paradise - Edit',artist:'The Trip'},{title:'Rock The House (Original Mix)',artist:'Demi Riquísimo, The Trip (UK)'},{title:'Triple Funk',artist:'Lemon8'}];
async function mixRequest(path) {
 const cloud=serverlessTransport();
 if(cloud)return cloud.fetchJSON(path);
 const response=await fetch(path,{cache:'no-store'});
 if(!response.ok)throw Error('Mix unavailable.');
 return response.json();
}
export async function resolveMixPlayback(track,options={}){
 if(track.mixId && serverlessTransport())return resolveCreatedMix(track,options);
 if(track.mixId){
  const data=await mixRequest('/api/mixes/'+encodeURIComponent(track.mixId)+'/playback');
  const url=new URL(data.downloadUrl,location.origin);
  if(!data.downloadUrl||url.origin!==location.origin||
     !(url.pathname==='/api/mixes/'+track.mixId+'/audio/mix.m4a'||url.pathname.startsWith('/mixes/')))throw Error('Invalid mix audio address.');
  return {url:url.href,expiresAt:data.expiresAt??null,release:()=>{}};
 }
 const cloud=serverlessTransport();if(cloud?.expiresAt&&cloud.expiresAt<Date.now()+10000)await cloud.refresh();
 const url=new URL(track.mixUrl,location.origin);
 if(url.origin!==location.origin||!(url.pathname==='/api/web/mix/audio'||/^\/media\/mix-[a-f0-9]{64}\.m4a$/.test(url.pathname)))throw Error('Invalid mix audio address.');
 return{url:url.href,expiresAt:cloud?.expiresAt||null,release:()=>{}};
}
export async function mountWebMix(root,{player,tracks=[]}){
 const marker=document.createElement('p');
 marker.textContent='Loading the mix…';
 root.replaceChildren(marker);
 // Older web builds only have the example. When paired with the playlist
 // service, use its owner-scoped completed jobs and the same main player.
 const history=await mixRequest('/api/mixes').catch(()=>null);
 if(!marker.isConnected)return;
 const initial=history?.mixes?.filter(job=>job.status==='complete');
 if(initial?.length)return mountGeneratedMixes(root,{player,tracks,request:mixRequest,initial});
 let m;try{if(serverlessTransport())m=await serverlessTransport().mix();else{const response=await fetch('/api/web/mix');if(!response.ok)throw Error('Unavailable');m=await response.json();}}catch{if(marker.isConnected)root.textContent='The mix is unavailable.';return;}
 if(!marker.isConnected)return;
 const track={id:'mix-house-example',sourceVersion:'mix-house-example',title:m.title,artist:'Resonant · DJ mix',duration:m.duration_s,status:'ready',kind:'mix',mixUrl:m.url,color:0};
 root.innerHTML=`<section class="mix-workspace mv-workspace"><h2>${esc(m.title)}</h2><button class="button primary mix-main-play" type="button">Play mix <span>${formatTime(m.duration_s)}</span></button><div data-panels></div></section>`;
 const overview=`<ol class="mix-tracks numbered-editorial">${mixTrackDetails.map(t=>`<li><div><strong>${esc(t.title)}</strong><span>${esc(t.artist)}</span></div></li>`).join('')}</ol><div class="mix-transitions"><h2>Transitions</h2><ol class="numbered-editorial">${m.transitions.map(t=>`<li><button class="transition-link" type="button" data-transition="${Number(t.start_s)}">${formatTime(t.start_s)}</button></li>`).join('')}</ol><p>Each blend lasts about 30 seconds.</p><p class="mix-message" role="status"></p></div>`;
 // Fixed public example only, from examples/mvp-three-track-plan-v2.json.
 const decks=mountDecks(root.querySelector('[data-panels]'),{
  job:{id:track.id,title:m.title,status:'complete'},trackId:track.id,player,overview,playAt:seconds=>play(seconds),
  load:()=>mixTrackDetails.map((detail,index)=>({
   index,track:detail,start:m.transitions[index-1]?.start_s??0,end:m.transitions[index]?.end_s??m.duration_s,
   tempo:133,gain:[-5,-4.9,0][index]
  }))
 });
 const play=async position=>{try{if(player.current?.id!==track.id){player.queue=[track];player.index=0;player.listeningContext={source:'mix'};await player.load(position);}else{player.seek(position);if(!player.wantPlay)await player.toggle();}}catch(e){root.querySelector('.mix-message').textContent=e.message;}};
 root.querySelector('.mix-main-play').onclick=()=>void play(decks.position());
 for(const button of root.querySelectorAll('[data-transition]'))button.onclick=()=>void play(Number(button.dataset.transition));
 // Navigation does not interrupt a mix: the main player owns its lifetime.
 return ()=>decks.dispose();
}
