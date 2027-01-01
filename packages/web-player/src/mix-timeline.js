// The published worker used raw rhythm BPM. The newer local worker measures
// sixteen-bar spans. Resolve against the plan's unrounded duration, never AAC padding.
function renderBpm(bpm, grid) {
  if (grid.length < 18) return bpm;
  const spans = grid.slice(16).map((end, i) => end - grid[i]).sort((a,b) => a-b);
  const middle = Math.floor(spans.length / 2);
  const median = spans.length % 2 ? spans[middle] : (spans[middle-1] + spans[middle]) / 2;
  const measured = 3840 / median;
  return Math.abs(measured / bpm - 1) <= .02 ? measured : bpm;
}

const sample = seconds => Math.round(seconds * 44100) / 44100;

// The solo rate follows smoothstep. Its integral converts output time to
// source position. Both overlapping decks stay on their constant handles.
function rampClock(s, cue, rate) {
  const {start_s:first,end_s:last,source_bpm:sourceBpm,target_bpm:tempo}=s.tempo_ramp;
  const exit=tempo/sourceBpm;
  if (!(first>=cue && first<last && last<=s.end_s && sourceBpm>0 &&
        Math.max(Math.abs(rate-1),Math.abs(exit-1))<=.070001)) return null;
  return {first,last,sourceBpm,tempo,rate:exit,offset:(first-cue)/rate,
    duration:2*(last-first)/(rate+exit)};
}

const smooth = x => x*x*(3-2*x);
const integrated = x => x*x*x*(1-x/2);

export function sourceAt(clip,time) {
  const {cue,start,rate,ramp:r}=clip, t=time-start;
  if (!r || t<=r.offset) return cue+t*rate;
  const dt=t-r.offset;
  if (dt>=r.duration) return r.last+(dt-r.duration)*r.rate;
  return r.first+dt*rate+r.duration*(r.rate-rate)*integrated(dt/r.duration);
}

export function timeAt(clip,position) {
  const {cue,start,rate,ramp:r}=clip;
  if (!r || position<=r.first) return start+(position-cue)/rate;
  if (position>=r.last) return start+r.offset+r.duration+(position-r.last)/r.rate;
  // With the 7% speed bound, three Newton steps resolve sub-sample timing.
  const delta=r.rate-rate, y=(position-r.first)/r.duration;
  let x=(position-r.first)/(r.last-r.first);
  for (let i=0;i<3;i++) x-=(rate*x+delta*integrated(x)-y)/(rate+delta*smooth(x));
  return start+r.offset+x*r.duration;
}

export function tempoAt(clip,time) {
  const r=clip.ramp;
  if (!r) return clip;
  const x=smooth(clamp((sourceTime(clip,time)-clip.start-r.offset)/r.duration));
  const rate=clip.rate+x*(r.rate-clip.rate);
  const sourceBpm=clip.sourceBpm+x*(r.sourceBpm-clip.sourceBpm);
  return {rate,sourceBpm,tempo:rate*sourceBpm};
}

// The mixed file advances continuously. Each deck has one unmodified source
// timeline. Pieces are private playback visits, never waveform copies.
function mapVisits(clip, loops) {
  if (!Array.isArray(loops) || loops.length>2) return false;
  const pieces=[], regions=[];
  const source={...clip};
  let cursor=clip.cue, time=clip.start, elapsed=0;
  function visit(cue,duration,loop,repeat=0) {
    if (duration<=0) return;
    pieces.push({start:time,end:time+duration,cue,rate:clip.rate,
      repeat,repeats:loop?.repeats??0,loop});
    time+=duration;
  }
  for (const loop of loops) {
    if (!loop) return false;
    const {start_s:start,length_s:length,repeats,exit,first_section:first,last_section:last}=loop;
    if (!Number.isFinite(start) || !Number.isFinite(length) || length<=0 ||
        !Number.isInteger(repeats) || repeats<1 || repeats>8 ||
        start<cursor-1/44100 || start+length>clip.out+1/44100 ||
        (exit && loop!==loops.at(-1))) return false;
    const visitStart=timeAt(clip,start), offset=sample(visitStart-clip.start);
    const span=sample(timeAt(clip,start+length)-visitStart);
    if (span<=0) return false;
    visit(cursor,offset-elapsed);
    const region={start:clip.start+offset,end:clip.start+offset+span,
      mixStart:time,first,last,repeats,exit:!!exit};
    regions.push(region);
    for (let n=0;n<=repeats;n++) visit(start,span,region,n);
    elapsed=offset+span;
    cursor=start+length;
  }
  if (!regions.at(-1)?.exit) visit(cursor,sample(source.end-source.start-elapsed));
  clip.end=time;
  clip.source=source;
  clip.pieces=pieces;
  clip.regions=regions;
  return true;
}

export function sourceTime(clip,time) {
  if (!clip.pieces?.length) return time;
  const piece=clip.pieces.find(p=>time<p.end) ?? clip.pieces.at(-1);
  return timeAt(clip,piece.cue)+(time-piece.start);
}

function firstVisit(clip,source) {
  let time=source;
  for (const region of clip.regions??[]) {
    if (source<region.end-1/44100) break;
    if (region.exit) return null;
    time+=(region.end-region.start)*region.repeats;
  }
  return time;
}

export function mixTimeline(plan, tracks) {
  if (!Array.isArray(plan?.segments) || plan.segments.length < 2 || plan.segments.length > 10 ||
      plan.transitions?.length !== plan.segments.length - 1 || !Number.isFinite(plan.duration)) return null;
  const catalog = new Map(tracks.map(t => [t.id, t]));
  for (const longSpan of [false, true]) {
    const clips = [];
    let start = 0;
    for (const [index, s] of plan.segments.entries()) {
      const track = catalog.get(s.track_id);
      const rhythm = track?.features?.algorithms?.find(a => a.algorithm_id === 'rhythm')?.values;
      if (!track || !Number.isFinite(s.gain_db)) return null;
      const grid = rhythm?.downbeats_s ?? [];
      const bpm = rhythm?.bpm;
      const aligned = s.start_s == null;
      const sourceBpm = s.source_bpm ?? (aligned && longSpan ? renderBpm(bpm, grid) : bpm);
      const tempo = s.target_bpm ?? sourceBpm;
      const rate = aligned || s.source_bpm != null ? tempo / sourceBpm : 1;
      const cue = aligned ? grid[s.start_downbeat_index] : s.start_s;
      const out = aligned ? grid[s.end_downbeat_index] : s.end_s;
      const ramp=s.tempo_ramp ? rampClock(s,cue,rate) : null;
      if (s.tempo_ramp && !ramp) return null;
      const duration = sample(timeAt({cue,start:0,rate,ramp},out));
      if (!(cue >= 0 && rate > 0 && duration > 0 && Number.isFinite(duration))) return null;
      const next = plan.transitions[index];
      const clip = {track, start, end:start+duration, cue, out, rate, gain:s.gain_db, sourceBpm, tempo, index};
      if (plan.transitions[index-1]?.entry_s) clip.entryDelay=plan.transitions[index-1].entry_s;
      if (ramp) clip.ramp=ramp;
      if (s.loops != null && !mapVisits(clip,s.loops)) return null;
      const end = clip.end;
      clips.push(clip);
      start = end;
      if (!next) continue;
      if (['section_eq_v1','section_free_v1'].includes(next.style)) {
        const {overlap_s,swap_s,hold_s,ramp_s,attack_s,entry_s=0,exit_s=overlap_s} = next;
        const {curve,mid_s,high_s,band_s}=next;
        if (curve!=null && curve!=='qsin') return null;
        if ([mid_s,high_s,band_s].some(v=>v!=null) &&
            (![mid_s,high_s,band_s].every(Number.isFinite) || !(band_s>0) ||
             Math.min(mid_s,high_s)<band_s || Math.max(mid_s,high_s)+band_s>overlap_s)) return null;
        if (![8,16,32].includes(next.duration_bars) || ![overlap_s,swap_s,hold_s,ramp_s,attack_s,entry_s,exit_s].every(Number.isFinite) ||
            !(ramp_s > 0 && ramp_s <= swap_s && entry_s >= 0 && hold_s >= 0 && hold_s < exit_s && exit_s <= overlap_s &&
              (next.entry_s == null ? swap_s <= hold_s && attack_s <= swap_s :
                entry_s <= swap_s && swap_s <= exit_s && entry_s+attack_s <= overlap_s) &&
              swap_s+ramp_s < overlap_s && attack_s > 0 &&
              overlap_s < end-clip.start && end-overlap_s > (clips[index-1]?.end ?? 0))) return null;
        clip.automation = next;
        start -= sample(overlap_s);
      } else if (next.style === 'house_eq_v1') {
        const overlap = sample((out - grid[s.end_downbeat_index - next.duration_bars]) / rate);
        if (!(overlap > 0 && overlap < duration)) return null;
        start -= overlap;
      } else if (next.style === 'clean_handoff_v1') {
        clip.fade = next.handoff_fade_s ?? .5;
        if (!Number.isFinite(clip.fade) || clip.fade <= 0) return null;
      } else return null;
    }
    if (Math.abs(start - plan.duration) < .001) return clips;
  }
  return null;
}

const clamp = value => Math.max(0, Math.min(1, value));
export function transitions(clips) {
  return clips.slice(1).map((right, i) => {
    const left = clips[i];
    const fade = Math.min(left.fade ?? 0, (left.end-left.start)/2, (right.end-right.start)/2);
    return {start:right.start-fade, end:left.end+fade, fade, automation:left.automation};
  });
}

// Classic EQ shares the curve above 180 Hz. A lab isolator can switch
// the mid and high bands independently around the bass change.
// The fader is the overall channel envelope before trim and master limiting.
export function deckFrame(clips, joins, time) {
  const t = Math.max(0, Math.min(time, clips.at(-1).end));
  const upcoming = joins.findIndex(j => t < j.end);
  const i = upcoming < 0 ? joins.length-1 : upcoming;
  const join = joins[i], half = (join.end-join.start)/2;
  const midpoint = join.start + half;
  const decks = [clips[i], clips[i+1]].map((clip, side) => {
    const distance = side ? t-midpoint : midpoint-t;
    let level = t >= clip.end ? 0 : clamp((join.fade ? 0 : 1) + distance/half);
    let low = join.fade ? 1 : clamp(distance / Math.min(half/4, 3));
    if (join.automation) {
      const {swap_s,hold_s,ramp_s,attack_s,entry_s=0,exit_s=join.end-join.start} = join.automation;
      const elapsed = t-join.start;
      level = side ? clamp((elapsed-entry_s)/attack_s) : clamp((exit_s-elapsed)/(exit_s-hold_s));
      if (join.automation.curve==='qsin') level=Math.sin(level*Math.PI/2);
      if (t >= clip.end) level = 0;
      low = clamp((side ? elapsed-swap_s : swap_s-elapsed)/ramp_s);
    }
    const upper = join.fade ? 1 : level;
    const band=at=>{
      if (at==null) return upper;
      const x=(t-join.start-at)/(2*join.automation.band_s);
      return clamp(.5+(side?x:-x));
    };
    const source=clip.source ?? clip;
    const position=clamp((sourceTime(clip,t)-source.start)/(source.end-source.start));
    const visit=clip.pieces?.find(p=>p.loop && t>=p.start && t<p.end);
    const {tempo,rate,sourceBpm}=tempoAt(clip,t);
    return {clip, position, tempo, rate, sourceBpm, level, bands:[low, band(join.automation?.mid_s), band(join.automation?.high_s)],visit,
      loop:visit?.repeat ? visit : undefined,
      state:t < clip.start ? 'Cued' : t >= clip.end ? 'Ended' :
        t >= join.start && t < join.end ? (side ? 'In' : 'Out') : 'Solo'};
  });
  if (i % 2) decks.reverse();
  return {decks, join, index:i, time:t};
}


// Edit numbers index only the rendered excerpt, as in the mix worker. Keep
// this list separate from the full recording displayed on each deck.
export function sectionSpans(clip, sections) {
  const source=clip.source ?? clip;
  const span=clip.out!=null ? clip.out-clip.cue : (source.end-source.start)*clip.rate;
  return (sections ?? []).flatMap(({start,end,label,used},sourceIndex) => {
    if (!Number.isFinite(start) || !Number.isFinite(end) || typeof label !== 'string') return [];
    const a = clamp((start-clip.cue)/span), b = clamp((end-clip.cue)/span);
    const fraction = x => !clip.ramp || x===0 || x===1 ? x :
      (timeAt(source,clip.cue+x*span)-source.start)/(source.end-source.start);
    const left = fraction(a), right = fraction(b);
    if (!(right > left)) return [];
    // The first surviving sample of a trimmed section can be the clip's cue.
    const seekTime=used===false ? null : firstVisit(clip,source.start+left*(source.end-source.start));
    return [{left, right, label, seekTime, sourceIndex,
      sourceStart:clip.cue+a*span, sourceEnd:clip.cue+b*span}];
  }).map((section,i)=>{
    // Section labels are estimated. The actual cue can be milliseconds
    // before or after the label. Keep a skipped tail unseekable in either case.
    const selected=clip.regions?.find(r=>r.first===i+1);
    if (selected) section.seekTime=selected.mixStart;
    if (clip.regions?.some(r=>r.exit && i+1>r.last)) section.seekTime=null;
    return section;
  });
}

// Full-track geometry uses source seconds. Only the colored part of each
// block is a seek target. Loop visits never duplicate or renumber a block.
export function sectionStrip(clip) {
  const source=clip.source ?? clip;
  const sections=clip.sourceSections ?? [];
  const duration=Math.max(clip.out,clip.track.duration || sections.at(-1)?.end || 0);
  const numbered=new Map(clip.sections?.map((s,i)=>[s.sourceIndex,{seekTime:s.seekTime,number:i+1}]));
  const position=time=>clamp(sourceAt(source,time)/duration);
  const regions=(clip.regions??[]).map(r=>({left:position(r.start),right:position(r.end)}));
  const entry=clip.start+(clip.entryDelay??0);
  const fade=clip.automation;
  const tail=fade?.exit_s!=null ? fade.overlap_s-fade.exit_s : 0;
  const exit=clip.end-tail;
  const from=entry===clip.start ? clip.cue : sourceAt(source,sourceTime(clip,entry));
  const to=tail || clip.regions?.at(-1)?.exit ? sourceAt(source,sourceTime(clip,exit)) : clip.out;
  const blocks=sections.flatMap(({start,end,label},index)=>{
    if (!Number.isFinite(start)||!Number.isFinite(end)||typeof label!=='string') return [];
    start=Math.max(0,start);
    end=Math.min(duration,end);
    if (end<=start) return [];
    const span=numbered.get(index);
    const first=Math.max(from,start),last=Math.min(to,end);
    const used=span?.seekTime!=null && last>first;
    return [{left:start/duration,right:end/duration,label,number:span?.number,
      seekTime:used ? Math.max(entry,span.seekTime) : null,
      offset:used ? (first-start)/(end-start) : 0,
      width:used ? (last-first)/(end-start) : 0}];
  });
  return {duration,blocks,regions,position};
}

// Source → mix → normalized position can round a boundary just below itself.
// Compare at the same sample precision as the 44.1 kHz mix.
export function activeSection(spans, position, duration) {
  const sample = fraction => Math.round(fraction*duration*44100);
  const at = sample(position);
  return spans.findIndex(s => at >= sample(s.left) &&
    (at < sample(s.right) || at === sample(1) && s.right === 1));
}

export function canSeekSection({seekTime}, available) {
  return Number.isFinite(seekTime) && seekTime >= 0 && seekTime < available;
}

// Both lanes use the render clock. Keep measured beat offsets (including
// drift) instead of synthesizing a perfectly aligned grid from nominal BPM.
export function beatMarkers(clip, gridOffset=0) {
  const {track,start,end}=clip.source ?? clip;
  const rhythm = track.features?.algorithms?.find(a=>a.algorithm_id==='rhythm')?.values;
  const bars = new Set(rhythm?.downbeats_s ?? []);
  return (rhythm?.beats_s ?? [...bars]).flatMap(source => {
    const time = timeAt(clip,source+gridOffset);
    return time >= start && time < end ? [{time, bar:bars.has(source)}] : [];
  });
}

export function laneWindow(clip, time, span) {
  const left = time-span/2;
  const right = time+span/2;
  const x = seconds => (seconds-left)/span;
  return {left, right, x, from:Math.max(left,clip.start), to:Math.min(right,clip.end)};
}
