import {artworkThumbnail} from './artwork.js';
import {icon} from './icons.js';
import {mountCatalog} from './lab-catalog.js';
import {automatic,mountRecipes,presets,recipeName,recipeRequest,recipeSummary} from './lab-recipes.js';
import {trackFacts} from './library-query.js';
import {mixTimeline, transitions} from './mix-timeline.js';
import {mountDecks} from './mix-visualization.js';
import {escapeHTML as esc} from './model.js';
import {request} from './playlist-mixes.js';

const styles = {
  swap: ['Bass swap', 'Bring in the highs first and switch bass halfway through.'],
  layer: ['Long blend', 'Layer the highs gradually, then ease out deck A.'],
  cut: ['Quick cut', 'Switch decks in 80 milliseconds.'],
  dip: ['Fade through', 'Fade A to silence before bringing B in.'],
  fade: ['Crossfade', 'Cross the faders over one bar.']
};
const reasons = {
  tempo: 'A shared tempo would exceed the 7% stretch limit. Keep the rhythms apart.',
  phase: 'The beat grids drift apart. Limit the overlap to a bar or less.',
  dense: 'Both section labels suggest a busy arrangement. Keep the handoff short.',
  key: 'The estimated keys are distant or uncertain. Limit harmonic overlap.',
  space: 'Light sections, related keys and steady beats leave room for a long blend.',
  grid: 'The beats and keys line up. Control the overlap to keep a single bassline in front.'
};
const fold = value => value.normalize('NFKD').toLowerCase().replace(/\p{M}/gu,'')
  .replace(/['’]/g,'').replace(/[^\p{L}\p{N}]+/gu,' ').trim();

export function matchTracks(tracks, text) {
  const query=fold(text);
  if (!query) return {options: text.trim() ? [] : tracks};
  const terms=query.split(' ');
  const exact=[], rest=[];
  for (const track of tracks) {
    const title=fold(track.title), artist=fold(track.artist);
    const full=title+' '+artist;
    if (title===query || full===query || artist+' '+title===query) exact.push(track);
    else if (terms.every(t=>full.includes(t))) rest.push(track);
  }
  const options=exact.concat(rest);
  return {options, selected:exact.length===1 || options.length===1 ? options[0] : null};
}

// Try every separator. A title may itself contain "with".
export function parsePair(text, tracks) {
  if (!/^(?:please\s+)?mix\s+/i.test(text.trim()) && !text.includes('→')) return null;
  const value=text.trim().replace(/^(?:please\s+)?mix\s+/i,'');
  const splits=[...value.matchAll(/\s+with\s+|\s*→\s*/gi)].map(m=>
    [value.slice(0,m.index),value.slice(m.index+m[0].length)]);
  if (!splits.length) return null;
  if (splits.length===1) return splits[0];
  const viable=splits.filter(pair=>pair.every(q=>matchTracks(tracks,q).options.length));
  if (viable.length===1) return viable[0];
  const exact=viable.filter(pair=>pair.every(q=>matchTracks(tracks,q).selected));
  return exact.length===1 ? exact[0] : null;
}

const pending = job => ['dispatching','preparing'].includes(job?.status);
const sessions = new WeakMap();
function pairTitle(pair) {
  // Reserve space for both titles, even for long remixes and astral characters.
  return pair.map(({title})=>title.length<=48 ? title :
    title.slice(0,47).replace(/[\uD800-\uDBFF]$/,'')+'…').join(' → ');
}

export async function submitPair(cloud, pair, send=request, recipes, auditionOf) {
  const trackIds=pair.map(t=>t.id);
  if (trackIds.length!==2 || trackIds[0]===trackIds[1]) throw Error('Choose two different tracks.');
  const releaseId=cloud.manifest.releaseId;
  const settings=recipeRequest(recipes);
  if(auditionOf)settings.auditionOf=auditionOf;
  const key=['resonant:lab',cloud.scope??cloud.user.id,releaseId,...trackIds,...(auditionOf?[auditionOf]:[])].join(':')+
    (settings.recipes?':'+JSON.stringify(settings.recipes):'');
  let saved;
  try { saved=JSON.parse(sessionStorage.getItem(key)); } catch {}
  const idempotencyKey=saved?.until>Date.now()?saved.idempotencyKey:crypto.randomUUID();
  try { sessionStorage.setItem(key,JSON.stringify({idempotencyKey,until:Date.now()+86400000})); } catch {}
  const title=pairTitle(pair);
  const job=await send('/api/mixes',{releaseId,trackIds,title,lab:true,idempotencyKey,...settings});
  try { sessionStorage.removeItem(key); } catch {}
  return job;
}

function mountComparison(root, job, result, player, tracks, edit, submit) {
  const recipes=job.recipes??automatic();
  const slots=result.previews.map((option,i)=>{
    const join=option.transitions[0];
    const recipe=presets.find(p=>p.name===join.recipe_name)?.settings??recipes[i];
    const name=recipe==='auto'?styles[option.technique][0]:recipeName(recipe);
    const hint=job.recipes?(recipes[i]==='auto'?'Auto ':'Recipe ')+(i+1):
      i?'Rank '+(i+1):'Best match';
    return {job,preview:i,option,recipe,name,hint};
  });
  const current=s=>player.current?.id==='mix:'+s.job.id&&player.current.preview===s.preview;
  let active=Math.max(0,slots.findIndex(current)), decks, startAt, busy='';
  root.innerHTML=`<div class="lab-compare"><div class="lab-main">
    <div class="lab-choices" role="group" aria-label="Compare transitions">
    ${[0,1,2,3].map(i=>`<button type="button" data-style="${i}"><span></span><b></b><small></small></button>`).join('')}
    </div>
    <div class="lab-try"><span role="status" data-try-status></span>
      <button type="button" data-stop-try hidden>Cancel audition</button></div>
    <div class="lab-about"><p></p>
      <button type="button" data-catalog aria-expanded="false">Recipe catalog</button>
      <button type="button" data-edit-recipe>Edit recipes</button>
      <button type="button" data-jump>Jump to switch</button></div>
    <aside class="lab-catalog" aria-label="Recipe catalog"></aside>
    <div data-panels></div></div></div>`;
  const buttons=[...root.querySelectorAll('[data-style]')];
  root.querySelector('[data-edit-recipe]').onclick=()=>{
    const i=Math.min(active,2);
    edit(i,slots[active].recipe);
  };
  function sync(){
    buttons.forEach((button,i)=>{
      const s=slots[i];
      const pending=i===3&&busy;
      const playing=s&&current(s)&&player.wantPlay;
      const name=pending||s?.name||'Audition';
      const hint=pending?'Rendering…':s?.hint??'From catalog';
      button.disabled=!!pending;
      button.setAttribute('aria-pressed',String(i===active&&!pending));
      button.dataset.empty=String(!s);
      button.setAttribute('aria-label',!s&&!pending?'Choose an audition from the recipe catalog':(button.disabled?'':playing?'Pause ':'Play ')+name+' · '+hint);
      button.querySelector('b').textContent=name;
      button.querySelector('small').textContent=hint;
      button.querySelector('span').innerHTML=button.disabled||!s?(pending?'…':'+'):icon(playing?'pause':'play');
    });
  }
  function playAt(start) {
    const s=slots[active];
    if (current(s) && !['ended','error'].includes(player.status)) {
      player.seek(start);
      if (!player.wantPlay) return player.toggle();
      return;
    }
    const mixId=s.job.id;
    return player.setQueue([{id:'mix:'+mixId,mixId,preview:s.preview,kind:'mix',sourceVersion:mixId+'-'+s.preview,
      title:job.title,artist:'Mix Lab · '+s.name,duration:s.option.duration_s,status:'ready',color:0}],
      0,{source:'mix'},start);
  }
  function show(index) {
    active=index;
    const {option,recipe,job:source,preview}=slots[index];
    const clips=mixTimeline(option,tracks);
    const join=clips && transitions(clips)[0];
    const jump=root.querySelector('[data-jump]');
    const tight=join?.automation.entry_s!=null;
    startAt=tight ? Math.max(0,join.start+join.automation.hold_s-4) : 0;
    const loop=clips?.[0].regions?.[0];
    if(loop)startAt=Math.min(startAt,Math.max(0,loop.mixStart-1));
    jump.hidden=!join;
    jump.textContent=tight?'From start':'Jump to switch';
    jump.onclick=()=>playAt(tight?0:Math.max(0,join.start+join.automation.swap_s-3));
    const fit=!job.recipes && index===0 ? reasons[result.recommendation] : '';
    root.querySelector('[data-edit-recipe]').textContent=index===3?'Edit in slot 3':'Edit recipes';
    const details=recipe==='auto'?styles[option.technique][1]:recipeSummary(recipe);
    root.querySelector('.lab-about p').textContent=[fit,details,...(option.adjustments??[])].filter(Boolean).join(' · ');
    decks?.dispose();
    decks=mountDecks(root.querySelector('[data-panels]'),{job:{...source,preview,previewStart:startAt},player,
      playAt,load:()=>clips,overview:''});
    sync();
  }
  function select(i){
    if(!slots[i]){
      const toggle=root.querySelector('[data-catalog]');
      if(toggle.offsetWidth)toggle.click();
      else root.querySelector('[data-try]')?.focus();
      return;
    }
    if(i!==active){
      show(i);
      return playAt(startAt);
    }
    if(current(slots[i])&&!['ended','error'].includes(player.status))return player.toggle();
    return playAt(current(slots[i])?startAt:decks.position());
  }
  buttons.forEach((button,i)=>{button.onclick=()=>select(i);});
  show(active);
  const disposeCatalog=mountCatalog(root,{
    base:job,slots,select,submit,playingId:player.current?.id,
    progress:name=>{
      if(name&&!busy&&active===3&&current(slots[3])&&player.wantPlay)player.toggle();
      busy=name;
      sync();
    },
    ready:(source,option)=>{
      const recipe=source.recipes[0];
      slots[3]={job:source,preview:0,option,recipe,name:recipeName(recipe),hint:'Audition'};
      // A finished render never starts playback or interrupts another choice.
      if(active===3||current(slots[3])){
        show(3);
      }
    }
  });
  player.addEventListener('change',sync);
  return ()=>{disposeCatalog();player.removeEventListener('change',sync);decks?.dispose();};
}

export function mountMixLab(root,{player,tracks,cloud}) {
  const catalog=tracks.filter(t=>t.kind==='cloud' && t.status==='ready').sort((a,b)=>a.title.localeCompare(b.title));
  const byId=new Map(catalog.map(t=>[t.id,t]));
  if (!sessions.has(cloud)) sessions.set(cloud,{text:['',''],chosen:[],recipes:automatic()});
  const state=sessions.get(cloud);
  let closed=false, timer, revision=0, history=[], disposeDecks;
  const $=s=>root.querySelector(s);
  root.innerHTML=`<section class="mix-workspace mv-workspace mix-lab">
    <div class="lab-top"><h2>Mix Lab</h2>
      <label class="mv-version" hidden>Recent pairs<select aria-label="Recent pairs"></select></label>
      <button type="button" class="button secondary" data-new hidden>Change tracks</button>
    </div>
    <form autocomplete="off">
      <div class="lab-instructions"><p>Choose two tracks or type “Mix <em>title</em> with <em>title</em>” in A. Auto ranks three recipes for this pair.</p>
        <button type="button" data-swap>⇄ Swap</button>
        <button class="button primary" type="submit">Mix tracks</button>
      </div>
      <div data-recipes></div>
      <div class="lab-bins">${['Outgoing','Incoming'].map((label,i)=>`<section>
        <label><b>${i?'B':'A'}</b> ${label}<input type="search" aria-label="Deck ${i?'B':'A'} · ${label}" placeholder="Title or artist" maxlength="500"></label>
        <div class="lab-list" role="group" aria-label="${label} tracks"></div>
      </section>`).join('')}</div>
    </form>
    <div class="lab-message"><p role="status"></p><button type="button" data-cancel hidden>Cancel</button></div>
    <div data-results></div>
    </section>`;
  const inputs=[...root.querySelectorAll('input')], lists=[...root.querySelectorAll('.lab-list')];
  const form=$('form'), recent=$('select'), results=$('[data-results]'), next=$('[data-new]');
  const message=$('[role=status]'), cancel=$('[data-cancel]'), submit=$('[type=submit]');
  const status=text=>{message.textContent=text;};
  const refreshRecipes=mountRecipes($('[data-recipes]'),state,()=>status(''));
  const typedPair=()=>state.chosen[0] ? null : parsePair(state.text[0],catalog);
  function renderPair() {
    const command=typedPair();
    const queries=command ?? state.text;
    const matches=queries.map(q=>matchTracks(catalog,q));
    const chosen=matches.map(({selected},i)=>state.chosen[i] ?? selected);
    const a=chosen[0] && trackFacts(chosen[0]).bpm;
    lists.forEach((list,i)=>{
      const text=i && command ? command[1] : state.text[i];
      if (inputs[i].value!==text) inputs[i].value=text;
      const {options}=matches[i];
      let rows=options;
      if (i && a && !queries[i]) {
        const delta=t=>Math.abs((trackFacts(t).bpm??0)-a);
        rows=options.filter(t=>t!==chosen[0]).sort((x,y)=>delta(x)-delta(y));
      }
      list.innerHTML=rows.map(t=>{
        const {bpm,key}=trackFacts(t);
        return `<button type="button" data-track="${esc(t.id)}" aria-pressed="${t===chosen[i]}">
          ${artworkThumbnail(t)}<span><strong>${esc(t.title)}</strong><small>${esc(t.artist)}</small></span>
          <small>${bpm?Math.round(bpm)+' BPM':''} ${esc(key)}</small>${t===chosen[i]?icon('check'):''}</button>`;
      }).join('') || '<p>No matches. Try a shorter title or the artist.</p>';
      list.scrollTop=0;
    });
    return chosen;
  }
  inputs.forEach((input,i)=>{
    input.oninput=()=>{
      if (i===1) {
        const pair=typedPair();
        if (pair) state.text[0]=pair[0];
      }
      state.text[i]=input.value;
      state.chosen[i]=null;
      if (!i && typedPair()) {
        state.chosen[1]=null;
        state.text[1]='';
      }
      status('');
      renderPair();
    };
    lists[i].onclick=e=>{
      const button=e.target.closest('[data-track]');
      if (!button) return;
      const pair=typedPair();
      if (pair) state.text=pair;
      const track=byId.get(button.dataset.track);
      state.text[i]=track.title;
      state.chosen[i]=track;
      status('');
      const chosen=renderPair();
      if (chosen.every(Boolean)) submit.focus({preventScroll:true});
      else inputs[1-i].focus({preventScroll:true});
    };
  });
  $('[data-swap]').onclick=()=>{
    state.text=(typedPair()??state.text).reverse();
    state.chosen=[state.chosen[1],state.chosen[0]];
    renderPair();
  };
  function choices() {
    const available=history.filter(j=>j.expiresAt>Date.now() && (pending(j)||j.status==='complete'));
    recent.replaceChildren(new Option('Recent pairs · 7 days',''),...available.map(j=>{
      const suffix=j.recipes?' · '+j.recipes.map(recipeName).join(' / ')+' · '+new Date(j.created*1000).toLocaleString():'';
      return new Option(j.title+suffix,j.id);
    }));
    recent.value=state.job?.id??'';
    recent.parentElement.hidden=!available.length;
  }
  function reset() {
    clearTimeout(timer);
    revision++;
    disposeDecks?.();
    disposeDecks=null;
    results.replaceChildren();
    status('');
    cancel.hidden=true;
  }
  function edit(index=-1, recipe) {
    if(recipe)state.recipes[index]=recipe;
    reset();
    state.job=null;
    state.editing=true;
    form.hidden=false;
    next.hidden=true;
    recent.disabled=false;
    refreshRecipes(index);
    renderPair();
    choices();
  }
  next.onclick=()=>edit();
  recent.onchange=()=>{
    const job=history.find(j=>j.id===recent.value);
    if (job) void open(job);
    else edit();
  };
  async function open(job) {
    if (closed) return;
    reset();
    const version=revision;
    state.job=job;
    state.recipes=job.recipes?.slice()??automatic();
    state.editing=false;
    history=[job,...history.filter(j=>j.id!==job.id)];
    const pair=job.trackIds.map(id=>byId.get(id));
    if (pair.every(Boolean)) {
      state.chosen=pair;
      state.text=pair.map(t=>t.title);
    }
    form.hidden=true;
    next.hidden=recent.disabled=pending(job);
    choices();
    if (pending(job)) {
      status(job.title+' · '+(job.rendering?'Rendering preview '+job.rendering+' of 3…':'Preparing the tracks…'));
      cancel.hidden=false;
      timer=setTimeout(check,1500);
      return;
    }
    if (job.status!=='complete') {
      edit();
      status(job.error??(job.status==='cancelled'?'Cancelled.':'This preview is no longer available.'));
      return;
    }
    status('Loading previews…');
    try {
      const result=await request('/api/mixes/'+job.id+'?view=timeline');
      if (closed || version!==revision) return;
      status('');
      disposeDecks=mountComparison(results,job,result,player,tracks,edit,
        recipe=>submitPair(cloud,pair,request,[recipe],job.id));
      timer=setTimeout(check,Math.max(1000,job.expiresAt-Date.now()+100));
    } catch(error) { reconnect(version,error); }
  }
  function reconnect(version,error) {
    if (closed || version!==revision) return;
    if (error.status===404 || error.status===409) {
      history=history.filter(j=>j.id!==state.job.id);
      edit();
      status('This pair has expired or is unavailable. Choose two tracks to mix again.');
      return;
    }
    status('Reconnecting to your previews…');
    timer=setTimeout(check,5000);
  }
  async function check() {
    clearTimeout(timer);
    const version=++revision;
    try {
      const job=await request('/api/mixes/'+state.job.id);
      if (!closed && version===revision) void open(job);
    } catch(error) { reconnect(version,error); }
  }
  const resume=()=>{
    if (!document.hidden && state.job && (pending(state.job)||state.job.expiresAt<=Date.now())) void check();
  };
  cancel.onclick=async()=>{
    const job=state.job;
    cancel.disabled=true;
    try {
      await request('/api/mixes/'+job.id+'/cancel',{});
      if (!closed && state.job?.id===job.id) void check();
    } catch(error) { if (!closed) status(error.message); }
    finally { cancel.disabled=false; }
  };
  async function follow(submission) {
    submit.disabled=recent.disabled=true;
    form.hidden=true;
    status('Submitting your pair…');
    try {
      const job=await submission;
      state.job=job;
      if (!closed) void open(job);
    } catch(error) {
      if (!closed) {
        edit();
        status(error.status && error.status<500 ? error.message :
          'Could not confirm the render. Submit this same pair again to reconnect.');
      }
    } finally {
      if (state.submission===submission) state.submission=null;
      if (!closed) submit.disabled=false;
    }
  }
  form.onsubmit=e=>{
    e.preventDefault();
    if (state.submission) return;
    const pair=renderPair();
    const missing=pair.findIndex(t=>!t);
    if (missing>=0) {
      status('Choose a single track for deck '+(missing?'B':'A')+'.');
      inputs[missing].focus();
      return;
    }
    if (pair[0]===pair[1]) {
      status('Choose two different tracks.');
      return;
    }
    try { recipeRequest(state.recipes); } catch(error) { status(error.message); return; }
    state.editing=false;
    state.submission=submitPair(cloud,pair,request,state.recipes);
    void follow(state.submission);
  };
  document.addEventListener('visibilitychange',resume);
  if (state.submission) void follow(state.submission);
  else if (state.job) {
    form.hidden=true;
    status('Loading previews…');
    void check();
  }
  else renderPair();
  request('/api/mixes?view=lab').then(({mixes})=>{
    if (closed) return;
    history=[...mixes.filter(j=>j.lab && j.id!==state.job?.id)];
    if (state.job) history.unshift(state.job);
    choices();
    if (!state.submission && !state.job && !state.editing && !state.text.some(Boolean)) {
      const latest=history.find(pending)??history.find(j=>j.status==='complete');
      if (latest) void open(latest);
    }
  }).catch(()=>{if (!closed && !state.job && !state.submission) status('Recent pairs are unavailable.');});
  return ()=>{
    closed=true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange',resume);
    disposeDecks?.();
  };
}
