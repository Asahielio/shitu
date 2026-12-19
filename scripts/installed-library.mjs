import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digest,Library } from '../app/library.js';

const path = process.env.TEST_LIBRARY;
const profile = join(process.env.SHITU_SMOKE_PROFILE,'last-library.json');
const icon = new URL('../src/icon.png',import.meta.url);
const seed = process.argv[2] === 'seed';
if (!seed) assert.equal(JSON.parse(await readFile(profile,'utf8')).path,path);
const {Library:Version} = seed ? await import('../previous/app/library.js') : {Library};
const lib = await Version.open(path,seed);
try {
  if (seed) {
    const group = lib.collection('参考');
    const {fileURLToPath} = await import('node:url');
    assert.equal((await lib.import([fileURLToPath(icon)],group,()=>{},()=>false)).added,1);
    lib.edit([lib.list()[0].id],{note:'保留',addTags:['靛蓝']});
    await writeFile(profile,JSON.stringify({path}));
  }
  const [asset]=lib.list({query:'靛蓝',collection:lib.navigation().collections.find(c=>c.name==='参考').id});
  assert.equal(asset.note,'保留');
  assert.equal(await digest(lib.object(asset.hash)),await digest(icon));
  if (!seed) {
    assert.deepEqual(await lib.audit(),{checked:1,bad:0});
    assert.equal(lib.protectionError,'');
  }
} finally {await lib.close();}
