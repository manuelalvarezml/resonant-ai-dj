import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

const project = fileURLToPath(new URL('../../..', import.meta.url));
const cache = new Map();

export async function serveMixTimeline(req, res, members) {
  const url = new URL(req.url, 'http://localhost');
  const match = url.pathname.match(/^\/api\/mixes\/([a-f0-9-]{36})$/);
  if (req.method !== 'GET' || !match || url.searchParams.get('view') !== 'timeline') return false;
  res.setHeader('Content-Type','application/json');
  res.setHeader('Cache-Control','no-store');
  try {
    if (['cross-site','same-site'].includes(req.headers['sec-fetch-site'])) throw Error();
    const id = match[1];
    const job = JSON.parse(await readFile(project+'/output/playlist-mixes/'+id+'.json','utf8'));
    if (id !== job.id || !['playable','verifying','complete'].includes(job.status) ||
        !job.trackIds.every(track => members.has(track))) throw Error();
    const key = [id, job.status, job.duration_s].join('/');
    if (!cache.has(key)) {
      const result = new Promise((resolve,reject) => {
        const child = execFile(project+'/.venv/bin/python', ['packages/web-player/scripts/mix-timeline.py'],
          {cwd:project, timeout:10000}, (error,stdout) => error ? reject(error) : resolve(stdout));
        child.stdin.on('error',reject);
        child.stdin.end(JSON.stringify(job));
      });
      if (cache.size >= 20) cache.delete(cache.keys().next().value);
      cache.set(key,result);
      result.catch(() => cache.delete(key));
    }
    res.end(await cache.get(key));
  } catch {
    res.writeHead(404);
    res.end(JSON.stringify({error:'Timing unavailable for this mix.'}));
  }
  return true;
}
