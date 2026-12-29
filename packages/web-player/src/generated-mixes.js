import {escapeHTML as esc, formatTime} from './model.js';
import {editLabel, editing} from './edit-progress.js';
import {auditionStart} from './mix-editor.js';
import {mixTimeline, transitions} from './mix-timeline.js';
import {mountDecks} from './mix-visualization.js';

const terminal = new Set(['complete','failed','cancelled','expired']);
const labels = {
  dispatching:'Preparing…', preparing:'Preparing…', playable:'Ready to listen · rendering continues',
  verifying:'Ready to listen · checking audio', complete:'Complete', failed:'Could not create this mix',
  cancelled:'Cancelled', expired:'Expired'
};

function overview(job) {
  const warnings = job.warnings ?? [];
  const handoffs = warnings.filter(w => w.includes('short handoff (not beatmatched)')).length;
  return `${handoffs ? `<p>${handoffs} short handoff(s) without beatmatching</p>` : ''}
    ${warnings.some(w=>w.startsWith('Automatically fitted')) ? '<p>Shorter excerpts keep this mix under 60 minutes. Every selected track is included.</p>' : ''}
    ${warnings.length ? `<details><summary>Transition details and listening review</summary><ul>${warnings.map(w=>`<li>${esc(w)}</li>`).join('')}</ul></details>` : '<p>Mix follows the playlist order.</p>'}`;
}

function mixRow(node, {player, tracks, request, refresh, report, edits, previous}) {
  let decks, job, closed = false;
  const $ = selector => node.querySelector(selector);
  node.className = 'created-mix';
  node.innerHTML = `<h3 tabindex="-1"></h3><div><p role="status"></p>
    <div class="mv-revision" hidden>
      <span></span><button type="button" data-hear-edit>Hear edit</button>
      <button type="button" data-compare aria-expanded="false">Compare versions</button>
      <div data-versions hidden>
        <button type="button" data-original>Hear original</button>
        <button type="button" data-new>Hear revision</button>
      </div>
      <button type="button" data-previous>Previous version</button>
    </div></div><div class="mix-actions">
    <button class="button primary" data-mix-play>Play mix</button>
    <button class="button secondary" data-mix-download>Download M4A</button>
    <button class="button secondary" data-mix-cancel>Cancel</button>
    </div><div data-panels></div>`;
  const play = $('[data-mix-play]'), download = $('[data-mix-download]'), cancel = $('[data-mix-cancel]');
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
  action($('[data-previous]'), () => previous(job.parentId));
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
  function update(next) {
    job = next;
    $('h3').textContent = $('h3').title = job.title;
    const active=job.pendingEdit ?? (editing(job) ? job : null);
    node.classList.toggle('mv-pending',!!active);
    const status = job.editNotice ?? (active ? 'Transition '+active.transition+' · '+editLabel(active) :
      job.parentId && job.status==='failed' ? 'Edit failed. The previous version is unchanged' :
      job.parentId && job.status==='complete' ? 'Transition '+job.transition+' updated' : labels[job.status]);
    $('[role=status]').textContent = (status ?? job.status) +
      (job.available_s ? ' · '+formatTime(job.available_s)+(job.status==='complete'?'':' available') : '') +
      (job.status==='complete' && job.editable===false ? ' · Playback only. Edits require a verified section mix with over 15 minutes left before expiry.' : '') +
      (job.error ? ' · '+job.error : '');
    $('.mv-revision').hidden = !job.parentId || !!job.pendingEdit;
    $('.mv-revision span').textContent = job.status==='complete' ? job.editSummary ?? '' :
      job.parentId && !active ? 'Transition '+job.transition : '';
    $('[data-hear-edit]').hidden = job.status!=='complete' || !Number.isFinite(job.editStart_s);
    compare.hidden=$('[data-hear-edit]').hidden;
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
      decks = mountDecks($('[data-panels]'), {job, player, playAt, edit:edits?.start, overview:overview(job),
        load:async () => mixTimeline(await request('/api/mixes/'+job.id+'?view=timeline'),tracks)});
    } else decks.update(job);
  }
  return {update, node, reveal() {
    $('h3').focus({preventScroll:true});
    node.scrollIntoView({block:'start'});
  }, dispose() {
    closed = true;
    player.removeEventListener('change',sync);
    decks?.dispose();
    node.remove();
  }};
}

export function mountGeneratedMixes(root, {player, tracks, request, mixId=null, initial, pending, focusId, edits}) {
  const rows = new Map();
  let closed = false, timer, revision = 0;
  root.innerHTML = `<section class="mix-workspace mv-workspace">
    <div class="mv-heading"><h2>${mixId ? 'Your mix' : 'Your mixes'}</h2>
      <p class="muted">Download within seven days to keep your mixes.</p>
    </div>
    ${pending ? `<article class="created-mix"><h3>${esc(pending.title)}</h3><p role="status">Submitting your mix…</p></article>` : ''}
    <p data-empty role="status">Preparing your mix…</p><div data-list></div><p data-mix-error role="alert"></p></section>`;
  const list = root.querySelector('[data-list]'), empty = root.querySelector('[data-empty]');
  const error = root.querySelector('[data-mix-error]');
  function report(message) { error.textContent = message; }
  let history = [];
  async function show(job) {
    if (closed) return;
    if (mixId) { location.hash='mix/'+encodeURIComponent(job.id); return; }
    focusId=job.id;
    await refresh([job,...history.filter(row=>row.id!==job.id)]);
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
    if (mixId && mixId!==parent && mixId!==next.id) return;
    if (next.status==='complete' && mixId!==next.id) void show(next);
    else if (next.id && mixId===next.id) {
      void refresh([next]);
    }
  });
  if (!mixId && edits?.job && !focusId) focusId=edits.job.status==='complete' ? edits.job.id : parent;
  async function previous(id) {
    if (rows.has(id)) return rows.get(id).reveal();
    return show(await request('/api/mixes/'+encodeURIComponent(id)));
  }
  async function refresh(mixes) {
    clearTimeout(timer);
    const version = ++revision;
    try {
      mixes ??= mixId ? [await request('/api/mixes/'+encodeURIComponent(mixId))] :
        (await request('/api/mixes')).mixes;
      if (closed || version!==revision) return;
      const running=mixes.find(editing);
      if (running && edits) {
        edits.resume(running);
        if (editing(edits.job) && edits.job.id===running.id && mixes.some(j=>j.id===running.parentId)) {
          mixes=mixes.filter(j=>j.id!==running.id);
          focusId=running.parentId;
        }
      }
      if (edits?.job?.id && !editing(edits.job)) {
        mixes=mixes.map(j=>editing(j) && j.id===edits.job.id ? edits.job : j);
      }
      // A repeated selection can return a cached mix from earlier in the list.
      const focus = mixes.findIndex(j=>j.id===focusId);
      if (focus>0) mixes = [mixes[focus],...mixes.slice(0,focus),...mixes.slice(focus+1)];
      history = mixes;
      report('');
      empty.hidden = !!pending || mixes.length>0;
      empty.textContent = 'Create a mix from PlaylistIQ results or a saved playlist.';
      for (const [id,row] of rows) if (!mixes.some(j=>j.id===id)) {
        row.dispose();
        rows.delete(id);
      }
      // Preserve focused controls, loaded spectra and open menus across status polls.
      mixes.forEach((job,index) => {
        if (!rows.has(job.id)) {
          const node = document.createElement('article');
          rows.set(job.id,mixRow(node,{player,tracks,request,refresh,report,edits,previous}));
        }
        const row=rows.get(job.id);
        if (list.children[index]!==row.node) list.insertBefore(row.node,list.children[index]??null);
        row.update(withProgress(job));
      });
      if (mixes.some(j=>!terminal.has(j.status) && j.id!==edits?.job?.id)) timer = setTimeout(refresh,3000);
    } catch (e) {
      if (!closed && version===revision) {
        report('Reconnecting to your mix… '+e.message);
        timer = setTimeout(refresh,5000);
      }
    }
  }
  void refresh(initial);
  return () => {
    closed = true;
    unsubscribe?.();
    clearTimeout(timer);
    rows.forEach(row=>row.dispose());
  };
}
