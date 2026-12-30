import {versionName} from './mix-versions.js';

// A job's prompt is private. Load it on demand, never via a list or status poll.
export function mountPrompt(panel,{toggle,request,choose}) {
  panel.innerHTML=`<p data-prompt-label role="status"></p>
    <p data-prompt-text dir="auto"></p>
    <div data-prompt-actions hidden>
      <button type="button" data-tweak></button>
      <button type="button" data-copy>Copy prompt</button>
      <span data-source-notice></span>
    </div>`;
  const $=selector=>panel.querySelector(selector);
  const label=$('[data-prompt-label]');
  const text=$('[data-prompt-text]'), actions=$('[data-prompt-actions]');
  const copy=$('[data-copy]'), tweak=$('[data-tweak]'), notice=$('[data-source-notice]');
  let job, source, ticket=0;
  function available() {
    return source?.editable && (!source.expiresAt || source.expiresAt>Date.now()+900000);
  }
  function updateSource() {
    tweak.hidden=!available();
    tweak.textContent=source?'Tweak from '+versionName(source):'';
    notice.textContent=!source ? 'The previous version is no longer available.' :
      !available() ? 'The previous version is playback only.' : '';
  }
  function close() {
    ++ticket;
    toggle.setAttribute('aria-expanded','false');
    toggle.textContent='View prompt';
    panel.hidden=actions.hidden=true;
    text.textContent=label.textContent='';
  }
  toggle.onclick=async()=>{
    if (!panel.hidden) return close();
    const current=++ticket;
    toggle.setAttribute('aria-expanded','true');
    toggle.textContent='Hide prompt';
    panel.hidden=false;
    label.textContent='Loading prompt…';
    try {
      const data=await request('/api/mixes/'+encodeURIComponent(job.id)+'?view=prompt');
      if (current!==ticket) return;
      if (typeof data.prompt!=='string' || !data.prompt.trim()) throw Error();
      label.textContent=(data.original?'Original prompt':'Saved engine prompt · Original wording unavailable')+
        ' · Transition '+job.transition;
      text.textContent=data.prompt;
      updateSource();
      copy.textContent='Copy prompt';
      actions.hidden=false;
    } catch {
      if (current!==ticket) return;
      label.textContent='Could not load this prompt. Close and reopen to try again.';
    }
  };
  copy.onclick=async()=>{
    const current=ticket;
    try {
      await navigator.clipboard.writeText(text.textContent);
      if (current===ticket) copy.textContent='Copied';
    } catch {
      if (current!==ticket) return;
      const range=document.createRange();
      range.selectNodeContents(text);
      const selection=window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      copy.textContent='Text selected · Copy manually';
    }
  };
  tweak.onclick=()=>{
    if (!available()) return updateSource();
    choose(source.id,{parentId:source.id,transition:job.transition,prompt:text.textContent,
      from:versionName(job),base:versionName(source)});
  };
  return {
    update(next,versions) {
      job=next;
      source=versions.find(j=>j.id===job.parentId);
      toggle.hidden=!job.parentId || job.status!=='complete' || !!job.pendingEdit;
      if (toggle.hidden && !panel.hidden) close();
      else if (!actions.hidden) updateSource();
    },
    dispose:close
  };
}
