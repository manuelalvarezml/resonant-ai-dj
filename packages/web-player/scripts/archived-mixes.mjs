// Read-only compatibility for web previews without the playlist renderer.
// A renderer-enabled preview already serves these routes itself.
import {readFile, readdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {serveAudio} from './mix-service.mjs';

const base = fileURLToPath(new URL('../../../output/playlist-mixes/',import.meta.url));
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export async function archivedMixes(req,res,members) {
  const {pathname} = new URL(req.url,'http://localhost');
  if (!['GET','HEAD'].includes(req.method) || !pathname.startsWith('/api/mixes')) return false;
  const send = (status,data) => {
    res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});
    res.end(JSON.stringify(data));
  };
  if (['cross-site','same-site'].includes(req.headers['sec-fetch-site'])) {
    send(403,{error:'Use the local Resonant app.'});
    return true;
  }
  async function completed(id) {
    if (!uuid.test(id)) return null;
    try {
      const job = JSON.parse(await readFile(base+id+'.json','utf8'));
      if (job.id!==id || job.status!=='complete' || !job.trackIds.every(t=>members.has(t))) return null;
      const {title, status, created, duration_s, warnings} = job;
      return {id,title,status,created,duration_s,available_s:duration_s,warnings};
    } catch { return null; }
  }
  if (pathname==='/api/mixes') {
    const files = await readdir(base).catch(()=>[]);
    const rows = await Promise.all(files.filter(f=>f.endsWith('.json')).map(f=>completed(f.slice(0,-5))));
    send(200,{mixes:rows.filter(Boolean).sort((a,b)=>b.created-a.created)});
    return true;
  }
  const match = pathname.match(/^\/api\/mixes\/([^/]+)\/(playback|audio\/mix\.m4a)$/);
  if (!match) return false;
  const job = await completed(match[1]);
  if (!job) send(404,{error:'Mix unavailable.'});
  else if (match[2]==='playback') send(200,{downloadUrl:'/api/mixes/'+job.id+'/audio/mix.m4a'});
  else {
    try { await serveAudio(req,res,base+job.id+'/mix.m4a','audio/mp4'); }
    catch { if (!res.headersSent) send(404,{error:'Mix unavailable.'}); else res.destroy(); }
  }
  return true;
}
