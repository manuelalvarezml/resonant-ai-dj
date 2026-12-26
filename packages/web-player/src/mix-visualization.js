import {escapeHTML as esc, formatTime} from './model.js';
import {decodeSpectrum} from './recorded-spectrum.js';
import {serverlessTransport} from './serverless.js';
import {deckFrame, transitions, sectionSpans} from './mix-timeline.js';

const colors = ['#a4e4c1','#ffb887'];
const pct = value => (value * 100).toFixed(3) + '%';
const db = value => value <= .0001 ? '−∞' : (20 * Math.log10(value)).toFixed(1).replace('-','−');

const banks = new WeakMap();
async function loadSections(clips) {
  const transport = serverlessTransport();
  const path = transport?.manifest?.sectionsUrl;
  if (!/^\/library\/sections\/[a-f0-9]{64}\.json$/.test(path)) return;
  try {
    if (!banks.has(transport)) banks.set(transport, transport.fetchJSON(path));
    const bank = await banks.get(transport);
    if (bank.model !== 'harmonix-all') return;
    for (const clip of clips) {
      clip.sections = sectionSpans(clip,bank.tracks[clip.track.fileHash ?? clip.track.id]);
    }
  } catch { banks.delete(transport); } // A missing bank must never block playback.
}

function joinLabel(join) {
  if (join.fade) return 'Handoff';
  if (join.automation?.style === 'section_free_v1') return join.automation.duration_bars+' bars · unsynced';
  return join.automation ? join.automation.duration_bars+' bars · synced' : 'EQ blend';
}

function deckHTML(letter, color) {
  return `<section class="mv-deck" style="--deck:${color}" aria-label="Deck ${letter}">
    <header><b>${letter}</b><div><strong></strong><span></span></div><em></em></header>
    <div class="mv-wave" aria-hidden="true"><canvas width="1200" height="120"></canvas><i></i></div>
    <div class="mv-sections" role="group" aria-label="Estimated sections" hidden></div>
    <div class="mv-times"><span></span><b></b><span></span></div>
    <div class="mv-controls">
      <div class="mv-tempo">Tempo<strong></strong>BPM</div>
      ${['Low','Mid','High'].map(label => `<div class="mv-eq">${label}<i></i><span></span></div>`).join('')}
      <div class="mv-vol">Vol<i></i><span></span></div>
    </div>
  </section>`;
}

// A compact envelope of the existing 10 Hz display spectrum for this excerpt.
// Scope each request to a deck so a late response cannot repaint another track.
async function drawWave(canvas, clip, signal) {
  const hash = clip.track.fileHash;
  if (!/^[a-f0-9]{64}$/.test(hash)) return;
  const url = serverlessTransport() ? '/library/spectra/v1/'+hash+'.json' : '/api/web/spectrum/'+hash;
  try {
    const response = await fetch(url, {signal, credentials:'same-origin'});
    if (!response.ok) return;
    const spectrum = decodeSpectrum(await response.json());
    if (signal.aborted || spectrum.sourceHash !== hash) return;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = colors[clip.index%2];
    const count = canvas.width / 4;
    for (let x=0; x<count; x++) {
      const seconds = clip.cue + (x+.5)/count * (clip.end-clip.start) * clip.rate;
      const frame = Math.max(0, Math.min(spectrum.frames-1, Math.round(seconds*spectrum.fps)-1));
      let energy = 0;
      for (let bin=0; bin<96; bin++) energy += (spectrum.bytes[frame*96+bin]/255)**2;
      const h = Math.min(59, 155 * energy / 96);
      ctx.fillRect(4*x, 60-h, 3, 2*h);
    }
  } catch { /* The timing rail and cue markers remain usable without a spectrum. */ }
}

function deckView(root) {
  const $ = selector => root.querySelector(selector);
  const wave = $('.mv-wave'), canvas = $('canvas'), volume = $('.mv-vol');
  const bands = [...root.querySelectorAll('.mv-eq')];
  const rail = $('.mv-sections'), sectionName = $('.mv-times b');
  let active, controller, spans;
  function update({clip, state, level, bands:values, position}) {
    if (clip !== active) {
      active = clip;
      spans = clip.sections ?? [];
      delete rail.dataset.active;
      rail.hidden = !spans.length;
      rail.innerHTML = spans.map(({left,right,label}) => {
        const range = formatTime(left*(clip.end-clip.start))+' – '+formatTime(right*(clip.end-clip.start));
        return `<span data-label="${esc(label)}" title="${esc(label)} · ${range}" style="left:${pct(left)};width:${pct(right-left)}"><b>${esc(label)}</b></span>`;
      }).join('');
      controller?.abort();
      controller = new AbortController();
      canvas.getContext('2d').clearRect(0,0,canvas.width,canvas.height);
      void drawWave(canvas,clip,controller.signal);
      $('header strong').textContent = clip.track.title;
      $('header strong').title = clip.track.title;
      $('header span').textContent = clip.track.artist;
      $('.mv-tempo strong').textContent = Number.isFinite(clip.tempo) ? clip.tempo.toFixed(1) : '—';
      $('.mv-times span:last-child').textContent = formatTime(clip.end-clip.start);
      volume.title = 'Channel trim '+clip.gain.toFixed(1)+' dB';
    }
    const section = spans.findIndex(s => position >= s.left && (position < s.right || position === 1 && s.right === 1));
    sectionName.textContent = section < 0 ? '' : spans[section].label+' · '+(section+1)+'/'+spans.length;
    if (rail.dataset.active !== String(section)) {
      rail.querySelector('.active')?.classList.remove('active');
      rail.children[section]?.classList.add('active');
      rail.dataset.active = String(section);
    }
    rail.style.setProperty('--pos',pct(position));
    $('em').textContent = state;
    wave.style.setProperty('--pos',pct(position));
    $('.mv-times span').textContent = formatTime(position*(clip.end-clip.start));
    bands.forEach((node,i) => {
      node.style.setProperty('--angle',values[i]*270+'deg');
      node.lastElementChild.textContent = Math.round(values[i]*100)+'%';
    });
    volume.style.setProperty('--level',pct(level));
    volume.lastElementChild.textContent = db(level)+' dB';
  }
  return {update, dispose:()=>controller?.abort()};
}

export function mountVisualization(root, clips, {player, id, job}) {
  const joins = transitions(clips), duration = clips.at(-1).end;
  root.innerHTML = `<div class="mv" aria-live="off">
    <div class="mv-bar"><span></span><select aria-label="Jump to transition">
      ${joins.map((j,i)=>`<option value="${i}">${i+1} → ${i+2} · ${formatTime(j.start)} · ${joinLabel(j)}</option>`).join('')}
    </select></div>
    <div class="mv-ruler">
      ${clips.map(c=>`<i style="background:${colors[c.index%2]};top:${c.index%2*50}%;left:${pct(c.start/duration)};width:${pct((c.end-c.start)/duration)}"></i>`).join('')}
      <input type="range" min="0" max="${duration}" step=".01" value="0" aria-label="Mix position">
    </div>
    <div class="mv-phase" hidden></div>
    <div class="mv-pair">${deckHTML('A',colors[0])}${deckHTML('B',colors[1])}</div>
    <p>${clips.some(c=>c.sections?.length)?'Sections are All-In-One estimates. ':''}EQ shows applied gain. Mid and high move together above 180 Hz. Volume shows the fade before channel trim.</p>
  </div>`;
  const decks = [...root.querySelectorAll('.mv-deck')].map(deckView);
  const seek = root.querySelector('input'), select = root.querySelector('select');
  const label = root.querySelector('.mv-bar span');
  const current = () => player.current?.id === id;
  let preview = 0, hidden = false;
  const limit = () => job.status === 'complete' ? duration : Math.min(duration,job.available_s||0);
  function draw() {
    if (hidden) return;
    const time = current() ? (player.audio.readyState ? player.audio.currentTime : player.pendingSeek ?? 0) : preview;
    const frame = deckFrame(clips, joins, time);
    seek.value = frame.time;
    seek.setAttribute('aria-valuetext',formatTime(frame.time)+' of '+formatTime(duration));
    label.textContent = formatTime(frame.time)+' / '+formatTime(duration);
    prompt.textContent = frame.time >= frame.join.start && frame.time < frame.join.end ?
      (joinLabel(frame.join)+' ')+(frame.index+1)+' → '+(frame.index+2) : 'Transitions';
    const phase = root.querySelector('.mv-phase'), a = frame.join.automation;
    phase.hidden = !a;
    if (a) {
      const elapsed = frame.time-frame.join.start;
      const action = elapsed < 0 ? 'Next transition' : elapsed < a.swap_s-a.ramp_s ? 'Incoming bass cut' :
        elapsed < a.swap_s+a.ramp_s ? 'Bass swap' : elapsed < a.hold_s ? 'Outgoing held' : 'Outgoing fade';
      const bars = a.duration_bars;
      phase.textContent = action+' · '+(a.style === 'section_eq_v1' ?
        bars/2+' bars in / '+bars*3/8+' hold / '+bars/8+' fade' : bars+' bars without beat sync');
    }
    select.value = '';
    frame.decks.forEach((deck,i) => decks[i].update(deck));
  }
  const prompt = new Option('Transitions','',true,true);
  prompt.disabled = true;
  select.prepend(prompt);
  function jump(seconds) {
    const target = Math.min(limit(), seconds);
    if (current()) player.seek(target);
    else preview = target;
    draw();
  }
  select.onchange = () => jump(joins[Number(select.value)].start);
  seek.oninput = () => jump(seek.valueAsNumber);
  function update(next) {
    job = next;
    joins.forEach((j,i) => { select.options[i+1].disabled = j.start > limit(); });
    draw();
  }
  update(job);
  player.addEventListener('change',draw);
  player.addEventListener('progress',draw);
  return {
    update, position:()=>preview,
    visible(value) { hidden = !value; draw(); },
    dispose() {
      player.removeEventListener('change',draw);
      player.removeEventListener('progress',draw);
      decks.forEach(d=>d.dispose());
    }
  };
}

// A tab switch only changes presentation. Playback belongs to the shared player.
export function mixTabs(root, {job, player, load, overview, trackId='mix:'+job.id}) {
  const uid = 'decks-'+encodeURIComponent(job.id);
  root.innerHTML = `<div class="mv-tabs" role="tablist" aria-label="${esc(job.title)}">
    ${['Overview','Visualization'].map((label,i)=>`<button type="button" role="tab" id="${uid}-t${i}" aria-controls="${uid}-p${i}">${label}</button>`).join('')}
    </div><div role="tabpanel" id="${uid}-p0" aria-labelledby="${uid}-t0">${overview}</div>
    <div role="tabpanel" id="${uid}-p1" aria-labelledby="${uid}-t1"></div>`;
  const tabs = [...root.querySelectorAll('[role=tab]')], panels = [...root.querySelectorAll('[role=tabpanel]')];
  let view, loading = false, closed = false;
  async function activate(index) {
    tabs.forEach((tab,i)=>{
      tab.tabIndex = i===index ? 0 : -1;
      tab.setAttribute('aria-selected',String(i===index));
      panels[i].hidden = i!==index;
    });
    view?.visible(index===1);
    if (index===1) requestAnimationFrame(() => {
      if (!closed && !panels[1].hidden) panels[1].scrollIntoView({block:'nearest'});
    });
    if (index!==1 || view || loading) return;
    loading = true;
    panels[1].textContent = 'Loading decks…';
    try {
      const clips = await load();
      if (clips && !closed) await loadSections(clips);
      if (closed) return;
      if (!clips) throw Error();
      view = mountVisualization(panels[1],clips,{player,id:trackId,job});
      view.visible(!panels[1].hidden);
      if (!panels[1].hidden) panels[1].scrollIntoView({block:'nearest'});
    } catch {
      if (!closed) panels[1].textContent = 'Timing unavailable for this mix. Playback is still available.';
    } finally { loading = false; }
  }
  tabs.forEach((tab,i)=>{
    tab.onclick = () => activate(i);
    tab.onkeydown = event => {
      if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key==='Home' ? 0 : event.key==='End' ? 1 : 1-i;
      tabs[next].focus();
      activate(next);
    };
  });
  activate(0);
  return {
    update(next) { job=next; view?.update(job); },
    position:()=>panels[1].hidden ? 0 : view?.position() ?? 0,
    dispose() { closed=true; view?.dispose(); }
  };
}
