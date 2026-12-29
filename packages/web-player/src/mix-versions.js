// Keep immutable recordings separate. A shared title, track list or edit
// number is not an identity. Older recordings carry only their parent ID.
export function versionGroups(jobs, now=Date.now()) {
  const links=new Map();
  function root(id) {
    let key=id;
    while (links.has(key)) key=links.get(key);
    return key;
  }
  function link(id,ancestor) {
    if (!ancestor) return;
    const a=root(id), b=root(ancestor);
    if (a!==b) links.set(a,b);
  }
  for (const j of jobs) {
    link(j.id,j.parentId);
    link(j.id,j.rootId);
  }
  const groups=new Map();
  for (const job of jobs) {
    if (job.expiresAt!=null && job.expiresAt<=now) continue;
    const key=root(job.id);
    if (!groups.has(key)) groups.set(key,{key,items:[]});
    groups.get(key).items.push(job);
  }
  const recent=(a,b)=>(b.created??0)-(a.created??0) || (b.revision??0)-(a.revision??0);
  const result=[...groups.values()];
  for (const group of result) {
    group.items.sort(recent);
    group.versions=group.items.filter(j=>j.status==='complete');
  }
  return result.sort((a,b)=>recent(a.items[0],b.items[0]));
}

export function visibleVersion(group,{mixId,selected,editingParent}={}) {
  // Exact links remain addressable. An in-flight edit stays on its source.
  if (mixId) {
    const linked=group.items.find(j=>j.id===mixId);
    if (!linked) return null;
    if (!linked.parentId || linked.status==='complete') return linked;
    return group.versions.find(j=>j.id===linked.parentId) ?? linked;
  }
  return group.versions.find(j=>j.id===editingParent)
    ?? group.versions.find(j=>j.id===selected)
    ?? group.versions[0]
    ?? group.items.find(j=>!j.parentId || ['dispatching','preparing'].includes(j.status))
    ?? null;
}

export function versionName(job) {
  if (!job.parentId) return 'Original';
  const number=job.revision ?? job.title?.match(/ · Edit (\d+)$/)?.[1];
  return number ? 'Edit '+number : 'Edit';
}

const localTime=new Intl.DateTimeFormat(undefined,{
  month:'short',day:'numeric',hour:'numeric',minute:'2-digit'
});
export function timeLabel(ms) {
  return localTime.format(ms);
}

export function versionOption(job,latest) {
  return [versionName(job),latest?'Latest':'',job.transition?'Transition '+job.transition:'',
    job.created ? timeLabel(job.created*1000) : ''].filter(Boolean).join(' · ');
}
