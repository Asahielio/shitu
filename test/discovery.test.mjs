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
