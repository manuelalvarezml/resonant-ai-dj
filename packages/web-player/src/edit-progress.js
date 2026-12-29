// The worker has one render slot. Keep a single status reader for this session
// even when the user leaves the mix view or the tab sleeps.
const stages = {
  queued:'Waiting for the mix engine…', starting:'Starting the edit…',
  interpreting:'Interpreting your request…', preparing:'Preparing the transition…',
  rendering:'Rendering transition audio…', stitching:'Stitching the mix…',
  verifying:'Verifying your mix…', saving:'Saving the new version…'
};

export function editing(job) {
  return !!job?.parentId && ['submitting','dispatching','preparing'].includes(job.status);
}

export function editLabel(job) {
  if (job.reconnecting) return 'Reconnecting to the edit…';
  if (job.status==='submitting') return 'Submitting your edit…';
  if (job.status==='dispatching') return stages.queued;
  return stages[job.editStage] ?? 'Editing the transition…';
}

// Intersection of one original overlap and the visible waveform window.
// All values use mix seconds. Leave other sections completely unmarked.
export function visibleOverlap(join, start, span) {
  if (!join || span<=0) return null;
  const left=Math.max(join.start,start), right=Math.min(join.end,start+span);
  return right>left ? {left:(left-start)/span,width:(right-left)/span} : null;
}

export function editProgress({request, submit, sessionKey, page=document, win=window}) {
  let job=null, timer, version=0, watching=false;
  const listeners=new Set();
  function publish(next) {
    // Store only opaque IDs and the one-based target. A reload only reads
    // status and never repeats a prompt, even after a lost connection.
    if (sessionKey && job?.id!==next?.id && editing(next) && next.id) {
      const {id,parentId,transition}=next;
      try { win.sessionStorage.setItem(sessionKey,JSON.stringify({id,parentId,transition})); } catch {}
    } else if (sessionKey && !editing(next)) {
      try { win.sessionStorage.removeItem(sessionKey); } catch {}
    }
    job=next;
    const busy=editing(job);
    if (busy!==watching) {
      watching=busy;
      const method=busy?'addEventListener':'removeEventListener';
      page[method]('visibilitychange',wake);
      win[method]('pageshow',wake);
      win[method]('focus',wake);
      page.documentElement.toggleAttribute('data-editing-mix',busy);
    }
    listeners.forEach(listener=>listener(job));
  }
  function schedule(delay) {
    clearTimeout(timer);
    if (editing(job) && job.id) timer=setTimeout(poll,delay);
  }
  function wake() {
    if (!page.hidden) schedule(0);
  }
  async function poll() {
    if (!editing(job) || !job.id) return;
    const ticket=++version;
    let next;
    try {
      next=await request('/api/mixes/'+encodeURIComponent(job.id));
    } catch(error) {
      if (ticket!==version) return;
      if ([401,403,404].includes(error.status)) {
        publish({...job,status:'failed',error:error.message});
        return;
      }
      if (!job.reconnecting) publish({...job,reconnecting:true});
      schedule(4000);
      return;
    }
    if (ticket!==version) return;
    if (job.reconnecting || job.editStage!==next.editStage || job.status!==next.status) publish(next);
    schedule(page.hidden ? 4000 : 850);
  }
  function track(next) {
    ++version;
    clearTimeout(timer);
    publish(next);
    schedule(0);
  }
  if (sessionKey) {
    let saved;
    try { saved=JSON.parse(win.sessionStorage.getItem(sessionKey)); } catch {}
    if (typeof saved?.id==='string' && typeof saved.parentId==='string' &&
        Number.isInteger(saved.transition) && saved.transition>=1 && saved.transition<=9) {
      track({...saved,status:'preparing',reconnecting:true});
    }
  }
  return {
    get job() { return job; },
    subscribe(listener) {
      listeners.add(listener);
      return ()=>listeners.delete(listener);
    },
    resume(next) {
      if (editing(next) && !editing(job) && job?.id!==next.id) track(next);
    },
    async start(input) {
      if (editing(job)) throw Error('An edit is already in progress.');
      const {parentId,transition}=input;
      publish({parentId,transition,status:'submitting'});
      let next;
      try { next=await submit(input); }
      catch(error) { publish(null); throw error; }
      track(next);
    },
    async cancel() {
      if (!editing(job) || !job.id) return;
      const id=job.id;
      const result=await request('/api/mixes/'+encodeURIComponent(id)+'/cancel',{});
      if (job?.id===id && editing(job)) track(result);
    }
  };
}
