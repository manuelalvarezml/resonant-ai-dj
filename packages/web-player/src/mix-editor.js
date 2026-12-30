import {editLabel} from './edit-progress.js';
import {formatTime} from './model.js';

export function automationBars({duration_bars:bars, overlap_s, swap_s, hold_s, exit_s=overlap_s}) {
  const position = seconds => Math.round(100*bars*seconds/overlap_s)/100;
  return {bars, swap:position(swap_s), hold:position(Math.max(0,hold_s-swap_s)), fade:position(exit_s-hold_s)};
}

// Keep the original section inventory. The deck strip only contains the
// original excerpt once, including dimmed sections after an early exit.
function sections(clip) {
  return (clip.sourceSections ?? []).filter(s => !['start','end'].includes(s.label));
}

function clock(clip, incoming) {
  return !incoming && clip.ramp ? clip.ramp : clip;
}

function anchor(clip, incoming, overlap) {
  return incoming ? clip.cue : clip.out-overlap*clock(clip,incoming).rate;
}

function firstRepeat(clip, incoming, overlap) {
  const cue=anchor(clip,incoming,overlap);
  return clip.pieces?.find(p=>p.repeat===1 && p.cue>=cue-1/44100 && p.cue<cue+overlap*clock(clip,incoming).rate);
}

// Repeating the outgoing phrase can push the incoming deck later. Include
// that lead-in and four seconds of context before the first edited bar.
export function auditionStart(outgoing,join) {
  const p=firstRepeat(outgoing,false,join.automation.overlap_s);
  const skipped=p?.loop?.exit ? outgoing.source.end-p.loop.end : 0;
  const delay=p ? Math.max(0,(p.end-p.start)*p.repeats-skipped) : 0;
  return Math.max(0,join.start-delay-4);
}

export function currentLoop(clip, incoming, overlap) {
  const cue=anchor(clip,incoming,overlap);
  const p=firstRepeat(clip,incoming,overlap);
  if (!p) return null;
  if (p.loop?.first) {
    const {first,last,exit}=p.loop;
    return {first,last,exit,repeats:p.repeats};
  }
  const bars=Math.round((p.end-p.start)*clock(clip,incoming).tempo/240);
  const bar=1+Math.round((p.cue-cue)*clock(clip,incoming).tempo/(240*clock(clip,incoming).rate));
  return {bar,bars,repeats:p.repeats};
}

function exampleSection(clip, incoming, overlap) {
  const spans=sections(clip);
  const used = new Set();
  const options = (incoming ? spans : spans.reverse()).filter(({label,start})=>{
    if (used.has(label)) return false;
    used.add(label);
    return start+overlap*clock(clip,incoming).rate<=clip.track.duration;
  });
  const cue = anchor(clip,incoming,overlap);
  const choice = options.find(s=>Math.abs(s.start-cue)>1) ?? options[0];
  return choice?.label ?? (incoming?'verse':'chorus');
}

// Offer a range that actually fits the displayed blend. The worker checks
// the calibrated beat grid before it accepts any suggestion.
function sectionExample(left,right,overlap) {
  for (const [clip,incoming] of [[left,false],[right,true]]) {
    const spans=clip.sections??[];
    const start=anchor(clip,incoming,overlap), bar=240/clock(clip,incoming).sourceBpm;
    const at=t=>Math.round((t-start)/bar);
    const aligned=t=>Math.abs(start+at(t)*bar-t)<=.065;
    for (const count of [2,1]) {
      for (let i=0;i+count<=spans.length;i++) {
        const part=spans.slice(i,i+count);
        if (part.some(s=>s.seekTime==null || ['start','end'].includes(s.label))) continue;
        const a=part[0].sourceStart,b=part.at(-1).sourceEnd;
        if (at(a)<0 || at(b)<=at(a) || at(b)*bar>overlap*clock(clip,incoming).rate+1/44100 || !aligned(a) || !aligned(b)) continue;
        const name=count===1?'section '+(i+1):'sections '+(i+1)+' and '+(i+2);
        return [['Loop sections','Loop '+name+' of the '+(incoming?'incoming':'outgoing')+' track once.']];
      }
    }
  }
  return [];
}

export function techniques(left,right,automation) {
  const {bars,swap,fade}=automationBars(automation);
  const incoming=exampleSection(right,true,automation.overlap_s);
  const outgoing=exampleSection(left,false,automation.overlap_s);
  const bass = swap===bars/4 ? bars/2 : bars/4;
  const last = fade===1 ? 2 : 1;
  return [
    ['Loop · 1, 2, 4 or 8 bars','Loop the first 4 bars of the incoming track once.'],
    ...sectionExample(left,right,automation.overlap_s),
    ['Remove loop','Remove the loop.'],
    ['Outgoing cue','Start the blend at the last '+outgoing+' of the outgoing track.'],
    ['Incoming cue','Start the incoming track at its first '+incoming+'.'],
    ['Blend · 8, 16 or 32 bars','Blend over '+(bars===16?8:16)+' bars.'],
    ['Bass swap','Swap the bass after '+bass+' bars.'],
    ['Fade out','Fade out over the last '+last+' bar'+(last===1?'':'s')+'.']
  ];
}

// The API selects one pair before interpreting the prompt. Resolve the same
// one-based numbers the listener sees, keeping catalog names out of the engine input.
function promptTransition(text, selected, count) {
  const targets = new Set(Array.from(text.matchAll(/\btransition\s*#?\s*(\d+)\b/gi), m=>Number(m[1])));
  if (targets.size>1) throw Error('Edit one transition at a time.');
  const number = targets.size ? [...targets][0] : selected;
  if (!Number.isInteger(number) || number<1 || number>count) throw Error('Choose a transition from 1 to '+count+'.');
  return number;
}

function identify(text, pair) {
  const roles=['outgoing','incoming'];
  const aliases=new Map();
  pair.forEach(({track},i)=>{
    for (const name of [track.title,track.artist]) {
      const key=name?.trim().toLowerCase();
      if (key && !/^(?:a|the|in|out|on|of|start|end|loop|blend)$/.test(key)) aliases.set(key,aliases.has(key) && aliases.get(key)!==i ? -1 : i);
    }
  });
  // Match complete names, longest first so an artist in a title is not
  // interpreted as another reference. Never interpolate a name into HTML.
  const names=[...aliases.keys()].sort((a,b)=>b.length-a.length)
    .map(s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'));
  const ref=new RegExp('(?<![\\p{L}\\p{N}])(?:'+[
    '(?:first|second|1st|2nd)\\s+(?:song|track)(?: of the transition(?!\\s*#?\\s*\\d))?',
    '(?:song|track)\\s*#?\\s*\\d+', 'outgoing','incoming',...names
  ].join('|')+')(?![\\p{L}\\p{N}])','giu');
  const sides=new Set();
  const normalized=text.replace(ref,match=>{
    const key=match.toLowerCase();
    const number=key.match(/^(?:song|track)\s*#?\s*(\d+)$/);
    let side;
    if (number) side=pair.findIndex(c=>c.index+1===Number(number[1]));
    else if (/^(first |1st |outgoing$)/.test(key)) side=0;
    else if (/^(second |2nd |incoming$)/.test(key)) side=1;
    else side=aliases.get(key);
    if (side!==0 && side!==1) throw Error('Use the first or second song of this transition, or a unique title.');
    sides.add(side);
    return roles.includes(key) ? key : roles[side]+' track';
  });
  return {normalized,sides};
}

// Translate a rendered block back to the source label occurrence understood
// by the editor. A cropped block or repeated fragment may begin mid-section.
function sourceCue(clip, number, downbeat, incoming) {
  const span=clip.sections?.[number-1];
  if (!span || span.seekTime==null || ['start','end'].includes(span.label)) {
    throw Error('Choose a numbered musical block on that song. Start and end markers have no cue.');
  }
  const occurrence=clip.sourceSections.slice(0,span.sourceIndex+1).filter(s=>s.label===span.label).length;
  const section=clip.sourceSections[span.sourceIndex];
  const period=240/clock(clip,incoming).sourceBpm;
  const grid=clip.track.features?.algorithms?.find(a=>a.algorithm_id==='rhythm')?.values?.downbeats_s;
  if (!grid?.length) throw Error('No downbeats available for this song.');
  const anchor=grid.reduce((best,t)=>Math.abs(t-section.start)<Math.abs(best-section.start)?t:best);
  // Match the renderer's tolerance for a boundary estimated just after a beat.
  const cropped=span.sourceStart>section.start+.065;
  const first=cropped ? Math.max(0,Math.ceil((span.sourceStart-anchor-.065)/period)) : 0;
  const bar=first+downbeat;
  const target=anchor+(bar-1)*period;
  if (downbeat<1 || bar>128 || target>=span.sourceEnd || !grid.some(t=>Math.abs(t-target)<=.065)) {
    throw Error('Choose a downbeat inside block '+number+'.');
  }
  return 'bar '+bar+' of '+span.label+' occurrence '+occurrence;
}

export function resolveEdit(text,selected,clips) {
  const transition=promptTransition(text,selected,clips.length-1);
  const pair=clips.slice(transition-1,transition+1);
  const raw=text.trim();
  const {normalized,sides}=identify(raw,pair);
  // Preserve whole-section instructions including a second, omitted range.
  // The worker resolves these against the same source inventory as the deck.
  if (/\b(?:loop|repeat|replay|replace|play)\b/i.test(normalized) &&
      /\b(?:sections?|blocks?)\s*#?\s*\d+/i.test(normalized) &&
      !/\b(?:bars?|downbeats?)\b/i.test(normalized)) {
    if (sides.size!==1) throw Error('Choose one song for the section loop.');
    const clip=pair[[...sides][0]];
    for (const [,start,end] of normalized.matchAll(/\b(?:sections?|blocks?)\s*#?\s*(\d+)(?:\s*(?:and|&|to|through|thru|[-–—])\s*(?:(?:sections?|blocks?)\s*)?#?\s*(\d+))?/gi)) {
      if (!clip.sections?.length || Number(start)<1 || Number(end??start)<Number(start) ||
          Number(end??start)>clip.sections.length) throw Error('Choose a numbered range shown on that deck.');
    }
    return {transition,prompt:normalized};
  }
  const blocks=[...normalized.matchAll(/\b(?:block|section)\s*#?\s*(\d+)\b/gi)];
  if (!blocks.length) return {transition,prompt:normalized};
  if (blocks.length!==1 || sides.size!==1) throw Error('Name one block and its song. Use the title, artist, first song or second song.');
  const side=[...sides][0];
  const block=Number(blocks[0][1]);
  const words=['first','second','third','fourth','fifth','sixth','seventh','eighth'];
  const beats=[...normalized.matchAll(/\b(?:(first|second|third|fourth|fifth|sixth|seventh|eighth|\d+(?:st|nd|rd|th)?)\s+(?:downbeat|bar)|(?:downbeat|bar)\s*#?\s*(\d+))\b/gi)];
  if (beats.length>1) throw Error('Specify one downbeat for this block.');
  const beat=beats[0];
  const value=beat && (beat[1]??beat[2]).toLowerCase();
  const downbeat=beat ? (words.includes(value) ? words.indexOf(value)+1 : parseInt(value,10)) : 1;
  const cue=sourceCue(pair[side],block,downbeat,side===1);
  // Replace the block and its local beat together. The source bar can differ
  // from the visible number, so never leave a conflicting beat in the request.
  let start=blocks[0].index, end=start+blocks[0][0].length;
  if (beat) {
    const beatEnd=beat.index+beat[0].length;
    if (beatEnd<=start && /^\s*(?:(?:of|in|from)\s+(?:the\s+)?)?$/i.test(normalized.slice(beatEnd,start))) {
      start=beat.index;
    } else if (beat.index>=end && /^[\s,:-]*$/.test(normalized.slice(end,beat.index))) {
      end=beatEnd;
    } else throw Error('Write the downbeat next to its block, e.g. “2nd downbeat of block 3”.');
  }
  const before=normalized.slice(0,start).replace(/\bthe\s+$/i,'');
  const after=normalized.slice(end);
  const simpleStart=/^(?:change\s+transition\s*#?\d+\s+(?:for it )?to start|start (?:the )?(?:blend|transition)(?:\s*#?\d+)?)\s+(?:on|at)\s+$/i;
  const simpleSong=/^\s+(?:of|on) (?:the )?(?:outgoing|incoming) track[.!]?$/i;
  const prompt=simpleStart.test(before) && simpleSong.test(after)
    ? (side?'Start the incoming track at ':'Start the blend on the outgoing track at ')+cue+'.'
    : before+cue+after;
  return {transition,prompt};
}


export function mountEditor(root,{job,clips,joins,playAt,position,edit,draft}) {
  root.innerHTML = `<details class="mv-editor">
    <summary><strong>Edit transition</strong><span>Loops, cue points, blend length, bass and fade</span></summary>
    <form>
      <div class="mv-progress" hidden>
        <strong></strong><span></span>
        <div class="mv-preview" aria-hidden="true"></div>
      </div>
      <p class="mv-draft" hidden></p>
      <div class="mv-edit-target">
        <select aria-label="Transition to edit"></select>
        <button type="button" class="button secondary" data-audition>Play transition</button>
      </div>
      <div class="mv-edit-context"></div>
      <div class="mv-techniques" role="group" aria-label="Try a technique"></div>
      <label><span class="sr-only">Describe your transition edit</span>
        <textarea autocomplete="off" rows="2" maxlength="1000" placeholder="Describe a change or choose a technique above…" required></textarea>
      </label>
      <div role="status" aria-live="polite"></div>
      <div class="mv-edit-actions">
        <span>Try “Start transition 1 on the 2nd downbeat of block 3 of the first song.” Use a title, artist or track number instead. Each edit saves a new version.</span>
        <button class="button primary" type="submit" disabled>Apply edit</button>
      </div>
    </form>
  </details>`;
  const $=selector=>root.querySelector(selector);
  const details=$('details'), picker=$('select'), prompt=$('textarea'), form=$('form');
  const send=$('[type=submit]'), status=$('[role=status]'), audition=$('[data-audition]');
  const examples=$('.mv-techniques');
  const pair=index=>[clips[index],clips[index+1]];
  joins.forEach((join,i)=>{
    const names = pair(i).map(c=>c.track.title).join(' → ');
    picker.add(new Option((i+1)+' · '+formatTime(join.start)+' · '+names,String(i+1)));
  });
  let busy=false;
  const progress=$('.mv-progress');
  function input() {
    status.textContent='';
    send.disabled=busy || !prompt.value.trim();
    if (send.disabled) return;
    try {
      const number=promptTransition(prompt.value,Number(picker.value),joins.length);
      if (number!==Number(picker.value)) {
        picker.value=String(number);
        select();
      }
      const resolved=resolveEdit(prompt.value,number,clips);
      if (resolved.prompt!==prompt.value.trim()) status.textContent='Transition '+number+' · '+resolved.prompt;
    } catch(error) {
      status.textContent=error.message;
      send.disabled=true;
    }
  }
  function select() {
    const i=picker.selectedIndex;
    const a=joins[i].automation;
    const {bars,swap,fade}=automationBars(a);
    const context=$('.mv-edit-context');
    context.replaceChildren();
    let loopInfo='';
    pair(i).forEach((clip,j)=>{
      const deck=document.createElement('div');
      const name=document.createElement('b');
      name.textContent=(j?'2nd · In':'1st · Out')+' · Track '+(clip.index+1)+' · '+clip.track.title+' · '+clip.track.artist;
      name.className=clip.index%2?'mv-edit-b':'mv-edit-a';
      deck.append(name);
      const labels=(clip.sections??[]).map((s,k)=>(k+1)+' '+s.label);
      if(labels.length) deck.append('  '+labels.join(' · '));
      context.append(deck);
      const loop = currentLoop(clip,j,a.overlap_s);
      if(loop?.first) loopInfo=' · '+(j?'incoming':'outgoing')+' loop · '+(loop.first===loop.last ?
        'section '+loop.first : 'sections '+loop.first+'–'+loop.last)+' × '+(loop.repeats+1)+' passes'+
        (loop.exit?' · exit after loop':' · continue after loop');
      else if(loop) loopInfo=' · '+(j?'incoming':'outgoing')+' loop from bar '+loop.bar+
        ' · '+loop.bars+' bar'+(loop.bars===1?'':'s')+' × '+loop.repeats+' extra';
    });
    const sync=a.style==='section_eq_v1'?'':' · unsynced';
    context.append(bars+' bars · bass after '+swap+' · '+fade+'-bar fade'+sync+loopInfo);
    examples.replaceChildren(...techniques(...pair(i),a).map(([label,text])=>{
      const button=document.createElement('button');
      button.type='button';
      button.textContent=label;
      button.title=text;
      if (!loopInfo && label==='Remove loop') {
        button.disabled=true;
        button.title='No loop on this transition.';
      }
      button.onclick=()=>{
        prompt.value=text;
        input();
        prompt.focus();
      };
      return button;
    }));
  }
  picker.onchange=()=>{select();input();};
  prompt.oninput=input;
  prompt.onkeydown=event=>{
    if (event.key==='Enter' && (event.ctrlKey || event.metaKey) && !send.disabled) {
      event.preventDefault();
      form.requestSubmit();
    }
  };
  $('summary').onclick=()=>{
    if (details.open || busy || prompt.value) return;
    const at=position();
    const next=joins.findIndex(j=>at<j.end);
    picker.selectedIndex=at===0 && job.transition ? job.transition-1 : next<0 ? joins.length-1 : next;
    select();
  };
  details.ontoggle=()=>{
    if (details.open) details.scrollIntoView({block:'nearest'});
  };
  audition.onclick=async()=>{
    const i=picker.selectedIndex;
    try { await playAt(auditionStart(clips[i],joins[i])); }
    catch(error) { status.textContent=error.message; }
  };
  form.onsubmit=async event=>{
    event.preventDefault();
    if (busy || send.disabled || !prompt.value.trim()) return;
    try {
      await edit({parentId:job.id,originalPrompt:prompt.value,...resolveEdit(prompt.value,Number(picker.value),clips)});
    } catch(error) { status.textContent=error.message; }
  };
  if (draft && draft.parentId===job.id && joins[draft.transition-1] && !job.pendingEdit) {
    picker.value=String(draft.transition);
    prompt.value=draft.prompt;
    const note=$('.mv-draft');
    note.textContent='Prompt from '+draft.from+' · Editing '+draft.base+'. Apply to save a separate version.';
    note.hidden=false;
    details.open=true;
    select();
    input();
    prompt.focus({preventScroll:true});
    prompt.setSelectionRange(prompt.value.length,prompt.value.length);
    prompt.scrollIntoView({block:'center'});
  } else select();
  return (active,notice)=>{
    if (!active && !busy) return;
    if (active && !busy) {
      picker.value=String(active.transition);
      select();
      details.open=true;
      const join=joins[picker.selectedIndex];
      progress.querySelector('strong').textContent='Transition '+active.transition;
      progress.querySelector('span').textContent=formatTime(join.start)+' – '+formatTime(join.end);
    }
    busy=prompt.disabled=picker.disabled=examples.inert=!!active;
    details.classList.toggle('mv-busy',busy);
    progress.hidden=!busy;
    send.setAttribute('aria-busy',String(busy));
    send.textContent=busy?'Editing…':'Apply edit';
    if (busy) {
      send.disabled=true;
      status.textContent=editLabel(active);
    } else {
      input();
      if (notice) status.textContent=notice;
    }
  };
}
