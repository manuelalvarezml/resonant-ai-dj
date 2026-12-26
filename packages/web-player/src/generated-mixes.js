import {escapeHTML as esc, formatTime} from './model.js';
import {mixTimeline} from './mix-timeline.js';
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

function mixRow(node, {player, tracks, request, refresh, report}) {
  let decks, job, closed = false;
  const $ = selector => node.querySelector(selector);
  node.className = 'created-mix';
  node.innerHTML = `<h3></h3><p role="status"></p><div class="mix-actions">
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
  function playAt(start) {
    revealMixer();
    if (current() && !['error','ended'].includes(player.status)) {
      player.seek(start);
      if (!player.wantPlay) return player.toggle();
      return;
    }
    const track = {id:'mix:'+job.id, mixId:job.id, kind:'mix', sourceVersion:job.id,
      title:job.title, artist:'Resonant · DJ mix', duration:job.duration_s??job.available_s,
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
    await request('/api/mixes/'+job.id+'/cancel',{});
    if (!closed) await refresh();
  });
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
    $('[role=status]').textContent = (labels[job.status] ?? job.status) +
      (job.available_s ? ' · '+formatTime(job.available_s)+(job.status==='complete'?'':' available') : '') +
      (job.error ? ' · '+job.error : '');
    play.hidden = !['playable','verifying','complete'].includes(job.status);
    download.hidden = job.status!=='complete';
    cancel.hidden = terminal.has(job.status);
    play.dataset.mixPlay = download.dataset.mixDownload = cancel.dataset.mixCancel = job.id;
    sync();
    if (play.hidden) {
      decks?.dispose();
      decks = null;
      $('[data-panels]').replaceChildren();
    } else if (!decks) {
      decks = mountDecks($('[data-panels]'), {job, player, playAt, overview:overview(job),
        load:async () => mixTimeline(await request('/api/mixes/'+job.id+'?view=timeline'),tracks)});
    } else decks.update(job);
  }
  return {update, dispose() {
    closed = true;
    player.removeEventListener('change',sync);
    decks?.dispose();
    node.remove();
  }};
}

export function mountGeneratedMixes(root, {player, tracks, request, mixId=null, initial, pending, focusId}) {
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
  async function refresh(mixes) {
    clearTimeout(timer);
    const version = ++revision;
    try {
      mixes ??= mixId ? [await request('/api/mixes/'+encodeURIComponent(mixId))] :
        (await request('/api/mixes')).mixes;
      if (closed || version!==revision) return;
      // A repeated selection can return a cached mix from earlier in the list.
      const focus = mixes.findIndex(j=>j.id===focusId);
      if (focus>0) mixes = [mixes[focus],...mixes.slice(0,focus),...mixes.slice(focus+1)];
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
          list.insertBefore(node,list.children[index]??null);
          rows.set(job.id,mixRow(node,{player,tracks,request,refresh,report}));
        }
        rows.get(job.id).update(job);
      });
      if (mixes.some(j=>!terminal.has(j.status))) timer = setTimeout(refresh,3000);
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
    clearTimeout(timer);
    rows.forEach(row=>row.dispose());
  };
}
