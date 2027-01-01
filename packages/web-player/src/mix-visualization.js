import {visibleOverlap} from './edit-progress.js';
import {trackFacts} from './library-query.js';
import {formatTime} from './model.js';
import {automationBars, mountEditor} from './mix-editor.js';
import {deckMeter} from './track-levels.js';
import {loadPeaks, peakStrip} from './mix-waveform.js';
import {serverlessTransport} from './serverless.js';
import {deckFrame, sourceTime, transitions, sectionSpans, sectionStrip, activeSection, canSeekSection, beatMarkers, laneWindow} from './mix-timeline.js';

const minSpan = 1.5, maxSpan = 192;
const colors = ['#328aff','#ff326a'];
const pct = value => (value * 100).toFixed(3) + '%';
const db = value => value <= .0001 ? '−∞' : (20 * Math.log10(value)).toFixed(1).replace('-','−');

const banks = new WeakMap();
async function loadSections(clips) {
  const transport = serverlessTransport();
  for(const clip of clips){
    const sections=clip.track.features?.sections;
    if(Array.isArray(sections)){
      clip.sourceSections=sections;
      clip.sections=sectionSpans(clip,sections);
    }
  }
  const path = transport?.manifest?.sectionsUrl;
  const prefix=transport?.basePath+'sections/';
  if (typeof path!=='string'||!path.startsWith(prefix)||!/^[a-f0-9]{64}\.json$/.test(path.slice(prefix.length))) return;
  try {
    if (!banks.has(transport)) banks.set(transport, transport.libraryJSON(path));
    const bank = await banks.get(transport);
    if (bank.model !== 'harmonix-all') return;
    for (const clip of clips) {
      clip.sourceSections = bank.tracks[clip.track.fileHash ?? clip.track.id];
      clip.sections = sectionSpans(clip,clip.sourceSections);
    }
  } catch { banks.delete(transport); } // A missing bank must never block playback.
}

function joinLabel(join) {
  if (join.fade) return 'Handoff';
  const a=join.automation;
  if(!a)return 'EQ blend';
  const sync=a.style==='section_free_v1'?'unsynced':'synced';
  return (a.recipe_name?a.recipe_name+' · ':'')+a.duration_bars+' bars · '+sync;
}

function shiftLabel(rate) {
  const shift = (100*(rate-1)).toFixed(2);
  return Number(shift)===0 ? '0.00%' : (shift>0 ? '+' : '')+shift.replace('-','−')+'%';
}

export function deckFacts({track,sourceBpm,rate}) {
  const key = trackFacts(track).keyLabel.replace(/ (major|minor)$/i, (_,mode)=>mode.toLowerCase()==='minor'?'m':'');
  const original = Number.isFinite(sourceBpm) && sourceBpm>0 ? sourceBpm.toFixed(1) : '—';
  return {key:key||'—',original,adjustment:shiftLabel(rate)};
}

function deckHTML(letter, color) {
  return `<section class="mv-deck" style="--deck:${color}" aria-label="Deck ${letter}">
    <header><b>${letter}</b><div><strong></strong><span></span></div><em></em>
      <dl class="mv-facts">
        <div><dt>Key</dt><dd class="mv-key"></dd></div>
        <div><dt>Original BPM</dt><dd class="mv-original"></dd></div>
        <div><dt>Shift</dt><dd class="mv-shift"></dd></div>
      </dl>
    </header>
    <div class="mv-sections" role="group" aria-label="Estimated sections" hidden></div>
    <div class="mv-numbers" aria-hidden="true"></div>
    <div class="mv-times"><span></span>
      <label hidden><b></b><select aria-label="Jump to section on deck ${letter}"></select></label>
      <span></span></div>
    <div class="mv-meter" aria-label="Source loudness"><span></span><i></i><span></span></div>
    <div class="mv-controls">
      <div class="mv-tempo">Tempo<strong></strong>BPM</div>
      ${['Low','Mid','High'].map(label => `<div class="mv-eq">${label}<i></i><span></span></div>`).join('')}
      <div class="mv-vol">Vol<i></i><span></span></div>
    </div>
  </section>`;
}

function waveLane(node, index) {
  const canvas = node.querySelector('canvas'), ctx = canvas.getContext('2d');
  const drawStrip = peakStrip(index);
  const hint = node.querySelector('span');
  let clip, beats, data, controller, time, span, cssWidth;
  function paint() {
    const w = canvas.width, h = canvas.height;
    const source=clip.source ?? clip;
    const cursor=sourceTime(clip,time);
    const {from,to,x}=laneWindow(source,cursor,span);
    ctx.clearRect(0,0,w,h);
    const message = from>=to ? (time<clip.start ? 'Cued in '+formatTime(Math.ceil(clip.start-time)) : 'Ended') :
      data === undefined ? 'Loading waveform…' : data ? '' : 'Waveform unavailable';
    if (hint.textContent !== message) hint.textContent = message;
    if (from>=to) return;
    ctx.fillStyle = colors[index]+'18';
    ctx.fillRect(x(from)*w,0,(to-from)*w/span,h);
    if (data) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(x(from)*w,0,(to-from)*w/span,h);
      ctx.clip();
      drawStrip(ctx,source,data,cursor,span);
      ctx.restore();
    }
    for (const region of clip.regions ?? []) {
      if (region.end<=from || region.start>=to) continue;
      const a=x(region.start)*w,b=x(region.end)*w;
      ctx.fillStyle='#ffcf5129';
      ctx.fillRect(a,0,b-a,h);
      ctx.fillStyle='#ffda6a';
      ctx.fillRect(a,0,b-a,3);
      ctx.fillRect(a,0,3,h);
      ctx.fillRect(b-3,0,3,h);
    }
    // Thin the grid as the time window grows. Keep every measured
    // downbeat in both lanes so their relative phase stays visible.
    const beatWidth = cssWidth*60/(span*clip.tempo);
    const compact = beatWidth<9;
    for (const beat of beats) {
      if (beat.time < from || (compact && !beat.bar)) continue;
      if (beat.time >= to) break;
      const pos = Math.round(x(beat.time)*w);
      if (compact) {
        ctx.fillStyle = '#ffffff70';
        ctx.fillRect(pos,0,1,beatWidth<3 ? 8 : h);
        ctx.fillStyle = '#fff';
        ctx.fillRect(pos,0,beatWidth<3 ? 1 : 2,6);
      } else {
        ctx.fillStyle = beat.bar ? '#ffffffa8' : '#ffffff66';
        ctx.fillRect(pos,0,beat.bar ? 3 : 1,h);
        ctx.fillStyle = '#fff';
        ctx.fillRect(pos-1,0,beat.bar ? 6 : 3,beat.bar ? 12 : 6);
      }
    }
  }
  function update(next, seconds, windowSeconds) {
    time=seconds;
    span=windowSeconds;
    if (next!==clip) {
      clip=next;
      beats=beatMarkers(clip);
      data=undefined;
      controller?.abort();
      controller=new AbortController();
      const {signal}=controller;
      loadPeaks(clip.track.fileHash,serverlessTransport(),signal).then(result=>{
        if (signal.aborted) return;
        data=result??null;
        if (data) beats=beatMarkers(clip,data.gridOffset);
        paint();
      });
    }
    paint();
  }
  function resize() {
    const density = Math.min(2,window.devicePixelRatio||1);
    cssWidth = canvas.clientWidth;
    canvas.width=Math.min(3840,Math.max(1,Math.round(cssWidth*density)));
    canvas.height=Math.max(1,Math.round(canvas.clientHeight*density));
  }
  return {update,resize,dispose:()=>controller?.abort()};
}

function numberLabel(index, center) {
  return `<span style="left:${pct(center)}">${index+1}</span>`;
}

// Keep the exact timeline positions. Stagger only labels that would touch.
function arrangeNumbers(row) {
  const width=row.clientWidth;
  if (!width) return;
  const size=parseFloat(getComputedStyle(row).fontSize);
  const ends=[];
  for (const label of row.children) {
    const x=parseFloat(label.style.left)*width/100;
    const half=label.textContent.length*size*.31+1;
    let line=0;
    while (ends[line]>x-half) line++;
    ends[line]=x+half;
    label.style.top=line+'em';
  }
  const pair=row.closest('.mv-pair');
  if (pair) {
    row.dataset.lines=ends.length;
    const rows=pair.querySelectorAll('.mv-numbers');
    pair.style.setProperty('--lines',Math.max(...Array.from(rows,r=>Number(r.dataset.lines)||0)));
  } else {
    row.style.height=ends.length+'em';
    row.parentElement.style.setProperty('--lines',ends.length);
  }
}

function deckView(root, playAt, limit) {
  const $ = selector => root.querySelector(selector);
  const volume = $('.mv-vol');
  const bands = [...root.querySelectorAll('.mv-eq')];
  const rail = $('.mv-sections'), sectionName = $('.mv-times b');
  // The timing strip can contain subpixel slices. The same cues are also
  // available by name, without enlarging them or distorting the timeline.
  const picker = $('.mv-times select');
  let active, strip, spans, buttons, lastLimit;
  function jump(index) {
    const span = spans[index];
    if (span && canSeekSection(span, limit())) void playAt(span.seekTime);
  }
  picker.onchange = () => {
    const index = picker.selectedIndex - 1;
    picker.selectedIndex = 0;
    jump(index);
  };
  function update({clip, state, level, bands:values, position, visit, tempo, rate, sourceBpm}) {
    const source=clip.source ?? clip;
    const duration=source.end-source.start;
    if (clip !== active) {
      active = clip;
      strip = sectionStrip(clip);
      spans = strip.blocks;
      buttons = [];
      delete rail.dataset.active;
      lastLimit = null;
      rail.hidden = picker.parentElement.hidden = !spans.length;
      picker.innerHTML = '<option disabled hidden selected>Choose section</option>';
      rail.replaceChildren(...spans.map(({left,right,label,number,seekTime,offset,width}, i) => {
        const name = number ? number+' · '+label : label;
        const cue = seekTime == null ? name+' · unused' :
          name+(width<1?' · partial':'')+' · '+formatTime(seekTime);
        const block = document.createElement('div');
        block.className = 'mv-section';
        block.style.left = pct(left);
        block.style.width = pct(right-left);
        block.title = width<1 ? label+' · unused' : cue;
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.label = label;
        button.style.left = pct(offset);
        button.style.width = pct(width || 1);
        if (!width) button.className='mv-skipped';
        else if (width<1) button.dataset.partial='';
        button.title = cue;
        button.setAttribute('aria-label',cue);
        button.onclick = () => jump(i);
        buttons.push(button);
        const text=document.createElement('b');
        text.textContent=label;
        text.setAttribute('aria-hidden','true');
        block.append(button,text);
        picker.add(new Option(cue));
        return block;
      }));
      for (const region of strip.regions) {
        const marker=document.createElement('i');
        marker.className='mv-loop-region';
        marker.setAttribute('aria-hidden','true');
        marker.style.left=pct(region.left);
        marker.style.width=pct(region.right-region.left);
        rail.append(marker);
      }
      const numbers=$('.mv-numbers');
      numbers.hidden=!spans.length;
      numbers.innerHTML=spans.filter(s=>s.number).map(({left,right,number})=>
        numberLabel(number-1,(left+right)/2)).join('');
      arrangeNumbers(numbers);
      $('header strong').textContent = (clip.index+1)+' · '+clip.track.title;
      $('header strong').title = clip.track.title;
      $('header span').textContent = clip.track.artist;
      const facts = deckFacts(clip);
      $('.mv-key').textContent = facts.key;
      $('.mv-original').textContent = facts.original;
      $('.mv-shift').textContent = facts.adjustment;
      $('.mv-tempo strong').textContent = Number.isFinite(clip.tempo) ? clip.tempo.toFixed(1) : '—';
      $('.mv-times span:last-child').textContent = formatTime(spans.length ? strip.duration : duration);
      volume.title = 'Channel trim '+clip.gain.toFixed(1)+' dB';
    }
    if (clip.ramp) {
      $('.mv-original').textContent = sourceBpm.toFixed(1);
      $('.mv-shift').textContent = shiftLabel(rate);
      $('.mv-tempo strong').textContent = tempo.toFixed(1);
    }
    const available = limit();
    if (lastLimit !== available) {
      spans.forEach((span,i) => {
        const disabled = !canSeekSection(span, available);
        buttons[i].disabled = picker.options[i+1].disabled = disabled;
      });
      picker.disabled = !spans.some(span => canSeekSection(span, available));
      lastLimit = available;
    }
    const cursor = spans.length ? strip.position(source.start+position*duration) : position;
    const index = activeSection(spans, cursor, strip.duration);
    const section = spans[index]?.seekTime!=null ? index : -1;
    if (rail.dataset.active !== String(section)) {
      sectionName.textContent = section < 0 ? 'Sections' : spans[section].label;
      if (section >= 0) {
        const count = document.createElement('small');
        count.textContent = ' · '+spans[section].number+'/'+clip.sections.length;
        sectionName.append(count);
      }
      rail.querySelector('.active')?.classList.remove('active');
      buttons[section]?.classList.add('active');
      $('.mv-numbers .active')?.classList.remove('active');
      if (section>=0) $('.mv-numbers').children[spans[section].number-1]?.classList.add('active');
      rail.dataset.active = String(section);
    }
    rail.style.setProperty('--pos',pct(cursor));
    $('em').textContent=visit ? '↻ '+(visit.repeat+1)+'/'+(visit.repeats+1) : state;
    $('em').classList.toggle('mv-loop-pass',!!visit);
    $('.mv-times span').textContent = formatTime(spans.length ? cursor*strip.duration : position*duration);
    bands.forEach((node,i) => {
      node.style.setProperty('--angle',values[i]*270+'deg');
      node.lastElementChild.textContent = Math.round(values[i]*100)+'%';
    });
    volume.style.setProperty('--level',pct(level));
    volume.lastElementChild.textContent = db(level)+' dB';
  }
  return {update};
}

// Keep the focused menu independent of transport repaints and status polls.
function transitionMenu(root, joins, playAt) {
  const trigger = root.querySelector('.sort-trigger'), menu = root.querySelector('.sort-options');
  const buttons = joins.map((join,i)=>{
    const button = document.createElement('button');
    button.type='button';
    button.textContent = formatTime(join.start)+' · T'+(i+1)+' · '+(i+1)+' → '+(i+2)+' · '+joinLabel(join);
    button.onclick = () => {
      close();
      trigger.focus({preventScroll:true});
      void playAt(join.start);
    };
    menu.append(button);
    return button;
  });
  function close() {
    menu.hidden=true;
    trigger.setAttribute('aria-expanded','false');
  }
  function open() {
    menu.hidden=false;
    trigger.setAttribute('aria-expanded','true');
    menu.scrollIntoView({block:'nearest'});
  }
  trigger.onclick = () => menu.hidden ? open() : close();
  root.onkeydown = event => {
    if (event.key==='Escape') {
      close();
      trigger.focus({preventScroll:true});
      return;
    }
    if (!['ArrowDown','ArrowUp','Home','End'].includes(event.key)) return;
    event.preventDefault();
    open();
    const options=buttons.filter(b=>!b.disabled);
    const i=options.indexOf(document.activeElement);
    const next = event.key==='Home' ? 0 : event.key==='End' ? options.length-1 :
      event.key==='ArrowDown' ? (i+1)%options.length : i<=0 ? options.length-1 : i-1;
    options[next]?.focus();
  };
  const outside = event => { if (!menu.hidden && !root.contains(event.target)) close(); };
  const controller = new AbortController();
  for (const type of ['pointerdown','focusin','click']) {
    document.addEventListener(type,outside,{signal:controller.signal});
  }
  return {
    update(limit) { buttons.forEach((b,i)=>{b.disabled=joins[i].start>limit;}); },
    dispose() { controller.abort(); }
  };
}

// A fixed, full-overlap view keeps both edited sources visible even when
// playback is stopped or elsewhere. Its sweep is activity, never a meter.
function previewOverlap(node, clips, index, join) {
  const lanes=clips.slice(index,index+2).sort((a,b)=>a.index%2-b.index%2).map(clip=>{
    const lane=document.createElement('div');
    lane.className='mv-wave';
    lane.style.setProperty('--deck',colors[clip.index%2]);
    lane.innerHTML='<canvas></canvas><b></b><span></span>';
    lane.querySelector('b').textContent=clip.index%2?'B':'A';
    node.append(lane);
    return {clip,wave:waveLane(lane,clip.index%2)};
  });
  const resize=new ResizeObserver(()=>{
    if (!node.clientWidth) return;
    for (const {clip,wave} of lanes) {
      wave.resize();
      wave.update(clip,(join.start+join.end)/2,join.end-join.start);
    }
  });
  resize.observe(node);
  return ()=>{
    resize.disconnect();
    lanes.forEach(({wave})=>wave.dispose());
    node.replaceChildren();
  };
}

function markOverlap(node, join, start, span) {
  const rect=visibleOverlap(join,start,span);
  node.hidden=!rect;
  if (rect) {
    node.style.left=pct(rect.left);
    node.style.width=pct(rect.width);
  }
}

export function mountVisualization(root, clips, {player, id, job, playAt, edit, draft}) {
  const joins = transitions(clips), duration = clips.at(-1).end;
  root.innerHTML = `<div class="mv" aria-live="off">
    <div class="mv-bar"><span></span><div class="mv-tools">
      <div class="mv-zoom" role="group" aria-label="Waveform zoom">
        <button type="button" aria-label="Zoom out" title="Zoom out">−</button>
        <output aria-label="Visible time"></output>
        <button type="button" aria-label="Zoom in" title="Zoom in">+</button>
      </div><div class="mv-menu custom-sort">
      <button type="button" class="sort-trigger" aria-expanded="false">Transitions</button>
      <div class="sort-options" role="group" aria-label="Play from transition" hidden></div>
    </div></div></div>
    <div class="mv-ruler">
      ${clips.map(c=>`<i style="background:${colors[c.index%2]};top:${c.index%2*50}%;left:${pct(c.start/duration)};width:${pct((c.end-c.start)/duration)}"></i>`).join('')}
      <div class="mv-numbers" aria-hidden="true">${joins.map((j,i)=>numberLabel(i,(j.start+j.end)/(2*duration))).join('')}</div>
      <div class="mv-edit-range" aria-hidden="true" hidden></div>
      <input type="range" min="0" max="${duration}" step=".01" value="0" aria-label="Mix position">
    </div>
    <div class="mv-phase" hidden></div>
    <div class="mv-stack" aria-label="Beat alignment" role="img">
      ${colors.map((color,i)=>`<div class="mv-wave" style="--deck:${color}"><canvas width="1800" height="120"></canvas><b>${i?'B':'A'}</b><span></span></div>`).join('')}
      <div class="mv-edit-range" aria-hidden="true" hidden></div>
      <i class="mv-playhead"></i>
    </div>
    <div class="mv-pair">${deckHTML('A',colors[0])}${deckHTML('B',colors[1])}</div>
    <div data-editor></div>
    <p>${clips.some(c=>c.sections?.length)?'Gray areas show unused audio. Select a colored section to hear it in the mix. Sections are All-In-One estimates. ':''}Waveforms and keys describe the source before effects. Wider views show only downbeat ticks. ${joins.some(j=>j.automation?.band_s)?'EQ switches the low, mid and high bands separately.':'Mid and high move together above 180 Hz.'} Volume shows the fade before channel trim.</p>
  </div>`;
  const seek = root.querySelector('input');
  const menu = transitionMenu(root.querySelector('.mv-menu'),joins,playAt);
  const stack = root.querySelector('.mv-stack');
  const lanes = [...stack.querySelectorAll('.mv-wave')].map(waveLane);
  const meters = [...root.querySelectorAll('.mv-meter')].map(deckMeter);
  let span = 6, raf, lastPaint = -Infinity, userZoom = false;
  const [out,windowLabel,into]=root.querySelector('.mv-zoom').children;
  function zoom(seconds) {
    span=Math.max(minSpan,Math.min(maxSpan,seconds));
    windowLabel.value=span+' s';
    out.disabled=span===maxSpan;
    into.disabled=span===minSpan;
    draw();
  }
  out.onclick=()=>{userZoom=true;zoom(span*2);};
  into.onclick=()=>{userZoom=true;zoom(span/2);};
  const resize = new ResizeObserver(([entry])=>{
    lanes.forEach(lane=>lane.resize());
    root.querySelectorAll('.mv-numbers').forEach(arrangeNumbers);
    zoom(userZoom ? span : entry.contentRect.width<540 ? 3 : 6);
  });
  resize.observe(stack);
  const label = root.querySelector('.mv-bar span');
  const current = () => player.current?.id === id && player.current?.preview === job.preview;
  let preview = job.previewStart ?? 0, hidden = false;
  const limit = () => job.status === 'complete' ? duration : Math.min(duration,job.available_s||0);
  const decks = [...root.querySelectorAll('.mv-deck')].map(node => deckView(node,playAt,limit));
  function animate(now) {
    raf=null;
    if (hidden || document.hidden || !current() || player.audio.paused) return;
    const time = player.audio.currentTime;
    if (now-lastPaint>=1000/30-1) {
      if (time>=nextJoin || time<lastTime) draw();
      else paint(time);
      lastPaint=now;
    }
    if (!raf) raf=requestAnimationFrame(animate);
  }
  const rulerMark=root.querySelector('.mv-ruler .mv-edit-range');
  const waveMark=stack.querySelector('.mv-edit-range');
  const numbers=root.querySelector('.mv-ruler .mv-numbers').children;
  let lastTime, nextJoin, pair, target, releasePreview, progress;
  function paint(time) {
    pair.forEach((deck,i)=>{
      lanes[i].update(deck.clip,time,span);
      meters[i](deck.clip,time);
    });
    if (target) markOverlap(waveMark,target,time-span/2,span);
    lastTime=time;
  }
  function draw() {
    if (hidden || document.hidden) return;
    const time = current() ? (player.audio.readyState ? player.audio.currentTime : player.pendingSeek ?? 0) : preview;
    const frame = deckFrame(clips, joins, time);
    seek.value = frame.time;
    seek.setAttribute('aria-valuetext',formatTime(frame.time)+' of '+formatTime(duration));
    label.textContent = formatTime(frame.time)+' / '+formatTime(duration);
    pair=frame.decks;
    nextJoin=frame.index<joins.length-1 ? frame.join.end : Infinity;
    paint(frame.time);
    if (current() && !player.audio.paused && !raf) raf=requestAnimationFrame(animate);
    const phase = root.querySelector('.mv-phase'), a = frame.join.automation;
    phase.hidden = !a;
    if (a) {
      const elapsed = frame.time-frame.join.start;
      const action = a.entry_s!=null ?
        (elapsed<a.hold_s ? (frame.index%2?'Deck B':'Deck A') : elapsed>=a.entry_s+a.attack_s ? (frame.index%2?'Deck A':'Deck B') :
          elapsed<a.entry_s ? 'Fading out' : elapsed>=a.exit_s ? 'Fading in' : 'Switching decks') :
        frame.time>=frame.join.end ? 'Transition complete' : elapsed < 0 ? 'Next transition' : elapsed < a.swap_s-a.ramp_s ? 'Incoming bass cut' :
        elapsed < a.swap_s+a.ramp_s ? 'Bass swap' : elapsed < a.hold_s ? 'Outgoing held' : 'Outgoing fade';
      const {bars,swap,hold,fade} = automationBars(a);
      phase.textContent = (a.recipe_name&&a.entry_s==null?a.recipe_name+' · ':'')+action+' · '+(a.entry_s!=null ? joinLabel(frame.join) : a.style === 'section_eq_v1' ?
        swap+' bars in / '+hold+' hold / '+fade+' fade' : bars+' bars without beat sync');
    }
    frame.decks.forEach((deck,i) => decks[i].update(deck));
  }
  function jump(seconds) {
    const target = Math.min(limit(), seconds);
    if (current()) player.seek(target);
    else preview = target;
    draw();
  }
  seek.oninput = () => jump(seek.valueAsNumber);
  function update(next) {
    job = next;
    const editor = root.querySelector('[data-editor]');
    const pending=job.pendingEdit;
    const index=(pending?.transition ?? 0)-1;
    const join=joins[index];
    if (target!==join) {
      releasePreview?.();
      releasePreview=null;
      target=join;
      markOverlap(rulerMark,target,0,duration);
      waveMark.hidden=true;
      Array.from(numbers).forEach((label,i)=>label.classList.toggle('editing',i===index));
    }
    if (edit && job.status==='complete' && (job.editable || join) && joins.every(j=>j.automation)) {
      if (!editor.firstChild) {
        progress=mountEditor(editor,{job,clips,joins,playAt,edit,draft,
          position:()=>current()?player.audio.currentTime:preview});
        draft=null;
      }
      progress(join ? pending : null,job.editNotice);
      if (join && !releasePreview) releasePreview=previewOverlap(editor.querySelector('.mv-preview'),clips,index,join);
    } else if (editor.firstChild) editor.replaceChildren();
    menu.update(limit());
    draw();
  }
  update(job);
  document.addEventListener('visibilitychange',draw);
  player.addEventListener('change',draw);
  player.addEventListener('progress',draw);
  return {
    update, position:()=>preview,
    visible(value) { hidden = !value; draw(); },
    dispose() {
      player.removeEventListener('change',draw);
      player.removeEventListener('progress',draw);
      document.removeEventListener('visibilitychange',draw);
      cancelAnimationFrame(raf);
      releasePreview?.();
      menu.dispose();
      resize.disconnect();
      lanes.forEach(lane=>lane.dispose());
    }
  };
}

// Load history rows as they approach the viewport. Hidden rows have no
// animation loops, and navigation leaves the shared player running.
export function mountDecks(root, {job, player, load, overview, playAt, edit, draft, trackId='mix:'+job.id}) {
  root.innerHTML = `<div data-visual></div><div class="mv-details">${overview}</div>`;
  const panel = root.querySelector('[data-visual]');
  panel.textContent='Loading decks…';
  let view, loading=false, closed=false, visible=false;
  async function activate() {
    if (loading || view || closed) return;
    loading=true;
    panel.textContent='Loading decks…';
    try {
      const clips=await load();
      if (!clips) throw Error();
      if (!closed) await loadSections(clips);
      if (closed) return;
      view=mountVisualization(panel,clips,{player,id:trackId,job,playAt,edit,draft});
      draft=null;
      view.visible(visible);
    } catch {
      if (!closed) {
        panel.textContent='Timing unavailable. Playback is still available. ';
        const retry=document.createElement('button');
        retry.className='button secondary';
        retry.textContent='Retry';
        retry.onclick=activate;
        panel.append(retry);
      }
    } finally { loading=false; }
  }
  const observer=new IntersectionObserver(([entry])=>{
    visible=entry.isIntersecting;
    view?.visible(visible);
    if (visible) void activate();
  });
  observer.observe(root);
  if (draft) void activate();
  return {
    update(next) { job=next; view?.update(job); },
    position:()=>view?.position() ?? job.previewStart ?? 0,
    dispose() { closed=true; observer.disconnect(); view?.dispose(); }
  };
}
