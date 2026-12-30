import {escapeHTML as esc, formatTime} from './model.js';
import {editLabel, editing} from './edit-progress.js';
import {auditionStart} from './mix-editor.js';
import {mixTimeline, transitions} from './mix-timeline.js';
import {timeLabel, versionGroups, versionName, versionOption, visibleVersion} from './mix-versions.js';
import {mountPrompt} from './mix-prompt.js';
import {mountDecks} from './mix-visualization.js';

const terminal = new Set(['complete','failed','cancelled','expired']);
const labels = {
  dispatching:'Preparing…', preparing:'Preparing…', playable:'Ready to listen · rendering continues',
  verifying:'Ready to listen · checking audio', complete:'Complete', failed:'Could not create this mix',
  cancelled:'Cancelled', expired:'Expired'
};

function overview(job) {
  const warnings = job.warnings ?? [];
  const handoffs = warnings.filter(w => w.includes('short handoff (not beatmatched)') || w.includes('without beat sync')).length;
  const order = warnings.find(w=>w.startsWith('Mix order adjusted'));
  const details = warnings.filter(w=>w!==order);
  return `${order ? '<p>'+esc(order)+'</p>' : ''}${handoffs ? `<p>${handoffs} transition${handoffs===1?'':'s'} without beat sync</p>` : ''}
    ${warnings.some(w=>w.startsWith('Automatically fitted')) ? '<p>Shorter excerpts keep this mix under 60 minutes. Every selected track is included.</p>' : ''}
    ${details.length ? `<details><summary>Transition details and listening review</summary><ul>${details.map(w=>`<li>${esc(w)}</li>`).join('')}</ul></details>` : order ? '' : '<p>Mix follows the playlist order.</p>'}`;
}

function mixRow(node, {player, tracks, request, refresh, report, edits, choose, draft}) {
  let decks, job, closed = false;
  const $ = selector => node.querySelector(selector);
  node.className = 'created-mix';
  node.innerHTML = `<div class="mv-title"><h3 tabindex="-1"></h3>
    <label class="mv-version" hidden><b aria-hidden="true"></b>
      <select data-mix-version aria-label="Mix version"></select>
    </label>
    <button type="button" data-view-prompt aria-expanded="false" hidden>View prompt</button>
    </div><div><p role="status"></p>
    <div class="mv-revision" hidden>
      <span></span><button type="button" data-hear-edit>Hear edit</button>
      <button type="button" data-compare aria-expanded="false">Compare versions</button>
      <div data-versions hidden>
        <button type="button" data-original>Hear previous</button>
        <button type="button" data-new>Hear revision</button>
      </div>
    </div></div><div class="mix-actions">
    <button class="button primary" data-mix-play>Play mix</button>
    <button class="button secondary" data-mix-download>Download M4A</button>
    <button class="button secondary" data-mix-cancel>Cancel</button>
    </div><div class="mv-prompt" hidden></div><div data-panels></div>`;
  const play = $('[data-mix-play]'), download = $('[data-mix-download]'), cancel = $('[data-mix-cancel]');
  const prompt=mountPrompt($('.mv-prompt'),{toggle:$('[data-view-prompt]'),request,choose});
  const current = () => player.current?.mixId === job.id;
  function sync() {
    play.textContent = current() && player.wantPlay ? 'Pause mix' :
      current() && player.status==='paused' ? 'Resume mix' : 'Play mix';
  }
  function action(button, handler) {
    button.onclick = async () => {
      button.disabled = true;
      report('');
      try { await handler(); }
      catch (error) { if (!closed) report(error.message); }
      finally { button.disabled = false; }
    };
  }
  // A second mix can be partially visible below the first. Bring its entire
  // mixer into view on an explicit play or jump, never on a progress update.
  function revealMixer() {
    const pane = node.closest('.track-scroll');
    const pair = $('.mv-pair');
    if (!pane) return;
    const bounds = pane.getBoundingClientRect();
    if (!pair || node.getBoundingClientRect().top < bounds.top ||
        pair.getBoundingClientRect().bottom > bounds.bottom) {
      node.scrollIntoView({block:'start'});
    }
  }
  function playAt(start, recording=job) {
    revealMixer();
    if (player.current?.mixId===recording.id && !['error','ended'].includes(player.status)) {
      player.seek(start);
      if (!player.wantPlay) return player.toggle();
      return;
    }
    const track = {id:'mix:'+recording.id, mixId:recording.id, kind:'mix', sourceVersion:recording.id,
      title:recording.title, artist:'Resonant · DJ mix', duration:recording.duration_s??recording.available_s,
      status:'ready', color:0};
    return player.setQueue([track],0,{source:'mix'},start);
  }
  action(play, () => {
    if (current() && player.status!=='ended') {
      if (!player.wantPlay) revealMixer();
      return player.toggle();
    }
    return playAt(current() ? 0 : decks?.position() ?? 0);
  });
  action(cancel, async () => {
    if (job.pendingEdit || (editing(job) && edits?.job?.id===job.id)) return edits.cancel();
    await request('/api/mixes/'+job.id+'/cancel',{});
    if (!closed) await refresh();
  });
  action($('[data-hear-edit]'), () => playAt(Math.max(0,job.editStart_s-4)));
  const compare=$('[data-compare]'), versions=$('[data-versions]');
  compare.onclick=()=>{
    versions.hidden=!versions.hidden;
    compare.setAttribute('aria-expanded',String(!versions.hidden));
  };
  let original;
  action($('[data-original]'), async ()=>{
    if (!original) {
      const path='/api/mixes/'+encodeURIComponent(job.parentId);
      const [recording,plan]=await Promise.all([request(path),request(path+'?view=timeline')]);
      const clips=mixTimeline(plan,tracks), index=job.transition-1;
      original={recording,start:auditionStart(clips[index],transitions(clips)[index])};
    }
    if (!closed) return playAt(original.start,original.recording);
  });
  action($('[data-new]'), () => playAt(Math.max(0,job.editStart_s-4)));
  const picker=$('[data-mix-version]');
  picker.onchange=()=>choose(picker.value);
  let choices=[];
  action(download, async () => {
    const p = await request('/api/mixes/'+job.id+'/playback');
    if (!p.downloadUrl) throw Error('The download is not complete.');
    const link = document.createElement('a');
    link.href = p.downloadUrl;
    link.download = 'Resonant mix.m4a';
    link.rel = 'noreferrer';
    link.click();
  });
  player.addEventListener('change', sync);
  function update(next, available=choices) {
    job = next;
    const active=job.pendingEdit ?? (editing(job) ? job : null);
    const multiple=available.length>1 && job.status==='complete';
    $('h3').title=job.title;
    $('h3').setAttribute('aria-label',job.title);
    $('h3').textContent=multiple && job.parentId ? job.title.replace(/ · Edit \d+$/,'') : job.title;
    $('.mv-version').hidden=!multiple;
    if (multiple) {
      if (choices.length!==available.length || available.some((j,i)=>j.id!==choices[i].id)) {
        picker.replaceChildren(...available.map((j,i)=>new Option(versionOption(j,i===0),j.id)));
      }
      picker.value=job.id;
      picker.disabled=!!active;
      $('.mv-version b').textContent=versionName(job);
    }
    choices=available;
    prompt.update(job,choices);
    node.classList.toggle('mv-pending',!!active);
    const status = job.editNotice ?? (active ? 'Transition '+active.transition+' · '+editLabel(active) :
      job.parentId && job.status==='failed' ? 'Edit failed. The previous version is unchanged' :
      job.parentId && job.status==='complete' ? 'Transition '+job.transition+' updated' : labels[job.status]);
    $('[role=status]').textContent = (status ?? job.status) +
      (job.available_s ? ' · '+formatTime(job.available_s)+(job.status==='complete'?'':' available') : '') +
      (job.status==='complete' && job.expiresAt ? ' · Expires '+timeLabel(job.expiresAt) : '') +
      (job.status==='complete' && job.editable===false ? ' · Playback only. Edits require a verified section mix with over 15 minutes left before expiry.' : '') +
      (job.error ? ' · '+job.error : '');
    $('.mv-revision').hidden = !job.parentId || !!job.pendingEdit;
    $('.mv-revision span').textContent = job.status==='complete' ? job.editSummary ?? '' :
      job.parentId && !active ? 'Transition '+job.transition : '';
    $('[data-hear-edit]').hidden = job.status!=='complete' || !Number.isFinite(job.editStart_s);
    compare.hidden=$('[data-hear-edit]').hidden || !choices.some(j=>j.id===job.parentId);
    if (compare.hidden) {
      versions.hidden=true;
      compare.setAttribute('aria-expanded','false');
      original=null;
    }
    play.hidden = !['playable','verifying','complete'].includes(job.status);
    download.hidden = job.status!=='complete';
    cancel.hidden = active ? !active.id : terminal.has(job.status);
    cancel.textContent=active?'Cancel edit':'Cancel';
    play.dataset.mixPlay = download.dataset.mixDownload = job.id;
    cancel.dataset.mixCancel = active?.id ?? job.id;
    sync();
    if (play.hidden) {
      decks?.dispose();
      decks = null;
      $('[data-panels]').replaceChildren();
    } else if (!decks) {
      decks = mountDecks($('[data-panels]'), {job, player, playAt, edit:edits?.start, draft, overview:overview(job),
        load:async () => mixTimeline(await request('/api/mixes/'+job.id+'?view=timeline'),tracks)});
      draft=null;
    } else decks.update(job);
  }
  return {update, node, focusVersion() { picker.focus({preventScroll:true}); }, reveal() {
    $('h3').focus({preventScroll:true});
    node.scrollIntoView({block:'start'});
  }, dispose() {
    closed = true;
    prompt.dispose();
    player.removeEventListener('change',sync);
    decks?.dispose();
    node.remove();
  }};
}

// A direct link changes the hash and remounts the view. Hand a draft only
// to the next mount of that parent in the same signed-in edit session.
const linkedDrafts=new WeakMap();
export function mountGeneratedMixes(root, {player, tracks, request, mixId=null, initial, pending, focusId, edits}) {
  const rows = new Map();
  let closed = false, timer, revision = 0;
  root.innerHTML = `<section class="mix-workspace mv-workspace">
    <div class="mv-heading"><h2>${mixId ? 'Your mix' : 'Your mixes'}</h2>
      <p class="muted">Each version lasts 7 days. Download a copy to keep it.</p>
    </div>
    ${pending ? `<article class="created-mix"><h3>${esc(pending.title)}</h3><p role="status">Submitting your mix…</p></article>` : ''}
    <p data-empty role="status">Preparing your mix…</p><div data-list></div><p data-mix-error role="alert"></p></section>`;
  const list = root.querySelector('[data-list]'), empty = root.querySelector('[data-empty]');
  const error = root.querySelector('[data-mix-error]');
  function report(message) { error.textContent = message; }
  const selections=new Map();
  let draft=linkedDrafts.get(edits);
  linkedDrafts.delete(edits);
  if (draft?.parentId!==mixId) draft=null;
  let history=[];
  function choose(id,retry=null) {
    if (closed) return;
    if (retry && (!edits || editing(edits.job))) {
      report('Wait for the current edit to finish before trying another prompt.');
      return;
    }
    const group=versionGroups(history).find(g=>g.versions.some(j=>j.id===id));
    if (!group) { void refresh(); return; }
    if (mixId) {
      if (retry) linkedDrafts.set(edits,retry);
      location.hash='mix/'+encodeURIComponent(id);
      return;
    }
    draft=retry;
    selections.set(group.key,id);
    void refresh(history);
    if (!retry) rows.get(id)?.focusVersion();
  }
  function show(job) {
    if (closed) return;
    if (mixId && mixId!==job.id) { location.hash='mix/'+encodeURIComponent(job.id); return; }
    focusId=job.id;
    // A restored edit may finish before the initial list request returns.
    // Do not replace the entire list with a single status response.
    if (!history.length) { void refresh(); return; }
    const mixes=[job,...history.filter(row=>row.id!==job.id)];
    const group=versionGroups(mixes).find(g=>g.versions.some(j=>j.id===job.id));
    if (group) selections.set(group.key,job.id);
    void refresh(mixes);
    rows.get(job.id)?.reveal();
  }
  function withProgress(job) {
    const child=edits?.job;
    if (!child || child.parentId!==job.id) return job;
    if (editing(child)) return {...job,pendingEdit:child};
    if (child.status==='complete') return job;
    const reason=child.status==='failed' ? 'Edit failed' : labels[child.status];
    return {...job,editNotice:[reason,child.error,'The previous version is unchanged.'].filter(Boolean).join(' · ')};
  }
  let parent=edits?.job?.parentId;
  const unsubscribe=edits?.subscribe(next=>{
    parent=next?.parentId ?? parent;
    const source=history.find(row=>row.id===parent);
    if (source) rows.get(parent)?.update(withProgress(source));
    if (!next) return;
    if (editing(next)) {
      if (next.id) rows.get(next.id)?.update(next);
      return;
    }
    if (next.id) history=history.map(j=>j.id===next.id ? next : j);
    if (mixId && mixId!==parent && mixId!==next.id) return;
    if (next.status==='complete') show(next);
    else if (next.id && mixId===next.id) void refresh(history.length ? history : undefined);
  });
  if (!mixId && edits?.job && !focusId) focusId=edits.job.status==='complete' ? edits.job.id : parent;
  let expires=Infinity;
  function checkExpiry() {
    if (!document.hidden && Date.now()>=expires) void refresh();
  }
  document.addEventListener('visibilitychange',checkExpiry);
  async function refresh(mixes) {
    clearTimeout(timer);
    const version=++revision;
    try {
      // The owner list also supplies siblings for a link to one exact edit.
      if (!mixes) {
        mixes=(await request('/api/mixes')).mixes;
        if (mixId && !mixes.some(j=>j.id===mixId)) {
          const linked=await request('/api/mixes/'+encodeURIComponent(mixId));
          mixes=[linked,...mixes];
        }
      }
      if (closed || version!==revision) return;
      const running=mixes.find(editing);
      if (running && edits) edits.resume(running);
      if (edits?.job?.id && !editing(edits.job)) {
        mixes=mixes.map(j=>editing(j) && j.id===edits.job.id ? edits.job : j);
      }
      history=mixes;
      const editingParent=editing(edits?.job) ? edits.job.parentId : null;
      const visible=[];
      for (const group of versionGroups(mixes)) {
        const job=visibleVersion(group,{mixId,selected:selections.get(group.key),editingParent});
        if (job) visible.push({job,versions:group.versions});
      }
      const focus=visible.findIndex(row=>row.job.id===focusId || row.versions.some(j=>j.id===focusId));
      if (focus>0) visible.unshift(...visible.splice(focus,1));
      report('');
      empty.hidden=!!pending || visible.length>0;
      empty.textContent=mixId?'This mix is no longer available.':'Create a mix from PlaylistIQ results or a saved playlist.';
      for (const [id,row] of rows) if (!visible.some(item=>item.job.id===id)) {
        row.dispose();
        rows.delete(id);
      }
      // The selected recording owns the decks, editor, playback and download
      // actions. Transfer only an explicit retry to its exact parent.
      visible.forEach(({job,versions},index)=>{
        if (!rows.has(job.id)) {
          const node=document.createElement('article');
          const retry=draft?.parentId===job.id ? draft : null;
          rows.set(job.id,mixRow(node,{player,tracks,request,refresh,report,edits,choose,
            draft:job.editable ? retry : null}));
          if (retry && !job.editable) report('The previous version is no longer editable.');
          if (retry) draft=null;
        }
        const row=rows.get(job.id);
        if (list.children[index]!==row.node) list.insertBefore(row.node,list.children[index]??null);
        row.update(withProgress(job),versions);
      });
      const now=Date.now();
      expires=Math.min(Infinity,...mixes.map(j=>j.expiresAt).filter(t=>t>now));
      const polling=mixes.some(j=>!terminal.has(j.status) && j.id!==edits?.job?.id);
      const delay=Math.min(polling?3000:Infinity,expires-now);
      if (Number.isFinite(delay)) timer=setTimeout(refresh,Math.min(delay+100,2147483647));
    } catch (e) {
      if (!closed && version===revision) {
        if (mixId && e.status===404) {
          rows.forEach(row=>row.dispose());
          rows.clear();
          expires=Infinity;
          report('');
          empty.hidden=false;
          empty.textContent='This version has expired or is unavailable. Open DJ mixes for current versions.';
          return;
        }
        report('Reconnecting to your mix… '+e.message);
        timer=setTimeout(refresh,5000);
      }
    }
  }
  void refresh(initial);
  return () => {
    closed = true;
    unsubscribe?.();
    document.removeEventListener('visibilitychange',checkExpiry);
    clearTimeout(timer);
    rows.forEach(row=>row.dispose());
  };
}
