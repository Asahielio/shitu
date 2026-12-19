import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rename,writeFile,rm,readdir,realpath,cp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Library} from '../app/library.js';
import {remember,discover,matches} from '../app/discovery.js';

async function fixture(t) {
  const home=await realpath(await mkdtemp(join(tmpdir(),'shitu-search-')));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:3}));
  const pictures=join(home,'Pictures');
  await mkdir(pictures);
  const create=async name=>{
    const root=join(pictures,name);
    await mkdir(root);
    await (await Library.open(root,true)).close();
    return root;
  };
  return {home,pictures,create,find:()=>discover(home,pictures,true)};
}

test('rediscover renamed library by marker, refuse substitution and ambiguous copies',async t=>{
  const {home,pictures,create,find}=await fixture(t);
  const source=await create('项目');
  const id=await remember(home,source);
  const moved=join(pictures,'移动后');
  await rename(source,moved);
  await create('项目');
  assert.ok(!await matches(source,id));
  assert.equal((await find()).preferred.root,moved);
  await cp(moved,join(pictures,'复制'),{recursive:true});
  assert.equal((await find()).preferred,undefined);
  assert.equal((await find()).items.length,2);
});

test('offline records survive and corrupt registration cannot remove other libraries',async t=>{
  const {home,create,find}=await fixture(t);
  const first=await create('第一库');
  await remember(home,first);
  const index=join(home,'.shitu-libraries');
  const record=(await readdir(index))[0];
  const second=await create('第二库');
  await remember(home,second);
  const unplugged=join(home,'离线');
  await rename(second,unplugged);
  assert.equal((await find()).preferred,undefined);
  assert.equal((await find()).items[0].root,first);
  await rename(unplugged,second);
  await writeFile(join(index,record),'{');
  assert.equal((await find()).preferred.root,second);
});

test('index-free volume scan discovers live libraries and backup sets without traversing links',async t=>{
  const {home,create}=await fixture(t);
  const {scanLibraries}=await import('../app/discovery.js');
  const root=await create('旅行');
  await remember(home,root);
  const live=await Library.open(root);
  const target=await live.configureExternal(home);
  await live.backup(home);
  await live.close();
  await rm(join(home,'.shitu-libraries'),{recursive:true});
  const {found}=await scanLibraries([home]);
  assert.deepEqual(found.map(f=>f.root).sort(),[root,target.root].sort());
  assert.equal(found.find(f=>f.backup).id,target.token);
  assert.equal((await scanLibraries([home],()=>true)).found.length,0);
});

test('external backup survives offline drive, replacement volume, retry and complete source loss',async t=>{
  const {home,create}=await fixture(t);
  const root=await create('资料');
  const lib=await Library.open(root);
  const file=join(home,'素材.png');
  await writeFile(file,'initial');
  await lib.import([file],null,()=>{},()=>false);
  await assert.rejects(lib.configureExternal(root));
  const target=await lib.configureExternal(home);
  lib.external=target;
  await lib.syncExternal(true);
  assert.equal(lib.externalError,'');
  const first=lib.externalPoint;
  await rename(target.root,target.root+'-offline');
  await writeFile(file,'new');
  const parent=lib.collection('项目'),child=lib.collection('封面',parent);
  await lib.import([file],child,()=>{},()=>false);
  const before=lib.list().map(a=>a.id);
  const custom=before.toReversed();
  lib.reorder({},before,custom);
  await lib.protect();
  assert.ok(lib.externalError);
  assert.equal(lib.protectionError,'');
  await mkdir(target.root);
  await writeFile(join(target.root,'.shitu-target'),'wrong');
  await lib.syncExternal();
  assert.ok(lib.externalError);
  assert.deepEqual(await readdir(target.root),['.shitu-target']);
  await rename(target.root,target.root+'-wrong');
  await rename(target.root+'-offline',target.root);
  await lib.syncExternal();
  assert.equal(lib.externalError,'');
  assert.notEqual(lib.externalPoint,first);
  const point=lib.externalPoint;
  await lib.close();
  await rm(root,{recursive:true});
  await rm(file);
  const dest=join(home,'恢复');await mkdir(dest);
  const restored=await Library.open(await Library.restore(join(target.root,'.shitu-history',point),dest));
  try {
    assert.deepEqual(await restored.audit(),{checked:2,bad:0});
    assert.deepEqual(restored.list({sort:'custom'}).map(a=>a.id),custom);
    assert.equal(restored.folder(child).parent,parent);
    assert.equal(restored.list({collection:parent,descendants:true}).length,1);
    assert.equal(restored.list({inbox:true}).length,1);
  } finally {await restored.close();}
});

test('Windows hosted runner: enumerate local disks and recover on a second drive', {
  skip:process.platform!=='win32'||process.env.RUNNER_ENVIRONMENT!=='github-hosted'
},async t=>{
  const {localRoots,scanLibraries}=await import('../app/discovery.js');
  const {home,create}=await fixture(t);
  const roots=await localRoots(home);
  const {parse}=await import('node:path');
  const disk=parse(home).root.toLowerCase();
  assert.ok(roots.some(r=>r.toLowerCase()===disk));
  const candidate=[process.env.LOCALAPPDATA,process.env.RUNNER_TEMP,process.cwd()]
    .find(r=>r && parse(r).root.toLowerCase()!==disk);
  if(!candidate)return t.skip('Single writable volume');
  const other=await realpath(await mkdtemp(join(candidate,'shitu-test-')));
  t.after(()=>rm(other,{recursive:true,force:true,maxRetries:3}));
  const root=await create('跨盘');
  const lib=await Library.open(root);
  try {
    const parent=join(other,'备份');
    await mkdir(parent);
    lib.external=await lib.configureExternal(parent);
    const file=join(home,'原图.png');
    await writeFile(file,'cross-volume');
    const top=lib.collection('品牌'),sub=lib.collection('图标',top);
    await lib.import([file],sub,()=>{},()=>false);
    assert.equal(lib.externalError,'');
    const {found}=await scanLibraries([other]);
    assert.equal(found[0].root,lib.external.root);
    const dest=join(home,'还原');await mkdir(dest);
    const source=join(found[0].root,'.shitu-history',lib.externalPoint);
    const copy=await Library.open(await Library.restore(source,dest));
    try {
      assert.equal(copy.folder(sub).parent,top);
      assert.equal(copy.list({collection:top,descendants:true}).length,1);
      assert.equal(copy.list({inbox:true}).length,0);
      assert.deepEqual(await copy.audit(),{checked:1,bad:0});
    }finally{await copy.close();}
    console.log('Verified backup volumes',disk,parse(other).root);
  }finally{await lib.close();}
});
