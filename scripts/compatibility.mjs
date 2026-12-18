// Only use with the reviewed previous release in an isolated test checkout.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Library, digest } from '../app/library.js';

const {Library: Previous} = await import(pathToFileURL(resolve(process.argv[2],'app','library.js')));
const base = await mkdtemp(join(tmpdir(),'shitu-upgrade-'));
try {
  const path = join(base,'旧库');
  const files = join(base,'测试图片');
  await mkdir(path); await mkdir(files);
  for(let i=0;i<250;i++) await writeFile(join(files,i+'.bin'), Buffer.alloc(65536,i));
  const prior = await Previous.open(path,true);
  const group = prior.collection('素材');
  assert.equal((await prior.import([files],group,()=>{},()=>false)).added,250);
  const ids = prior.list().map(a=>a.id);
  prior.edit(ids,{note:'保留备注',addTags:['升级']});
  prior.edit(ids.slice(0,10),{trash:true});
  const backup=await prior.backup(base);
  await prior.close();
  await rm(files,{recursive:true});
  const destination=join(base,'迁移');
  await mkdir(destination);
  for(const root of [path,await Library.restore(backup,destination)]) {
    for(let round=0;round<3;round++) {
      const lib=await Library.open(root);
      try {
        assert.equal(lib.list({collection:group,query:'升级'}).length,240);
        assert.equal(lib.list({trash:true}).length,10);
        assert.equal(lib.asset(ids[0]).note,'保留备注');
        assert.deepEqual(await lib.audit(),{checked:250,bad:0});
        assert.equal(lib.protectionError,'');
        for(const id of ids) {
          const {hash}=lib.asset(id);
          assert.equal(await digest(lib.historyObject(hash)),hash);
        }
      } finally {await lib.close();}
    }
  }
  console.log('250 个文件、旧库与旧备份、三次重开、标签分组及回收站校验通过');
} finally {await rm(base,{recursive:true,force:true});}
