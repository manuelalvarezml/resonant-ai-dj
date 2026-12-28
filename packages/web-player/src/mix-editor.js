import {formatTime} from './model.js';

export function automationBars({duration_bars:bars, overlap_s, swap_s, hold_s}) {
  const position = seconds => Math.round(100*bars*seconds/overlap_s)/100;
  return {bars, swap:position(swap_s), hold:position(hold_s-swap_s), fade:position(overlap_s-hold_s)};
}

// Keep the original section inventory. The deck strip only contains the
// rendered excerpt, and can show the same section multiple times in a loop.
function sections(clip) {
  return (clip.sourceSections ?? []).filter(s => !['start','end'].includes(s.label));
}

function anchor(clip, incoming, overlap) {
  return incoming ? clip.cue : clip.out-overlap*clip.rate;
}

function firstRepeat(clip, incoming, overlap) {
  const cue=anchor(clip,incoming,overlap);
  return clip.pieces?.find(p=>p.repeat===1 && p.cue>=cue-1/44100 && p.cue<cue+overlap*clip.rate);
}

// Repeating the outgoing phrase can push the incoming deck later. Include
// that lead-in and four seconds of context before the first edited bar.
export function auditionStart(outgoing,join) {
  const p=firstRepeat(outgoing,false,join.automation.overlap_s);
  const delay=p ? (p.end-p.start)*p.repeats : 0;
  return Math.max(0,join.start-delay-4);
}

export function currentLoop(clip, incoming, overlap) {
  const cue=anchor(clip,incoming,overlap);
  const p=firstRepeat(clip,incoming,overlap);
  if (!p) return null;
  const bars=Math.round((p.end-p.start)*clip.tempo/240);
  const bar=1+Math.round((p.cue-cue)*clip.tempo/(240*clip.rate));
  return {bar,bars,repeats:p.repeats};
}

function exampleSection(clip, incoming, overlap) {
  const spans=sections(clip);
  const used = new Set();
  const options = (incoming ? spans : spans.reverse()).filter(({label,start})=>{
    if (used.has(label)) return false;
    used.add(label);
    return start+overlap*clip.rate<=clip.track.duration;
  });
  const cue = anchor(clip,incoming,overlap);
  const choice = options.find(s=>Math.abs(s.start-cue)>1) ?? options[0];
  return choice?.label ?? (incoming?'verse':'chorus');
}

export function techniques(left,right,automation) {
  const {bars,swap,fade}=automationBars(automation);
  const incoming=exampleSection(right,true,automation.overlap_s);
  const outgoing=exampleSection(left,false,automation.overlap_s);
  const bass = swap===bars/4 ? bars/2 : bars/4;
  const last = fade===1 ? 2 : 1;
  return [
    ['Loop · 1, 2, 4 or 8 bars','Loop the first 4 bars of the incoming track once.'],
    ['Remove loop','Remove the loop.'],
    ['Outgoing cue','Start the blend at the last '+outgoing+' of the outgoing track.'],
    ['Incoming cue','Start the incoming track at its first '+incoming+'.'],
    ['Blend · 8, 16 or 32 bars','Blend over '+(bars===16?8:16)+' bars.'],
    ['Bass swap','Swap the bass after '+bass+' bars.'],
    ['Fade out','Fade out over the last '+last+' bar'+(last===1?'':'s')+'.']
  ];
}

export function mountEditor(root,{job,clips,joins,playAt,position,edit}) {
  root.innerHTML = `<details class="mv-editor">
    <summary><strong>Edit transition</strong><span>Loops, cue points, blend length, bass and fade</span></summary>
    <form>
      <div class="mv-edit-target">
        <select aria-label="Transition to edit"></select>
        <button type="button" class="button secondary" data-audition>Play transition</button>
      </div>
      <div class="mv-edit-context"></div>
      <div class="mv-techniques" role="group" aria-label="Try a technique"></div>
      <label><span class="sr-only">Describe your transition edit</span>
        <textarea rows="2" maxlength="1000" placeholder="Describe a change or choose a technique above…" required></textarea>
      </label>
      <div class="mv-edit-actions">
        <span>One loop per transition, up to 8 extra repeats. Naming a section in a loop moves that cue. Each edit saves a new version.</span>
        <button class="button primary" type="submit" disabled>Apply edit</button>
      </div>
      <div role="status" aria-live="polite"></div>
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
  function input() {
    status.textContent='';
    send.disabled=busy || !prompt.value.trim();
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
      name.textContent=(j?'In':'Out')+' · '+clip.track.title;
      name.className=clip.index%2?'mv-edit-b':'mv-edit-a';
      deck.append(name);
      const labels=sections(clip).map(s=>s.label);
      if(labels.length) deck.append('  '+labels.join(' · '));
      context.append(deck);
      const loop = currentLoop(clip,j,a.overlap_s);
      if(loop) loopInfo=' · '+(j?'incoming':'outgoing')+' loop from bar '+loop.bar+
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
    input();
  }
  picker.onchange=select;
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
    if (busy || !prompt.value.trim()) return;
    const disable=value=>{
      busy=send.disabled=prompt.disabled=picker.disabled=value;
      examples.inert=value;
    };
    disable(true);
    status.textContent='Submitting edit…';
    try {
      await edit({parentId:job.id,transition:Number(picker.value),prompt:prompt.value.trim()});
      status.textContent='Edit submitted.';
    } catch(error) { status.textContent=error.message; }
    finally { disable(false); }
  };
  select();
}
