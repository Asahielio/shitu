import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Library, digest, exportName } from '../app/library.js';

const sample = new URL('../src/icon.png', import.meta.url);
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), '拾图-test-'));
  const make = async name => { const path = join(root, name); await mkdir(path); return path; };
  const path = await make('素材库');
  let library = await Library.open(path, true);
  t.after(async () => {
    if (library?.db.isOpen) await library.close();
    await rm(root,{ recursive:true, force:true, maxRetries:3 });
  });
  return { root, path, make, get library() { return library; },
    async reopen() { await library.close(); library = await Library.open(path); return library; } };
}
const importPaths = (library, paths, collection = null) => library.import(paths, collection, () => {}, () => false);

test('persistent import, duplicate routing, multi-collection, Chinese search, undo and exact export', async t => {
  const f = await fixture(t);
  const source = await f.make('输入');
  const other = await f.make('另一个目录');
  const a = join(source, '山海 logo.png');
  const b = join(source, '公众号 同内容.png');
  const c = join(other, '山海 logo.png');
  await copyFile(sample, a); await copyFile(sample, b); await writeFile(c, 'different');
  const first = f.library.collection('参考');
  const second = f.library.collection('项目');
  assert.equal((await importPaths(f.library, [a], first)).added, 1);
  assert.equal((await importPaths(f.library, [b, c], second)).duplicate, 1);
  assert.equal(f.library.list({ collection: first }).length, 1);
  assert.equal(f.library.list({ collection: second }).length, 2);
  const id = f.library.list({ collection: first })[0].id;
  f.library.edit([id], { note: '蓝色包装', addTags: ['春季', 'Logo', 'logo'] });
  assert.equal(f.library.list({ query: '蓝色 LOGO' })[0].id, id);
  assert.deepEqual(f.library.list({ query: '春季' })[0].tags, ['Logo', '春季']);
  f.library.edit([id], { unlink: first, removeTags: ['LOGO'] });
  assert.equal(f.library.list({ collection: first }).length, 0);
  assert.ok(f.library.undo());
  assert.equal(f.library.list({ collection: first }).length, 1);
  f.library.edit([id], { trash: true });
  assert.equal((await importPaths(f.library, [a])).trashed, 1);
  assert.equal(f.library.list({ trash: true }).length, 1);
  f.library.edit([id], { trash: false });
  await f.reopen();
  const dest = await f.make('导出');
  const outputs = await f.library.export(f.library.list().map(a => a.id), dest);
  assert.equal(new Set(outputs.map(path => basename(path))).size, 2);
  assert.deepEqual(new Set(await Promise.all(outputs.map(digest))), new Set(await Promise.all([a,c].map(digest))));
});

test('exclusive writers and interruption recovery across all persisted phases', async t => {
  const f = await fixture(t);
  await assert.rejects(Library.open(f.path), /使用/);
  const copying = '00000000-0000-4000-8000-000000000001';
  const ready = '00000000-0000-4000-8000-000000000002';
  const moved = '00000000-0000-4000-8000-000000000003';
  const db = f.library.db;
  const staging = join(f.path, 'staging');
  await writeFile(join(staging, copying), 'partial');
  await copyFile(sample, join(staging, ready));
  const hash = await digest(join(staging, ready));
  const bytes = (await readFile(sample)).length;
  db.prepare('INSERT INTO job(id,name,phase) VALUES(?,?,?)').run(copying, '一半.png', 'copying');
  db.prepare('INSERT INTO job(id,name,phase,hash,bytes) VALUES(?,?,?,?,?)').run(ready, '尚未移动.png', 'ready', hash, bytes);
  await writeFile(join(staging, moved), 'moved');
  const movedHash = await digest(join(staging, moved));
  db.prepare('INSERT INTO job(id,name,phase,hash,bytes) VALUES(?,?,?,?,?)').run(moved, '已经移动.txt', 'ready', movedHash, 5);
  await f.library.place({id:moved,hash:movedHash,bytes:5});
  const recovered = await f.reopen();
  assert.equal(recovered.list().length, 2);
  assert.equal(recovered.db.prepare('SELECT phase FROM job WHERE id=?').get(copying).phase, 'failed');
  assert.deepEqual(await readdir(staging), []);
  assert.equal((await f.reopen()).list().length, 2);
});

test('backup roundtrip checks metadata and refuses tampered originals', async t => {
  const f = await fixture(t);
  const source = join(f.root, '透明.png');
  await copyFile(sample, source);
  const group = f.library.collection('收藏夹');
  await importPaths(f.library, [source], group);
  const asset = f.library.list()[0];
  f.library.edit([asset.id], { note: '原件备注', addTags: ['透明'] });
  const backup = await f.library.backup(await f.make('备份'));
  const path = await Library.restore(backup, await f.make('恢复'));
  const recovered = await Library.open(path);
  try {
    assert.equal(recovered.list({ collection: group, query: '透明 原件' })[0].id, asset.id);
    assert.equal(await digest(recovered.object(asset.hash)), await digest(source));
  } finally { await recovered.close(); }
  await writeFile(join(backup, 'objects', asset.hash.slice(0,2), asset.hash), 'modified');
  await assert.rejects(Library.restore(backup, await f.make('损坏样本')), /校验失败/);
});

test('version 1 opens through a real migration and snapshots the original database', async t => {
  const f = await fixture(t);
  const original = join(f.root, '旧版.png');
  await copyFile(sample, original);
  await importPaths(f.library, [original]);
  f.library.db.exec(`DROP TABLE collection; DROP INDEX by_group;
    CREATE TABLE collection (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
    ALTER TABLE asset DROP COLUMN source_mtime; PRAGMA user_version=1;`);
  await f.reopen();
  assert.equal(f.library.db.prepare('PRAGMA user_version').get().user_version, 3);
  assert.equal(f.library.list()[0].name, '旧版.png');
  const snap = (await readdir(f.path)).find(a => a.startsWith('升级前备份-'));
  const old = new DatabaseSync(join(f.path, snap, "before-v3.sqlite"), { readOnly: true });
  try { assert.equal(old.prepare('PRAGMA user_version').get().user_version, 1); } finally { old.close(); }
});

test('portable names, missing source and safe cancelled batch', async t => {
  const f = await fixture(t);
  assert.equal(exportName('CON.png'), '_CON.png');
  assert.equal(exportName('中文:图.png'), '中文_图.png');
  assert.equal(exportName('COM¹.txt'), '_COM¹.txt');
  const source = join(f.root, 'orig.png');
  await copyFile(sample, source);
  const result = await importPaths(f.library, [join(f.root, 'missing'), source]);
  assert.equal(result.failures.length, 1);
  assert.equal(result.added, 1);
  assert.equal((await f.library.import([source], null, () => {}, () => true)).cancelled, true);
  assert.equal(f.library.list().length, 1);
});

test('bad recovery inputs are isolated, healthy assets export, and repair requires an exact original', async t => {
  const f = await fixture(t);
  const good = join(f.root,'known.txt');
  const other = join(f.root,'healthy.txt');
  await writeFile(good,'abc'); await writeFile(other,'healthy');
  await importPaths(f.library,[good, other]);
  const hash = await digest(good);
  await writeFile(f.library.object(hash),'bad');
  assert.equal((await importPaths(f.library,[good])).failures.length,1);
  const cases = [
    ['10000000-0000-4000-8000-000000000001', 'aaa', 'bbb'],
    ['10000000-0000-4000-8000-000000000002', 'cccc', 'c'],
    ['10000000-0000-4000-8000-000000000003', 'dddd', undefined],
  ];
  for (const [id, expected, actual] of cases) {
    const file = join(f.root,id);
    await writeFile(file,expected);
    f.library.db.prepare("INSERT INTO job VALUES(?,?,NULL,'ready',?,?,NULL)")
      .run(id,id,await digest(file),expected.length);
    if (actual !== undefined) await writeFile(join(f.path,'staging',id),actual);
  }
  await f.reopen();
  assert.equal(f.library.issues().length,4);
  assert.equal(f.library.list().length,2);
  const out = await f.make('out');
  const healthy = f.library.list({query:'healthy'})[0];
  const [exported] = await f.library.export([healthy.id],out);
  assert.equal(await digest(exported),await digest(other));
  const damaged=f.library.list({query:'known'})[0];
  await assert.rejects(f.library.export([damaged.id],out),/校验失败/);
  const task=f.library.issues().find(a=>a.hash===hash);
  await assert.rejects(f.library.repair(task.id,other),/原件不同/);
  await f.library.repair(task.id,good);
  const [repaired]=await f.library.export([damaged.id],out);
  assert.equal(await digest(repaired),hash);
  assert.equal(f.library.issues().length,3);
  assert.ok((await readdir(join(f.path,'staging'))).some(x=>x.startsWith('damaged-')));
});

test('undo leaves later imports intact; parent paths skip the library and renamed exports retain type', async t => {
  const f = await fixture(t);
  const path=join(f.root,'cover.png');
  await writeFile(path,'sample');
  assert.equal((await importPaths(f.library,[f.root])).added,1);
  assert.equal(f.library.list()[0].original,'cover.png');
  const collection=f.library.collection('later');
  const asset=f.library.list()[0];
  f.library.edit([asset.id],{note:'temporary'});
  await importPaths(f.library,[path],collection);
  f.library.undo();
  assert.equal(f.library.list({collection})[0].note,'');
  f.library.edit([asset.id],{name:'封面'});
  const out=await f.make('out');
  const [a]=await f.library.export([asset.id],out);
  const [b]=await f.library.export([asset.id],out);
  assert.deepEqual([basename(a),basename(b)],['封面.png','封面 (2).png']);
  f.library.db.prepare('UPDATE asset SET added=?').run(Date.parse('2026-12-02T02:00:00+08:00'));
  assert.equal(f.library.list({since:Date.parse('2026-12-02T00:00:00+08:00')}).length,1);
  assert.equal(f.library.list({since:Date.parse('2026-12-03T00:00:00+08:00')}).length,0);
});

test('OS releases writer after SIGKILL, while ambiguously truncated legacy locks require confirmation', async t => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const root=await mkdtemp(join(tmpdir(),'shitu-lock-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const initial=await Library.open(root,true);
  await initial.close();
  const entry=new URL('../app/library.js',import.meta.url).href;
  const code=`import { Library } from ${JSON.stringify(entry)};
    const hold=await Library.open(process.argv[1]);process.send('ready');setInterval(()=>{},1000);`;
  const child=spawn(process.execPath,['--input-type=module','-e',code,root],{stdio:['ignore','ignore','inherit','ipc']});
  t.after(()=>child.kill('SIGKILL'));
  await once(child,'message');
  await assert.rejects(Library.open(root),/正在使用/);
  const exited=once(child,'exit');
  child.kill('SIGKILL');await exited;
  const reopened=await Library.open(root);await reopened.close();
  for (const content of ['','{"pid":']) {
    const legacy=join(root,'.shitu-write.lock');
    await writeFile(legacy,content);
    await assert.rejects(Library.open(root),/可能仍在使用，请退出旧版拾图后重新打开/);
    assert.equal(await readFile(legacy,'utf8'),content);
    const recovered=await Library.open(root,false,async()=>true);
    await recovered.close();
  }
});

test('permanent deletion is trash-only and removes original bytes and relationships', async t => {
  const f = await fixture(t);
  const live = join(f.root,'live.txt');
  const bin = join(f.root,'trash.txt');
  await writeFile(live,'active');
  await writeFile(bin,'trashed');
  const group = f.library.collection('归类');
  await importPaths(f.library,[live,bin],group);
  const [active] = f.library.list({ query:'live' });
  const [trashed] = f.library.list({ query:'trash' });
  f.library.edit([trashed.id],{ trash:true, addTags:['标记'] });
  await assert.rejects(f.library.purge([trashed.id,active.id]),/回收站/);
  assert.equal(f.library.list({ trash:true }).length,1);
  assert.deepEqual(await f.library.purge([trashed.id,trashed.id]),{removed:1,pending:0});
  await assert.rejects(readFile(f.library.object(trashed.hash)),{code:'ENOENT'});
  assert.equal(await readFile(f.library.object(active.hash),'utf8'),'active');
  assert.equal(f.library.list({trash:true}).length,0);
  assert.equal(f.library.navigation().tags.length,0);
  assert.equal(f.library.undo(),false);
  assert.equal((await importPaths(f.library,[bin])).added,1);
});

test('opening a library retries interrupted deletion while preserving a newly imported reference', async t => {
  const f = await fixture(t);
  const source=join(f.root,'素材.txt');
  await writeFile(source,'asset content');
  await importPaths(f.library,[source]);
  const [asset] = f.library.list();
  const placeholder=f.library.object(asset.hash);
  f.library.db.prepare("INSERT INTO job(id,name,phase,hash) VALUES('pending','旧任务','purge-object',?)").run(asset.hash);
  await f.reopen();
  assert.equal(await readFile(placeholder,'utf8'),'asset content');
  f.library.db.prepare('DELETE FROM asset WHERE id=?').run(asset.id);
  f.library.db.prepare("INSERT INTO job(id,name,phase,hash) VALUES('pending','旧任务','purge-object',?)").run(asset.hash);
  await f.reopen();
  await assert.rejects(readFile(placeholder),{code:'ENOENT'});
  assert.equal(f.library.db.prepare("SELECT count(*) AS count FROM job WHERE phase='purge-object'").get().count,0);
});

test('group moves keep other memberships and undo respects existing destination', async t => {
  const {library, root} = await fixture(t);
  const a=library.collection('甲'), b=library.collection('乙'), c=library.collection('丙');
  const one=join(root,'one.png'), two=join(root,'two.png');
  await copyFile(sample,one);await writeFile(two,'second');
  await importPaths(library,[one,two],a);
  await importPaths(library,[one],b);
  await importPaths(library,[two],c);
  const counts=()=>[a,b,c].map(id=>library.navigation().collections.find(g=>g.id===id).total);
  const ids=library.list().map(item=>item.id);
  assert.deepEqual(counts(),[2,1,1]);
  library.edit(ids,{collection:b,unlink:a});
  assert.deepEqual(counts(),[0,2,1]);
  assert.equal(library.list().length,2);
  library.undo();
  assert.deepEqual(counts(),[2,1,1]);
  assert.throws(()=>library.edit(ids,{collection:'missing',unlink:a}));
  assert.deepEqual(counts(),[2,1,1]);
});

test('auto-protection on create/import, bit rot and missing bytes, verified repair without source', async t => {
  const f = await fixture(t);
  const lib = f.library;
  assert.equal((await Library.points(f.path)).length,1);
  const input = join(f.root,'收藏.png');
  await copyFile(sample,input);
  await importPaths(lib,[input]);
  await rm(input);
  const {hash} = lib.list()[0];
  assert.equal(await digest(lib.historyObject(hash)),hash);
  const damaged = await readFile(lib.object(hash));
  damaged[20] ^= 1;
  await writeFile(lib.object(hash),damaged);
  assert.deepEqual(await lib.audit(),{checked:1,bad:1});
  assert.ok(lib.protectionError);
  assert.equal(await digest(lib.historyObject(hash)),hash);
  await lib.recoverOriginal(lib.issues()[0].id);
  assert.equal(await digest(lib.object(hash)),hash);
  await rm(lib.object(hash));
  assert.equal((await lib.audit()).bad,1);
  await lib.recoverOriginal(lib.issues()[0].id);
  assert.equal(await digest(lib.object(hash)),hash);
  assert.equal(lib.issues().length,0);
  assert.equal(lib.protectionError,'');
});

test('destroyed live database: recover tags, group and bytes to separate directory without opening damaged source', async t => {
  const f = await fixture(t);
  const lib = f.library;
  const input = join(f.root,'作品.png');
  await copyFile(sample,input);
  const group = lib.collection('作品集');
  await importPaths(lib,[input],group);
  const {id, hash} = lib.list()[0];
  lib.edit([id],{addTags:['青色'], note:'原始注释'});
  await lib.close();
  const db = join(f.path,'library.sqlite');
  await writeFile(db,'broken database contents');
  await assert.rejects(Library.open(f.path));
  const point = join(f.path,'.shitu-history',(await Library.points(f.path))[0]);
  await assert.rejects(Library.open(point),/备份/);
  const target = await Library.restore(point,await f.make('新目录'));
  const restored = await Library.open(target);
  try {
    assert.equal(restored.list({query:'青色',collection:group})[0].note,'原始注释');
    assert.equal(await digest(restored.object(hash)),hash);
    assert.equal(await readFile(db,'utf8'),'broken database contents');
  } finally { await restored.close(); }
});

test('bad backup cannot be opened or restored, failed checkpoint blocks purge, external backup still usable', async t => {
  const f = await fixture(t);
  const input = join(f.root,'图片.png');
  await copyFile(sample,input);
  const lib = f.library;
  await importPaths(lib,[input]);
  const {id,hash}=lib.list()[0];
  lib.edit([id],{trash:true});
  await lib.protect();
  const dir = join(f.path,'.shitu-history',lib.lastPoint);
  await writeFile(lib.historyObject(hash),'invalid');
  await assert.rejects(lib.purge([id]),/停止删除/);
  assert.equal(await digest(lib.object(hash)),hash);
  const dest = await f.make('恢复');
  await assert.rejects(Library.restore(dir,dest),/校验失败/);
  assert.deepEqual(await readdir(dest),[]);
  const external = await lib.backup(await f.make('外部'));
  await assert.rejects(Library.open(external),/备份/);
  await assert.rejects(lib.backup(f.path),/之外/);
  await assert.rejects(Library.open(await f.make('外部/'+basename(external)+'/子目录'),true));
  const recovered = await Library.open(await Library.restore(external,dest));
  try { assert.equal(recovered.list({trash:true})[0].hash,hash); } finally { await recovered.close(); }
});

test('20-step undo, restore after purge, bounded rotation and no churn on idle reopen',async t=>{
  const f=await fixture(t);
  const input=join(f.root,'作品.png');
  await copyFile(sample,input);
  const lib=f.library;
  await importPaths(lib,[input]);
  const {id,hash}=lib.list()[0];
  for (let i=1;i<=23;i++) {
    lib.edit([id],{note:'步骤'+i});
    await lib.protect();
    assert.equal(lib.protectionError,'');
  }
  assert.equal((await Library.points(f.path)).length,20);
  for(let i=0;i<20;i++) assert.ok(lib.undo());
  assert.equal(lib.undo(),false);
  assert.equal(lib.asset(id).note,'步骤3');
  lib.edit([id],{trash:true});
  await lib.purge([id]);
  const points=await Library.points(f.path);
  const recovered=await Library.open(await Library.restore(join(f.path,'.shitu-history',points[1]),await f.make('还原')));
  try {
    assert.equal(await digest(recovered.object(hash)),hash);
    assert.equal(recovered.list({trash:true})[0].note,'步骤3');
  } finally { await recovered.close(); }
  await f.reopen();
  assert.deepEqual(await Library.points(f.path),points);
});

test('backup directory unavailable, retry preserves successful import and prior checkpoint',async t=>{
  const {rename} = await import('node:fs/promises');
  const f=await fixture(t);
  const lib=f.library;
  const input=join(f.root,'图片.png');
  await copyFile(sample,input);
  const folder=join(f.path,'.shitu-history');
  await rename(folder,folder+'-offline');
  await writeFile(folder,'occupied');
  assert.equal((await importPaths(lib,[input])).added,1);
  assert.ok(lib.protectionError);
  assert.equal(await digest(lib.object(lib.list()[0].hash)),await digest(input));
  assert.equal(await readFile(folder,'utf8'),'occupied');
  await rm(folder); await rename(folder+'-offline',folder);
  await lib.audit();
  assert.equal(lib.protectionError,'');
  assert.equal((await Library.points(f.path)).length,2);
});

test('out of space during backup retains the imported object and the previous snapshot',async t=>{
  const f=await fixture(t);
  const lib=f.library;
  const path=join(f.root,'测试.png');
  await copyFile(sample,path);
  const first=lib.lastPoint;
  const fault=t.mock.method(lib,'saveObject',async()=>{throw Object.assign(new Error('injected'),{code:'ENOSPC'});});
  assert.equal((await importPaths(lib,[path])).added,1);
  assert.match(lib.protectionError,/空间不足/);
  assert.deepEqual(await Library.points(f.path),[first]);
  const hash=await digest(path);
  assert.equal(await digest(lib.object(hash)),hash);
  fault.mock.restore();
  await lib.protect(true);
  assert.equal(await digest(lib.historyObject(hash)),hash);
  assert.equal(lib.protectionError,'');
});

test('abrupt process death before placement and before registration leaves exactly one complete record',async t=>{
  const {spawn}=await import('node:child_process');
  const {once}=await import('node:events');
  const root=await mkdtemp(join(tmpdir(),'shitu-interrupt-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const path=join(root,'收藏'), src=join(root,'原件.png');
  await mkdir(path);
  const initial=await Library.open(path,true);
  await initial.close();
  const entry=new URL('../app/library.js',import.meta.url).href;
  for (const phase of ['place','finish']) {
    await writeFile(src,Buffer.alloc(1024*1024,phase==='place'?3:4));
    const hash=await digest(src);
    const script=`import {Library} from ${JSON.stringify(entry)};
      const lib=await Library.open(process.argv[1]);
      lib.${phase}=()=>{process.exit(71)};
      await lib.import([process.argv[2]],null,()=>{},()=>false)`;
    const child=spawn(process.execPath,['--input-type=module','-e',script,path,src],{stdio:['ignore','ignore','inherit']});
    assert.equal((await once(child,'exit'))[0],71);
    const lib=await Library.open(path);
    try {
      assert.equal(await digest(lib.object(hash)),hash);
      assert.equal(await digest(lib.historyObject(hash)),hash);
      assert.equal(lib.issues().length,0);
      assert.equal(lib.list().filter(r=>r.hash===hash).length,1);
    } finally {await lib.close();}
  }
});
