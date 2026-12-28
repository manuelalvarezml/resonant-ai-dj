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

// A repeat inserts an extra visit to the same source interval. The deck
// clock keeps moving forward, even while its source cursor jumps back.
function stretchLoopedClip(clip, out, loops) {
  if (!Array.isArray(loops) || loops.length > 2 || loops.some(loop=>!loop)) return false;
  const pieces = [];
  let cursor = clip.cue, time = clip.start, elapsed = 0;
  function append(cue, duration, repeat=0, repeats=0) {
    if (duration <= 0) return;
    const end = time + duration;
    pieces.push({start:time, end, cue, rate:clip.rate, repeat, repeats});
    time = end;
  }
  for (const {start_s:start,length_s:length,repeats} of loops) {
    if (!Number.isFinite(start) || !Number.isFinite(length) || length <= 0 ||
        !Number.isInteger(repeats) || repeats < 1 || repeats > 8 ||
        start < cursor - 1/44100 || start+length > out + 1/44100) return false;
    const span = sample(length/clip.rate);
    const stop = sample((start-clip.cue)/clip.rate)+span;
    if (span<=0) return false;
    append(cursor, stop-elapsed);
    for (let n=1; n<=repeats; n++) append(start, span, n, repeats);
    elapsed = stop;
    cursor = start+length;
  }
  append(cursor, sample(clip.end-clip.start-elapsed));
  clip.end = time;
  clip.pieces = pieces;
  return true;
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
      const duration = sample((out - cue) / rate);
      if (!(cue >= 0 && rate > 0 && duration > 0 && Number.isFinite(duration))) return null;
      const next = plan.transitions[index];
      const clip = {track, start, end:start+duration, cue, out, rate, gain:s.gain_db, sourceBpm, tempo, index};
      if (s.loops != null && !stretchLoopedClip(clip,out,s.loops)) return null;
      const end = clip.end;
      clips.push(clip);
      start = end;
      if (!next) continue;
      if (['section_eq_v1','section_free_v1'].includes(next.style)) {
        const {overlap_s,swap_s,hold_s,ramp_s,attack_s} = next;
        if (![8,16,32].includes(next.duration_bars) || ![overlap_s,swap_s,hold_s,ramp_s,attack_s].every(Number.isFinite) ||
            !(ramp_s > 0 && ramp_s <= swap_s && swap_s <= hold_s && hold_s < overlap_s &&
              swap_s+ramp_s < overlap_s && attack_s > 0 && attack_s <= swap_s &&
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

// Mirror house_transition_graph: the two bands above 180 Hz share a curve.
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
      const {swap_s,hold_s,ramp_s,attack_s} = join.automation;
      const elapsed = t-join.start;
      level = side ? clamp(elapsed/attack_s) : clamp((join.end-t)/(join.end-join.start-hold_s));
      if (t >= clip.end) level = 0;
      low = clamp((side ? elapsed-swap_s : swap_s-elapsed)/ramp_s);
    }
    const upper = join.fade ? 1 : level;
    const position = clamp((t-clip.start)/(clip.end-clip.start));
    const loop = clip.pieces?.find(p => p.repeat && t >= p.start && t < p.end);
    return {clip, position, level, bands:[low, upper, upper],
      loop,
      state:t < clip.start ? 'Cued' : t >= clip.end ? 'Ended' :
        t >= join.start && t < join.end ? (side ? 'In' : 'Out') : 'Solo'};
  });
  if (i % 2) decks.reverse();
  return {decks, join, index:i, time:t};
}


// Convert the analysis clock to normalized positions on the rendered excerpt.
export function sectionSpans(clip, sections) {
  if (clip.pieces) {
    const duration = clip.end-clip.start;
    return clip.pieces.flatMap(piece => {
      const fraction = x => (piece.start-clip.start+x*(piece.end-piece.start))/duration;
      return sectionSpans(piece,sections).map(s => ({
        ...s, left:fraction(s.left), right:fraction(s.right), repeat:piece.repeat
      }));
    });
  }
  const span = (clip.end-clip.start)*clip.rate;
  return (sections ?? []).flatMap(({start,end,label,used},sourceIndex) => {
    if (!Number.isFinite(start) || !Number.isFinite(end) || typeof label !== 'string') return [];
    const left = clamp((start-clip.cue)/span), right = clamp((end-clip.cue)/span);
    if (!(right > left)) return [];
    // The first surviving sample of a trimmed section can be the clip's cue.
    // A future per-mix annotation can keep an unused span visible without a target.
    const seekTime = used === false ? null : clip.start + left*(clip.end-clip.start);
    return [{left, right, label, seekTime, sourceIndex,
      sourceStart:clip.cue+left*span, sourceEnd:clip.cue+right*span}];
  });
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
export function beatMarkers({track, start, end, cue, rate, pieces}, gridOffset=0) {
  if (pieces) return pieces.flatMap(p=>beatMarkers({...p,track},gridOffset));
  const rhythm = track.features?.algorithms?.find(a=>a.algorithm_id==='rhythm')?.values;
  const bars = new Set(rhythm?.downbeats_s ?? []);
  return (rhythm?.beats_s ?? [...bars]).flatMap(source => {
    const time = start + (source+gridOffset-cue)/rate;
    return time >= start && time < end ? [{time, bar:bars.has(source)}] : [];
  });
}

export function laneWindow(clip, time, span) {
  const left = time-span/2;
  const right = time+span/2;
  const x = seconds => (seconds-left)/span;
  return {left, right, x, from:Math.max(left,clip.start), to:Math.min(right,clip.end)};
}
