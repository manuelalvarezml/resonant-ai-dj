import {escapeHTML as esc} from './model.js';
import {spectrumMotion,setSpectrumMotion} from './spectrum-preference.js';
import {clearHostedPrivateCaches} from './account-storage.js';
export async function showAccount({cloud,profile,player,openDialog}){
 const user=cloud?.user;
 openDialog('Your account',`<p>${user?`Signed in as <strong>${esc(user.username)}</strong><br>${esc(user.email)}`:'Local preview'}</p><h3>Spectrum animation</h3><label><select id="spectrum-motion" class="text-input"><option value="full" ${spectrumMotion()==='full'?'selected':''}>Full animation</option><option value="system" ${spectrumMotion()==='system'?'selected':''}>Follow device Reduce Motion</option></select></label><p class="muted">Full animation keeps the music visualization smooth even with Reduce Motion enabled. Other interface motion still follows your device setting.</p><div id="link-google"></div><p role="status" id="google-link-message" class="muted"></p><h3>Your data</h3><p>Your playlists, PlaylistIQ results and listening history are private to your account. ${cloud?.library?'Everyone can explore Default. Your Personal library is private to your account. Switching libraries stops playback and clears the queue.':''}</p><p class="muted">For the first 30 days we measure time to first playback, playlist creation and repeat visits. During this test, the owner sees sign-in counts, signup methods, return visits, listening totals, feature use and app navigation/click events. Detailed events expire after 90 days. No passwords, keystrokes, typed prompts or other browsing are included in click tracking.</p>${user?.role==='owner'?'<button class="button secondary" id="open-analytics">Testing analytics</button>':''}${user?'<button class="button secondary" id="sign-out">Sign out</button>':''}<p id="account-message" role="status"></p>`);
 if(user&&!location.hostname.endsWith('.cloudfront.net'))googleSettings(cloud);
 document.querySelector('#spectrum-motion').onchange=e=>setSpectrumMotion(e.target.value);
 const logout=document.querySelector('#sign-out');if(logout)logout.onclick=async()=>{logout.disabled=true;try{player.clear();await profile.sync();await cloud.fetchJSON('/api/session/logout',{method:'POST',headers:{'Content-Type':'application/json','X-Resonant-CSRF':cloud.csrf},body:'{}'});clearHostedPrivateCaches(localStorage);sessionStorage.clear();localStorage.setItem('resonant:account-change',crypto.randomUUID());location.replace('/login/index.html');}catch(e){document.querySelector('#account-message').textContent=e.message;logout.disabled=false;}};
 const admin=document.querySelector('#open-analytics');if(admin)admin.onclick=async()=>{admin.disabled=true;try{const data=await cloud.fetchJSON('/api/admin/analytics');openDialog('Testing analytics',`<p>${data.totals.users} accounts · ${(data.totals.seconds/3600).toFixed(2)} hours listened · ${data.totals.prompts} PlaylistIQ requests</p>${accessReport(data)}<p class="muted">Event counts cover the latest 1,000 retained events per user (up to 90 days). Listening totals are cumulative.</p>${data.users.map(u=>`<section><h3>${esc(u.username)} ${u.role==='owner'?'· owner':''}</h3><p>${(u.seconds/60).toFixed(1)} minutes · ${u.starts} starts · ${u.qualified} qualified plays · ${u.completed} completions · ${u.skipped} early skips · ${u.playlists} playlists · ${u.prompts} requests</p>${u.truncated?'<p>Event sample limit reached.</p>':''}<details><summary>Feature use (${u.events} events)</summary>${Object.entries(u.eventCounts).map(([key,n])=>`<p>${esc(key)}: ${n}</p>`).join('')||'<p>No events yet.</p>'}</details><details><summary>Recent navigation and clicks</summary><ol>${u.recentPath.map(e=>`<li><small>${esc(new Date(e.at).toLocaleString())} · session ${esc(e.session.slice(0,6))}</small><br>${esc(e.view)} → ${esc(e.action)} (${esc(e.type)})</li>`).join('')||'<li>No events yet.</li>'}</ol></details></section>`).join('')}`);}catch(e){document.querySelector('#account-message').textContent=e.message;admin.disabled=false;}};
}

function funnelReport(f){
 if(!f)return '';
 const ratio=(n,d)=>d?Math.round(n/d*100)+'%':'—';
 const row=(title,n,base)=>`<li>${title} <strong>${n}</strong>${base===undefined?'':' · '+ratio(n,base)}</li>`;
 return `<h3>Sign-in funnel</h3>
 <p class="muted">Last 30 UTC dates. Each percentage uses the previous step. A sign-in visit lasts up to 30 minutes and ends at successful authentication.</p>
 <ol>
 ${row('Reached sign-in',f.landed)}
 ${row('Submitted a sign-in method',f.started,f.landed)}
 ${row('Signed in or joined',f.signedIn,f.started)}
 </ol>
 <h3>New listeners</h3>
 <p class="muted">Existing sign-ins are excluded below. First playback requires song progress. A return means reopening the app after playlist creation, at least 24 hours after joining.</p>
 <ol>
 ${row('Joined',f.joined)}
 ${row('Played a song',f.played,f.joined)}
 ${row('Created a playlist after playing',f.playlist,f.played)}
 ${row('Came back',f.returned,f.playlist)}
 </ol>
 <p>Reached the player · ${f.opened}/${f.joined}<br>
 Median time from landing to first play · ${f.medianSeconds===null?'—':Math.floor(f.medianSeconds/60)+'m '+f.medianSeconds%60+'s'}<br>
 Created a playlist in any order · ${f.anyPlaylist}/${f.joined}<br>
 Came back after 24 hours in any order · ${f.revisited}/${f.joined}</p>
 <p class="muted">${f.playlist-f.eligible} playlist creators are still in their first day. Day 1–7 return rate uses only listeners with eight full days of observation.</p>
 <p>Day 1–7 returns · ${f.weekReturns}/${f.weekEligible} · ${ratio(f.weekReturns,f.weekEligible)}</p>`;
}

function accessReport(data){
 if(!data.access)return '';
 const {google,signup,password,delivery,code}=data.access;
 const summary=(name,n)=>{
  const created=n.created??0,signedIn=n.signedIn??0,conflicts=n.conflict??0;
  const attempts=created+signedIn+n.failed+conflicts;
  return `<p><strong>${name}</strong> · ${created+signedIn}/${attempts} successful · ${n.failed} failed${conflicts?' · '+conflicts+' existing accounts':''}</p>`;
 };
 return `${funnelReport(data.funnel)}<h3>Sign-in results</h3>
 <p class="muted">Today and the previous six UTC days. Counts submitted attempts after rate limits. Dismissed Google prompts aren’t counted.</p>
 ${summary('Google',google)}
 ${delivery?`<p>Code emails · ${delivery.sent} accepted for delivery · ${delivery.failed} failed or limited</p>${summary('Email code',code)}`:''}
 ${signup.created+signup.failed?summary('Earlier email signup',signup):''}${summary('Password sign-in',password)}
 <p>New accounts · ${google.created} Google · ${signup.created+(code?.created??0)} email</p>
 <h3>What listeners do after signup</h3>
 <p class="muted">Cumulative outcomes by original signup method. Return visits require activity on two or more UTC dates in the last seven days, based on the retained event sample. Owner accounts excluded.</p>
 ${data.activation.filter(g=>g.listeners).map(g=>`<p><strong>${({google:'Google',email:'Password',code:'Email code',unknown:'Earlier accounts'})[g.method]}</strong> · ${g.listeners} listeners<br>${g.played} with a qualified play · ${g.searched} used PlaylistIQ · ${g.saved} have a playlist · ${g.returned} returned</p>`).join('')}`;
}

function googleSettings(cloud){
 const target=document.querySelector('#link-google'),message=document.querySelector('#google-link-message');
 if(cloud.user.googleLinked){
  message.textContent='Google sign-in is connected.';
  return;
 }
 // Load the third-party script only when a listener chooses to link.
 const trigger=document.createElement('button');
 trigger.className='button secondary';
 trigger.textContent='Link Google';
 target.append(trigger);
 trigger.onclick=async()=>{
  trigger.disabled=true;
  message.textContent='Choose the Google account that matches your email.';
  try{
   const config=await cloud.fetchJSON('/api/auth/config');
   if(!config.googleClientId)throw Error();
   if(!globalThis.google?.accounts?.id)await new Promise((resolve,reject)=>{
    const script=document.createElement('script');
    script.src='https://accounts.google.com/gsi/client';
    script.onload=resolve;
    script.onerror=reject;
    document.head.append(script);
   });
   if(!target.isConnected)return;
   google.accounts.id.initialize({client_id:config.googleClientId,nonce:config.nonce,auto_select:false,
    callback:async({credential})=>{
     if(!target.isConnected||target.inert)return;
     target.inert=true;
     try{
      await cloud.fetchJSON('/api/session/link-google',{method:'POST',headers:{'Content-Type':'application/json','X-Resonant-CSRF':cloud.csrf},body:JSON.stringify({credential})});
      target.replaceChildren();
      message.textContent='Google is linked. You can now sign in either way.';
      cloud.user.googleLinked=true;
     }catch(error){
      target.replaceChildren(trigger);
      trigger.disabled=false;
      message.textContent=error.message;
     }finally{target.inert=false;}
    }
   });
   target.replaceChildren();
   google.accounts.id.renderButton(target,{theme:'outline',size:'large',text:'continue_with'});
  }catch{
   target.replaceChildren(trigger);
   trigger.disabled=false;
   message.textContent='Google is unavailable. Please try again later.';
  }
 };
}
