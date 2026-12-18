import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, isAbsolute, join } from 'node:path';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';

const marker = '.shitu-history';
const token = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const local = (path: string) => typeof path === 'string' && isAbsolute(path) && !/^[\\/]{2}/.test(path);
const indexDir = (home: string) => join(home,'.shitu-libraries');
const key = (root: string) => createHash('sha256').update(root).digest('hex') + '.json';

export async function atomicRecord(path: string, data: object) {
  const temp = path + '.' + randomUUID();
  try {
    await writeFile(temp,JSON.stringify(data),{flag:'wx',mode:0o600,flush:true});
    await rename(temp,path);
  } finally { await rm(temp,{force:true}); }
}

async function hide(path: string) {
  if (process.platform !== 'win32') return;
  const exe = join(process.env.SystemRoot || 'C:\\Windows','System32','attrib.exe');
  await promisify(execFile)(exe,['+H',path],{windowsHide:true,timeout:5000});
}

async function readId(root: string) {
  if (!local(root) || !(await lstat(root)).isDirectory() ||
      !(await lstat(join(root,marker))).isDirectory()) return;
  const path = join(root,marker,'library.id');
  const info = await lstat(path);
  if (!info.isFile() || info.size !== 36) return;
  const id = await readFile(path,'utf8');
  return token.test(id) ? id : undefined;
}

// Keep the lookup outside the installation and the disposable Electron profile.
// Each record is independent. A damaged record cannot erase the other locations.
export async function remember(home: string, root: string) {
  if (!local(root)) throw new Error('仅自动登记本机图库');
  const dir = indexDir(home);
  const history = join(root,marker);
  await mkdir(dir,{recursive:true,mode:0o700});
  if (!(await lstat(dir)).isDirectory() || !(await lstat(history)).isDirectory())
    throw new Error('自动查找目录无效');
  let id = await readId(root).catch(e => { if (e.code !== 'ENOENT') throw e; return null; });
  if (id === null) {
    id = randomUUID();
    await writeFile(join(history,'library.id'),id,{flag:'wx',mode:0o600,flush:true});
  }
  if (!id) throw new Error('图库标记损坏，请保留图库并独立备份');
  await atomicRecord(join(dir,key(root)),{root,id,time:Date.now()});
  await Promise.all([hide(dir),hide(history)]);
  return id;
}

export async function discover(home: string, pictures: string, search = false) {
  const dir = indexDir(home);
  const known: Array<{root:string,id:string,time:number}> = [];
  if (await lstat(dir).then(s=>s.isDirectory(),()=>false)) {
    for (const name of await readdir(dir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      try {
        const path = join(dir,name);
        const info = await lstat(path);
        if (!info.isFile() || info.size > 65536) continue;
        const item = JSON.parse(await readFile(path,'utf8'));
        if (local(item.root) && key(item.root) === name && token.test(item.id) && Number.isSafeInteger(item.time))
          known.push(item);
      } catch { /* Ignore one unreadable record. */ }
    }
  }
  known.sort((a,b)=>b.time-a.time);
  const found = new Map<string,{root:string,id:string,time:number}>();
  const visit = async (root:string, expected?:string) => {
    try {
      const id = await readId(root);
      if (!id || (expected && expected !== id)) return;
      const match = known.find(item=>item.id === id);
      if (!match || !(await lstat(join(root,'library.sqlite'))).isFile() ||
          !(await lstat(join(root,'objects'))).isDirectory()) return;
      const path = await realpath(root);
      if (await lstat(join(path,'shitu-backup.json')).catch(e=>{if (e.code!=='ENOENT') throw e;})) return;
      found.set(path,{root:path,id,time:match.time});
    } catch { /* Offline volumes stay registered for the next launch. */ }
  };
  for (const item of known) await visit(item.root,item.id);
  // Only inspect directory markers. Never traverse an entire disk or read unrelated images.
  if (known.length && (search || !found.has(known[0].root))) {
    const parents = new Set([pictures,...known.filter(r=>!found.has(r.root)).map(r=>dirname(r.root))]);
    for (const parent of parents) {
      if (!local(parent) || dirname(parent) === parent) continue;
      const children = await readdir(parent,{withFileTypes:true}).catch(()=>[]);
      for (const child of children.filter(c=>c.isDirectory() && !c.name.startsWith('.')).slice(0,500)) {
        const root = join(parent,child.name);
        if (!found.has(root)) await visit(root);
      }
    }
  }
  const items = [...found.values()].sort((a,b)=>b.time-a.time);
  const latest = items.filter(item=>item.id===known[0]?.id);
  return {items,preferred:latest.length===1 ? latest[0] : undefined,known:known.length};
}

export async function matches(root:string, id:string) {
  return token.test(id) && await readId(root).catch(()=>null) === id;
}
