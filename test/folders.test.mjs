import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile,readdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Library,digest} from '../app/library.js';

async function fixture(t) {
  const base=await mkdtemp(join(tmpdir(),'shitu-tree-'));
  const dir=async name=>{const p=join(base,name);await mkdir(p);return p;};
  const root=await dir('素材库');
  const db=await Library.open(root,true);
  t.after(async()=>{
    if(db.db.isOpen)await db.close();
    await rm(base,{recursive:true,force:true,maxRetries:3});
  });
  return {base,dir,root,db};
}
const add=(lib,files,target=null)=>lib.import(files,target,()=>{},()=>false);
const pending=lib=>lib.list({inbox:true});
const relations=lib=>lib.db.prepare('SELECT asset,collection FROM membership ORDER BY asset,collection').all();
const tree=lib=>lib.navigation().collections;

test('收图、搜索、多重归属、重复导入和回收站',async t=>{
  const {db,dir}=await fixture(t);
  const input=await dir('文件');
  const files=Array.from({length:100},(_,i)=>join(input,i+'.png'));
  for(const [i,file] of files.entries()) await writeFile(file,String(i));
  assert.equal((await add(db,[input])).added,100);
  const ids=pending(db).map(r=>r.id);
  db.edit(ids.slice(0,10),{addTags:['青茶'],note:'包装'});
  assert.equal(pending(db).length,100);
  assert.equal(db.list({inbox:true,query:'青茶 包装',type:'png'}).length,10);
  assert.equal((await add(db,files.slice(0,5))).duplicate,5);
  const brand=db.collection('品牌'), photo=db.collection('摄影');
  const pack=db.collection('包装',brand), a=db.collection('茶饮',pack), b=db.collection('茶饮',photo);
  const counts=()=>db.navigation().counts;
  db.edit(ids.slice(0,30),{collection:a});
  assert.equal(counts().inboxCount,70);
  db.undo();
  assert.equal(pending(db).length,100);
  db.edit(ids,{collection:a});
  db.edit(ids,{collection:pack});
  assert.equal(db.list({collection:brand}).length,0);
  assert.equal(db.list({collection:brand,descendants:true}).length,100);
  assert.equal(db.list({collection:pack,descendants:true,query:'青茶'}).length,10);
  db.edit(ids,{unlink:a,collection:b});
  db.edit(ids,{unlink:pack});
  assert.equal(pending(db).length,0);
  db.edit(ids,{unlink:b});
  assert.equal(pending(db).length,100);
  db.edit(ids,{trash:true});
  assert.deepEqual({...counts()},{allCount:0,inboxCount:0,trashCount:100});
  assert.equal((await add(db,[files[0]],a)).trashed,1);
  db.edit(ids,{trash:false});
  assert.equal((await add(db,[files[0]],a)).duplicate,1);
  await add(db,[files[0]]);
  assert.equal(counts().inboxCount,99);
  assert.equal(db.list({collection:a}).length,1);
  await assert.rejects(add(db,[files[0]],'gone'),/不存在/);
  assert.deepEqual(await db.audit(),{checked:100,bad:0});
});

test('同名、循环、整树改名移动、32 层上限及事务回滚',async t=>{
  const {db}=await fixture(t);
  const a=db.collection('甲'), b=db.collection('乙');
  const child=db.collection('相同',a), other=db.collection('相同',b);
  assert.throws(()=>db.collection('甲'));
  assert.throws(()=>db.collection(' 相同 ',a));
  assert.throws(()=>db.changeCollection(child,{parent:b}));
  assert.throws(()=>db.changeCollection(a,{parent:child}),/子文件夹/);
  assert.throws(()=>db.changeCollection(a,{parent:a}));
  assert.equal(db.folder(a).parent,null);
  db.changeCollection(child,{name:'移动'});
  db.changeCollection(child,{parent:other});
  assert.equal(db.folder(child).parent,other);
  db.undo();db.undo();
  assert.equal(db.folder(child).name,'相同');
  assert.equal(db.folder(child).parent,a);
  let parent=child;
  for(let i=3;i<=32;i++)parent=db.collection('层'+i,parent);
  assert.throws(()=>db.collection('33',parent),/32/);
  assert.throws(()=>db.changeCollection(a,{parent:b}),/32/);
  assert.equal(tree(db).length,34);
  assert.equal(db.folder(a).parent,null);
});

test('解散提升子目录，冲突无副作用，撤销恢复完整关系与原件',async t=>{
  const {db,base}=await fixture(t);
  const files=[join(base,'a'),join(base,'b')];
  await writeFile(files[0],'aa'); await writeFile(files[1],'bb');
  await add(db,files);
  const ids=db.list().map(r=>r.id);
  const parent=db.collection('甲',null,ids);
  const child=db.collection('甲',parent);
  const grandchild=db.collection('叶子',child);
  db.edit([ids[0]],{collection:grandchild});
  const conflict=db.collection('冲突',parent);
  db.collection('冲突');
  const before=relations(db);
  assert.throws(()=>db.removeCollection(parent),/同名/);
  assert.deepEqual(relations(db),before);
  db.changeCollection(conflict,{name:'解决'});
  assert.equal(db.dissolution(parent).unfiled,1);
  assert.equal(db.removeCollection(parent),1);
  assert.equal(db.folder(child).parent,null);
  assert.equal(db.folder(grandchild).parent,child);
  assert.deepEqual(pending(db).map(r=>r.id),[ids[1]]);
  db.undo();
  assert.deepEqual(relations(db),before);
  assert.equal(db.folder(child).parent,parent);
  for (const row of db.list()) assert.equal(await digest(db.object(row.hash)),row.hash);
  const created=db.collection('新建并加入',null,ids);
  db.undo();
  assert.throws(()=>db.folder(created));
  assert.deepEqual(relations(db),before);
  const late=db.collection('后续导入');
  await add(db,[files[0]],late);
  const steps=db.undoStack.length;
  assert.throws(()=>db.undo(),/新增内容/);
  assert.equal(db.undoStack.length,steps);
  assert.equal(db.list({collection:late}).length,1);
});

test('格式 2 升级遇到索引冲突整体回滚，重试后保留归属且旧备份可独立恢复',async t=>{
  const {db,base,root,dir}=await fixture(t);
  const file=join(base,'a.png');
  await writeFile(file,'aa');
  db.db.exec(`DROP TABLE collection; DROP INDEX by_group;
    CREATE TABLE collection(id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE);
    PRAGMA user_version=2;
    INSERT INTO collection VALUES('a','甲'),('b','乙');`);
  await add(db,[file]);
  db.db.exec('INSERT INTO membership SELECT asset.id,collection.id FROM asset CROSS JOIN collection;');
  await db.protect();
  const before=relations(db);
  const oldPoint=join(root,'.shitu-history',db.lastPoint);
  await db.close();
  const faulty=new DatabaseSync(join(root,'library.sqlite'));
  faulty.exec('CREATE INDEX by_parent ON asset(name)');
  faulty.close();
  await assert.rejects(Library.open(root),/by_parent/);
  const old=new DatabaseSync(join(root,'library.sqlite'));
  try {
    assert.equal(old.prepare('PRAGMA user_version').get().user_version,2);
    assert.deepEqual(relations({db:old}),before);
    old.exec('DROP INDEX by_parent');
  } finally {old.close();}
  const lib=await Library.open(root);
  try {
    assert.deepEqual(relations(lib),before);
    assert.equal(lib.db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);
    assert.ok(tree(lib).every(r=>r.parent===null));
    const sub=lib.collection('三级',lib.collection('二级','a'));
    lib.edit([lib.list()[0].id],{collection:sub});
    const fresh=await lib.backup(base);
    const oldBackups=(await readdir(root)).filter(s=>s.startsWith('升级前备份-'));
    assert.equal(oldBackups.length,2);
    const good=oldBackups[0];
    const paths=[oldPoint,...oldBackups.map(x=>join(root,x)),fresh];
    for(const [i,path] of paths.entries()) {
      const restored=await Library.restore(path,await dir('out'+i));
      const retry=new DatabaseSync(join(restored,'library.sqlite'));
      if(retry.prepare('PRAGMA user_version').get().user_version===2) retry.exec('DROP INDEX IF EXISTS by_parent');
      retry.close();
      const migrated=await Library.open(restored);
      try {
        assert.deepEqual(relations(migrated),path===fresh?relations(lib):before);
        assert.equal(pending(migrated).length,0);
        assert.deepEqual(await migrated.audit(),{checked:1,bad:0});
      } finally {await migrated.close();}
    }
    for(let i=0;i<22;i++) {
      lib.edit([lib.list()[0].id],{note:String(i)});
      await lib.protect();
      assert.equal(lib.protectionError,'');
    }
    assert.ok((await readdir(root)).includes(good));
  } finally {await lib.close();}
});

test('旧导入任务的目录已被移除仍可打开图库并找到原件',async t=>{
  const {db,root}=await fixture(t);
  const id=randomUUID(),file=join(root,'staging',id);
  await writeFile(file,'xyz');
  const hash=await digest(file);
  db.db.prepare("INSERT INTO job(id,name,collection,hash,bytes,phase) VALUES(?,?,'missing',?,3,'ready')").run(id,'中断.png',hash);
  await db.close();
  const lib=await Library.open(root);
  try {
    assert.equal(lib.recoveredWithoutFolder,1);
    assert.equal(pending(lib)[0].hash,hash);
    assert.equal(await digest(lib.object(hash)),hash);
  } finally {await lib.close();}
});

test('5 万素材与千个目录的范围、去重计数和回收站',async t=>{
  const {db}=await fixture(t);
  db.db.exec('BEGIN');
  try {
    db.db.exec(`
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000)
      INSERT INTO collection(id,name,parent_id)
        SELECT i,'目录'||i,CASE WHEN i>1 THEN i/2 END FROM n;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50000)
      INSERT INTO asset(id,name,original,type,bytes,added,hash,trashed)
        SELECT i,'图'||i,'test','png',0,i,printf('%064x',i),i%20=0 FROM n;
      INSERT INTO membership SELECT id,(id%999)+2 FROM asset WHERE id%5<>0;
      INSERT INTO membership SELECT id,1 FROM asset WHERE id%5<>0 AND id%3=0;
    `);
    const start=performance.now();
    const nav=db.navigation();
    assert.equal(nav.collections.length,1000);
    assert.deepEqual({...nav.counts},{allCount:47500,inboxCount:7500,trashCount:2500});
    assert.equal(pending(db).length,7500);
    assert.equal(db.list({collection:'1',descendants:true}).length,40000);
    t.diagnostic('统计、待分类和整树列表共 '+Math.round(performance.now()-start)+' ms');
  } finally {db.db.exec('ROLLBACK');}
});

test('独立网格排序、回滚、恢复、永久删除和原件完整性',async t=>{
  const {db,dir,root}=await fixture(t);
  const parent=db.collection('设计'), child=db.collection('包装',parent);
  const input=await dir('文件');
  for(let i=0;i<6;i++) await writeFile(join(input,i+'.png'),'content'+i);
  await add(db,[input]);
  const order=(lib,view={})=>lib.list({...view,sort:'custom'}).map(a=>a.id);
  const ids=order(db);
  const reversed=ids.toReversed();
  const inbox={inbox:true}, folder={collection:parent}, tree={...folder,descendants:true};
  db.reorder(inbox,ids,reversed);
  assert.deepEqual(order(db,inbox),reversed);
  db.edit(ids.slice(0,4),{collection:parent});
  db.edit(ids.slice(2),{collection:child});
  const original=relations(db);
  assert.equal(db.navigation().collections.find(c=>c.id===parent).combined,6);
  const layer=ids.slice(0,4);
  db.reorder(folder,layer,layer.toReversed());
  db.reorder(tree,ids,reversed);
  assert.deepEqual(order(db),ids);
  assert.deepEqual(order(db,folder),layer.toReversed());
  assert.deepEqual(order(db,{collection:child}),ids.slice(2));
  assert.deepEqual(order(db,tree),reversed);
  assert.deepEqual(relations(db),original);
  assert.throws(()=>db.reorder(tree,ids,reversed),/列表已变化/);
  assert.throws(()=>db.reorder(tree,reversed,ids.map(()=>ids[0])),/列表已变化/);
  assert.throws(()=>db.reorder(tree,reversed,[...ids.slice(1),'wrong']),/列表已变化/);
  assert.throws(()=>db.reorder({trash:true},ids,reversed));
  const steps=db.undoStack.length;
  db.db.exec("CREATE TEMP TRIGGER fail_order BEFORE INSERT ON gallery_order WHEN NEW.position=2 BEGIN SELECT RAISE(ABORT,'stop'); END");
  assert.throws(()=>db.reorder(tree,reversed,ids),/stop/);
  db.db.exec('DROP TRIGGER fail_order');
  assert.deepEqual(order(db,tree),reversed);
  assert.equal(db.undoStack.length,steps);
  db.undo();
  assert.deepEqual(order(db,tree),ids);
  db.reorder(tree,ids,reversed);
  db.edit([ids[1]],{trash:true});
  const visible=order(db,tree);
  db.reorder(tree,visible,visible.toReversed());
  db.undo();db.undo();
  assert.deepEqual(order(db,tree),reversed);
  db.removeCollection(parent);
  db.undo();
  assert.deepEqual(order(db,tree),reversed);
  await db.protect();
  assert.equal(db.protectionError,'');
  const point=join(root,'.shitu-history',db.lastPoint);
  await db.close();
  for(const path of [root,await Library.restore(point,await dir('恢复'))]) {
    const lib=await Library.open(path);
    try {
      assert.deepEqual(order(lib,tree),reversed);
      assert.deepEqual(order(lib,folder),layer.toReversed());
      assert.deepEqual(relations(lib),original);
      assert.deepEqual(await lib.audit(),{checked:6,bad:0});
      for(const item of lib.list()) assert.equal(await digest(lib.object(item.hash)),item.hash);
      lib.edit([ids[0]],{trash:true});
      await lib.purge([ids[0]]);
      assert.deepEqual(order(lib,tree),reversed.slice(0,-1));
      assert.equal(lib.db.prepare('SELECT count(*) n FROM gallery_order WHERE asset=?').get(ids[0]).n,0);
    } finally { await lib.close(); }
  }
});
