import {collections, presets, recipeName, recipeSummary} from './lab-recipes.js';
import {escapeHTML as esc} from './model.js';
import {request} from './playlist-mixes.js';

const pending=job=>['dispatching','preparing'].includes(job?.status);

// One separately signed audition per click. Listing, restoring and polling
// are read-only, including after a tab has been suspended.
export function mountCatalog(root,{base,slots,select,submit,ready,progress,playingId}) {
  const catalog=root.querySelector('.lab-catalog');
  catalog.innerHTML=`<header>Recipe catalog <small>${presets.length}</small></header>
    <p>Choose a recipe for slot 4. New renders count toward your mix limit.</p>
    <div class="lab-shelf">${Object.entries(collections).map(([group,items])=>
      `<section><h4>${esc(group)}</h4>${items.map(({name,settings})=>
        `<button type="button" data-try="${esc(name)}" title="${esc(recipeSummary(settings))}">${esc(name)}<small></small></button>`
      ).join('')}</section>`).join('')}</div>`;
  const buttons=[...catalog.querySelectorAll('[data-try]')];
  const cancel=root.querySelector('[data-stop-try]');
  const message=root.querySelector('[data-try-status]');
  const saved=new Map();
  let closed=false, busy='', job, timer, checking=false;
  const existing=name=>slots.findIndex(s=>s.name===name);
  function sync(){
    for(const button of buttons){
      const name=button.dataset.try, i=existing(name);
      const hint=name===busy?'Rendering…':i>=0?'Play '+(i+1):saved.has(name)?'Ready':'+';
      button.disabled=!!busy && (i<0||i===3);
      button.querySelector('small').textContent=hint;
      button.setAttribute('aria-label',(i>=0?'Play ':saved.has(name)?'Load ':'Render ')+name);
      button.dataset.ready=String(i>=0||saved.has(name));
    }
    cancel.hidden=!pending(job);
    progress(busy);
  }
  function finish(text){
    job=null;
    busy='';
    message.textContent=text;
    sync();
  }
  async function follow(next){
    if(closed)return;
    job=next;
    if(pending(job)){
      sync();
      timer=setTimeout(check,1500);
    }else if(job.status==='complete'){
      const {previews}=await request('/api/mixes/'+job.id+'?view=timeline');
      if(closed)return;
      if(previews?.length!==1)throw Error('Audition unavailable.');
      saved.set(busy,job);
      ready(job,previews[0]);
      finish('');
    }else finish(job.error??(job.status==='cancelled'?'Audition cancelled.':'Audition unavailable.'));
  }
  async function check(){
    if(closed||checking||!job)return;
    clearTimeout(timer);
    checking=true;
    try{await follow(await request('/api/mixes/'+job.id));}
    catch(error){
      if(closed)return;
      if(error.status===404||error.status===409)finish('This audition is unavailable.');
      else {
        message.textContent='Reconnecting to your audition…';
        timer=setTimeout(check,5000);
      }
    }finally{checking=false;}
  }
  async function load(preset,stored){
    busy=preset.name;
    message.textContent='';
    sync();
    try{await follow(stored??await submit(preset.settings));}
    catch(error){
      if(closed)return;
      if(job)void check();
      else finish(error.status && error.status<500?error.message:'Could not confirm the render. Choose this recipe again to reconnect.');
    }
  }
  function closeShelf(){
    root.querySelector('[data-catalog]').setAttribute('aria-expanded','false');
    catalog.classList.remove('is-open');
  }
  root.querySelector('[data-catalog]').onclick=e=>{
    e.currentTarget.setAttribute('aria-expanded',String(catalog.classList.toggle('is-open')));
  };
  catalog.onclick=e=>{
    const button=e.target.closest('[data-try]');
    if(!button||button.disabled)return;
    closeShelf();
    const name=button.dataset.try, i=existing(name);
    if(i>=0)return select(i);
    if(!busy)void load(presets.find(p=>p.name===name),saved.get(name));
  };
  cancel.onclick=async()=>{
    if(!job)return;
    cancel.disabled=true;
    try{await request('/api/mixes/'+job.id+'/cancel',{});await check();}
    catch(error){if(!closed)message.textContent=error.message;}
    finally{cancel.disabled=false;}
  };
  const resume=()=>{if(!document.hidden && pending(job))void check();};
  document.addEventListener('visibilitychange',resume);
  sync();
  request('/api/mixes?view=lab&auditionOf='+encodeURIComponent(base.id)).then(({mixes})=>{
    if(closed||busy||slots[3])return;
    const history=mixes.filter(j=>j.auditionOf===base.id&&j.expiresAt>Date.now()&&j.recipes?.length===1);
    for(const j of history){
      const name=recipeName(j.recipes[0]);
      if(j.status==='complete'&&!saved.has(name))saved.set(name,j);
    }
    const latest=history.find(pending)??history.find(j=>'mix:'+j.id===playingId)??saved.values().next().value;
    if(latest)void load({name:recipeName(latest.recipes[0])},latest);
  }).catch(()=>{ /* A missing history must not prevent a new audition. */ });
  return ()=>{
    closed=true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange',resume);
  };
}
