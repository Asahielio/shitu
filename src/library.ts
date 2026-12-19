import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, rmdir, stat, statfs, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, extname, join, relative, isAbsolute, sep } from 'node:path';
import { hostname } from 'node:os';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const filename = 'library.sqlite';
const format = 3;
const readableFormats = [1,2,format];
const applicationId = 0x53484954;
const hashPattern = /^[a-f0-9]{64}$/;
const uid = () => randomUUID();
const fold = (value: string) => value.normalize('NFKC').toLowerCase();
export const message = (error: NodeJS.ErrnoException) => ({
  ENOSPC: '磁盘空间不足', EACCES: '没有访问权限', EPERM: '文件被占用或没有权限',
  ENOENT: '文件或素材库已离线', EBUSY: '文件正被使用',
  EEXIST: '同名文件已存在', ENOTDIR: '所选位置不是文件夹', EISDIR: '所选位置不是文件',
  EIO: '磁盘读写失败', ENODEV: '磁盘已断开', ENOTSUP: '磁盘不支持此操作',
  EROFS: '磁盘为只读状态', ENAMETOOLONG: '文件名或路径过长',
})[error.code] ?? ((error.errcode === 2067) ? '名称已存在' :
  /[一-鿿]/.test(error.message) && !error.code ? error.message : '操作失败，请检查磁盘空间和权限');

export async function digest(path: string) {
  const hash = createHash('sha256');
  for await (const data of createReadStream(path)) hash.update(data);
  return hash.digest('hex');
}

export function exportName(name: string) {
  let value = basename(name.replaceAll('\\', '/')).normalize('NFC')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[ .]+$/g, '');
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(value)) value = '_' + value;
  const ext = extname(value).slice(0, 20);
  return Array.from(value.slice(0, value.length - extname(value).length)).slice(0, 48).join('') + ext || '素材';
}

async function* files(path: string, libraryRoot: string): AsyncGenerator<string> {
  const entry = await lstat(path);
  if (entry.isSymbolicLink()) return;
  if (entry.isFile()) yield path;
  if (entry.isDirectory()) {
    if (within(libraryRoot, await realpath(path))) return;
    const children = await readdir(path);
    if (children.includes(filename) || children.includes('shitu-backup.json') || basename(path) === historyName) return;
    for (const child of children) yield* files(join(path, child), libraryRoot);
  }
}

const jobId = /^[a-f0-9-]{36}$/i;

const historyName = '.shitu-history';
const generation = /^\d{13}-[a-f0-9-]{36}$/;
export function within(root: string, path: string) {
  const delta = relative(root, path);
  return !isAbsolute(delta) && delta !== '..' && !delta.startsWith('..' + sep);
}
async function ensureFolder(path: string) {
  await mkdir(path, { recursive: true });
  if (!(await lstat(path)).isDirectory()) throw new Error('不能用链接替代素材库目录');
}
async function safeDestination(path: string) {
  for (let dir = await realpath(path); dirname(dir) !== dir; dir = dirname(dir)) {
    if (basename(dir) === historyName) throw new Error('请选择素材库外的目录');
    for (const marker of [filename, 'shitu-backup.json']) {
      if (await lstat(join(dir, marker)).catch(e => { if (e.code !== 'ENOENT') throw e; }))
        throw new Error('请选择素材库和备份之外的文件夹');
    }
  }
}
function checkDb(db: DatabaseSync) {
  if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get())
    throw new Error('数据库校验失败，请从恢复点或备份恢复到新目录');
}
async function verifiedCopy(source: string, target: string, hash: string, bytes: number) {
  await copyFile(source, target, constants.COPYFILE_EXCL);
  const handle = await open(target, 'r+');
  try { await handle.sync(); } finally { await handle.close(); }
  if (!await fileMatches(target, hash, bytes)) throw new Error('备份原件校验失败');
}
class OriginalError extends Error {}

async function fileMatches(path: string, hash: string, bytes: number) {
  const info = await lstat(path);
  return info.isFile() && info.size === bytes && await digest(path) === hash;
}

function transaction(db: DatabaseSync, operation: () => any) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const folderTable = `CREATE TABLE collection (
  id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL,
  parent_id TEXT REFERENCES collection(id) ON DELETE RESTRICT,
  CHECK (parent_id IS NULL OR parent_id <> id)
);`;
const folderIndexes = `
CREATE UNIQUE INDEX root_name ON collection(name) WHERE parent_id IS NULL;
CREATE UNIQUE INDEX sibling_name ON collection(parent_id,name) WHERE parent_id IS NOT NULL;
CREATE INDEX by_parent ON collection(parent_id);
CREATE INDEX by_group ON membership(collection,asset);`;
const unfiled = 'NOT EXISTS (SELECT 1 FROM membership m WHERE m.asset=a.id)';
const subtree = `WITH RECURSIVE scope(id) AS (
  SELECT id FROM collection WHERE id=?
  UNION SELECT c.id FROM collection c JOIN scope s ON c.parent_id=s.id
)`;
const maxDepth = 32;

function checkTree(db: DatabaseSync) {
  const row = db.prepare(`WITH RECURSIVE tree(id,depth) AS (
    SELECT id,1 FROM collection WHERE parent_id IS NULL
    UNION ALL SELECT c.id,t.depth+1 FROM tree t JOIN collection c ON c.parent_id=t.id WHERE t.depth<?
  ) SELECT count(*) n,(SELECT count(*) FROM collection) total FROM tree`).get(maxDepth);
  if (row.n !== row.total) throw new Error('不能移到自身或子文件夹内，文件夹最多 32 层');
}

// Read each relation in stable order without materialising a second library in memory.
// A foreign_key_check alone cannot detect a cascading deletion of every membership.
function migrationDigest(db: DatabaseSync, version: number) {
  const hash = createHash('sha256');
  for (const sql of [
    'SELECT id,name FROM collection ORDER BY id',
    'SELECT * FROM membership ORDER BY asset,collection',
    'SELECT * FROM tag ORDER BY asset,norm',
    'SELECT * FROM job ORDER BY id',
    'SELECT id,hash,name,original,type,bytes,added,note,trashed' + (version===2?',source_mtime':'') + ' FROM asset ORDER BY id',
  ]) {
    hash.update(sql);
    for (const row of db.prepare(sql).iterate()) hash.update(JSON.stringify(row)+'\n');
  }
  return hash.digest('hex');
}

function upgrade(db: DatabaseSync, version: number) {
  // The writer lock is held and this connection is not yet exposed to the app.
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    transaction(db, () => {
      const before = migrationDigest(db, version);
      if (version===1) db.exec('ALTER TABLE asset ADD COLUMN source_mtime INTEGER');
      db.exec(folderTable.replace('CREATE TABLE collection ', 'CREATE TABLE new_collection ') + `
        INSERT INTO new_collection(id,name) SELECT id,name FROM collection;
        DROP TABLE collection;
        ALTER TABLE new_collection RENAME TO collection;
      ` + folderIndexes);
      checkDb(db);
      checkTree(db);
      if (!db.prepare("SELECT 1 FROM pragma_foreign_key_list('membership') WHERE \"table\"='collection' AND \"from\"='collection' AND \"to\"='id' AND on_delete='CASCADE'").get()
          || db.prepare('SELECT 1 FROM collection WHERE parent_id IS NOT NULL').get()
          || before !== migrationDigest(db, version))
        throw new Error('升级前后素材或归属不一致，已中止升级');
      db.exec('PRAGMA user_version=3');
    });
  } finally {
    db.exec('PRAGMA foreign_keys=ON');
    if (!db.prepare('PRAGMA foreign_keys').get().foreign_keys) throw new Error('无法启用图库完整性保护');
  }
}

const schema = `
CREATE TABLE asset (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, original TEXT NOT NULL,
  type TEXT NOT NULL, bytes INTEGER NOT NULL, added INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', trashed INTEGER NOT NULL DEFAULT 0);
${folderTable}
CREATE TABLE membership (asset TEXT REFERENCES asset(id), collection TEXT REFERENCES collection(id) ON DELETE CASCADE, PRIMARY KEY(asset, collection));
${folderIndexes}
CREATE TABLE tag (asset TEXT REFERENCES asset(id), value TEXT NOT NULL, norm TEXT NOT NULL, PRIMARY KEY(asset, norm));
CREATE TABLE job (id TEXT PRIMARY KEY, name TEXT NOT NULL, collection TEXT, phase TEXT NOT NULL, hash TEXT, bytes INTEGER, error TEXT);
`;

async function ownLock(root: string, confirmLegacy?: () => Promise<boolean>) {
  const guard = new DatabaseSync(join(root, '.shitu-writer.sqlite'), { timeout: 150 });
  const legacy = join(root, '.shitu-write.lock');
  const pending = legacy + '.' + uid();
  const contents = JSON.stringify({ pid: process.pid, host: hostname(), token: uid() });
  try {
    try { guard.exec('BEGIN IMMEDIATE'); }
    catch (error) {
      if ([5, 6].includes(error.errcode)) throw new Error('素材库正在使用');
      throw error;
    }
    await writeFile(pending, contents, { flag: 'wx', mode: 0o600 });
    try {
      await link(pending, legacy);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const saved = await readFile(legacy, 'utf8');
      let prior;
      try { prior = JSON.parse(saved); } catch {}
      const known = prior && prior.host === hostname() && Number.isInteger(prior.pid) && prior.pid > 0 &&
        typeof prior.token === 'string';
      if (known) {
        try { process.kill(prior.pid, 0); }
        catch (failure) { if (failure.code !== 'ESRCH') throw new Error('请退出旧版拾图后重试'); prior = undefined; }
        if (prior) throw new Error('素材库正在使用');
      } else if (!confirmLegacy || !await confirmLegacy()) {
        throw new Error('素材库可能仍在使用，请退出旧版拾图后重新打开');
      }
      // Coordinate replacement with old versions that still use the JSON lock.
      const marker = await open(legacy + '.recover', 'wx');
      try {
        if (await readFile(legacy, 'utf8') !== saved) throw new Error('素材库状态已变，请重新打开');
        await rename(legacy, legacy + '.archived-' + uid());
        await link(pending, legacy);
      } finally {
        await marker.close();
        await rm(legacy + '.recover', { force: true });
      }
    }
  } catch (error) {
    guard.close();
    throw error;
  } finally {
    await rm(pending, { force: true }).catch(() => {});
  }
  return async () => {
    try {
      if (await readFile(legacy, 'utf8') === contents) await rm(legacy);
    } finally { guard.close(); }
  };
}

export class Library {
  root: string;
  db: DatabaseSync;
  unlock: () => Promise<void>;
  undoStack: Array<() => void> = [];
  set undoAction(action: (() => void) | undefined) {
    if (!action) { this.undoStack.length = 0; return; }
    this.undoStack.push(action);
    if (this.undoStack.length > 20) this.undoStack.shift();
  }
  identity = '';
  external?: {root:string,token:string};
  externalError = '';
  externalPoint = '';
  externalChanges = -1;
  recoveredWithoutFolder = 0;
  protectionError = '';
  lastPoint = '';
  savedChanges = -1;
  verified = new Map<string, string>();


  constructor(root: string, db: DatabaseSync, unlock: () => Promise<void>) {
    this.root = root;
    this.db = db;
    this.unlock = unlock;
    db.function('fold', { deterministic: true }, fold);
  }

  static async open(root: string, create = false, confirmLegacy?: () => Promise<boolean>) {
    root = await realpath(root);
    const entries = await readdir(root);
    if (entries.includes('shitu-backup.json') || basename(root).endsWith('.partial') ||
        root.split(sep).includes(historyName) || basename(root).startsWith('.restore-'))
      throw new Error('请用「从备份恢复」或「恢复历史版本」，不能直接编辑备份');
    await safeDestination(dirname(root));
    if (create && entries.length) throw new Error('请选择空文件夹创建素材库');
    if (dirname(root) === root) throw new Error('请为图库选择单独的文件夹');
    if (!create && !(await lstat(join(root, filename))).isFile()) throw new Error('素材库数据库无效');
    const unlock = await ownLock(root, confirmLegacy);
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(join(root, filename), { timeout: 3000 });
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
      if (!create) checkDb(db);
      if (create) {
        transaction(db, () => db.exec(`PRAGMA application_id=${applicationId}; ${schema}
          ALTER TABLE asset ADD COLUMN source_mtime INTEGER; PRAGMA user_version=${format};`));
      } else {
        const identity = db.prepare('PRAGMA application_id').get().application_id;
        const version = Number(db.prepare('PRAGMA user_version').get().user_version);
        if (identity !== applicationId || version < 1 || version > format) throw new Error('不支持此素材库版本');
        if (version < format) {
          const before = new Library(root,db,unlock);
          before.identity = await before.fileIdentity();
          try {
            // A standalone, old-format backup, independent of the rolling 20 points.
            // Keep the task journal separately too. The original staging area stays intact.
            const disk = await statfs(root);
            const originals = Number(db.prepare('SELECT coalesce(sum(bytes),0) n FROM asset').get().n);
            const dbSize = (await stat(join(root,filename))).size;
            if (disk.bavail*disk.bsize < originals+2*dbSize) throw new Error('磁盘空间不足');
            const snapshot = await before.backup(root, false, '', true);
            await sqliteBackup(db, join(snapshot, 'before-v3.sqlite'));
            await before.checkOnline();
          } catch (error) {
            throw new Error('升级前备份未完成，旧库保留。请检查可用空间与原件。' + message(error));
          }
          upgrade(db, version);
        }
        checkTree(db);
      }
      db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;');
      await ensureFolder(join(root, 'objects'));
      await ensureFolder(join(root, 'staging'));
      const library = new Library(root, db, unlock);
      library.identity = await library.fileIdentity();
      await library.flushDeleted();
      await library.recover();
      await library.protect();
      return library;
    } catch (error) {
      db?.close();
      await unlock().catch(() => {});
      if ([11,26].includes(error.errcode)) throw new Error('素材库已损坏，请从恢复点或备份恢复到新目录');
      throw error;
    }
  }

  async close() {
    try { await this.protect(); } finally { this.db.close(); await this.unlock(); }
  }

  async fileIdentity() {
    const info = await lstat(join(this.root, filename), { bigint: true });
    if (!info.isFile()) throw new Error('素材库已离线');
    return String(info.dev) + '-' + String(info.ino);
  }

  object(hash: string) {
    if (!hashPattern.test(hash)) throw new Error('无效的素材校验值');
    return join(this.root, 'objects', hash.slice(0, 2), hash);
  }

  async checkOnline() {
    if (this.identity !== await this.fileIdentity()) throw new Error('素材库文件已替换，请重新打开');
  }

  asset(id: string) {
    const row = this.db.prepare('SELECT * FROM asset WHERE id=?').get(id);
    if (!row) throw new Error('找不到该素材');
    return row;
  }

  finish(job: any, mtime = null) {
    return transaction(this.db, () => {
      const existing = this.db.prepare('SELECT id,trashed FROM asset WHERE hash=?').get(job.hash);
      const id = existing?.id ?? uid();
      if (!existing) this.db.prepare('INSERT INTO asset(id,hash,name,original,type,bytes,added,source_mtime) VALUES(?,?,?,?,?,?,?,?)')
        .run(id, job.hash, job.name, job.name, extname(job.name).slice(1).toLowerCase(), job.bytes, Date.now(), mtime);
      if (!existing?.trashed && job.collection) {
        this.folder(job.collection);
        this.db.prepare('INSERT OR IGNORE INTO membership(asset,collection) VALUES(?,?)').run(id, job.collection);
      }
      this.db.prepare("UPDATE job SET phase='done',error=NULL WHERE id=?").run(job.id);
      return existing ? (existing.trashed ? 'trashed' : 'duplicate') : 'added';
    });
  }

  async place(job: any) {
    const staging = join(this.root, 'staging', job.id);
    const target = this.object(job.hash);
    await ensureFolder(dirname(target));
    const prior = await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (prior) {
      if (!await fileMatches(target, job.hash, job.bytes)) throw new OriginalError('库内原件校验失败');
      await rm(staging, { force: true });
    } else {
      const valid = await fileMatches(staging, job.hash, job.bytes).catch(error => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      if (!valid) throw new OriginalError('暂存原件缺失或校验失败');
      await rename(staging, target);
    }
  }

  finishRecovered(job: any) {
    // Legacy import tasks could outlive a removed destination. Keep the original
    // available and surface the missing destination without blocking library open.
    if (job.collection && !this.db.prepare('SELECT 1 FROM collection WHERE id=?').get(job.collection)) {
      this.finish({...job,collection:null});
      this.recoveredWithoutFolder++;
    } else this.finish(job);
  }

  async recover() {
    for (const job of this.db.prepare("SELECT * FROM job WHERE phase IN ('copying','ready')").all()) {
      if (!/^[0-9a-f-]{36}$/i.test(String(job.id))) throw new Error('无效的任务标识');
      if (job.phase === 'ready') {
        try {
          await this.place(job);
          this.finishRecovered(job);
        } catch (error) {
          await this.checkOnline();
          if (!(error instanceof OriginalError) && !['ENOENT','EACCES','EPERM','EBUSY'].includes(error.code)) throw error;
          this.flag(job.id, error);
        }
      } else {
        await rm(join(this.root, 'staging', job.id), { force: true });
        this.db.prepare("UPDATE job SET phase='failed',error='复制中断，请重新选择源文件' WHERE id=?").run(job.id);
      }
    }
  }

  flag(id: string, error: Error) {
    this.db.prepare("UPDATE job SET phase='needs-repair',error=? WHERE id=?").run(message(error), id);
  }

  issues() {
    return this.db.prepare(`SELECT job.id,job.name,job.error,job.hash,job.bytes,asset.id asset
      FROM job LEFT JOIN asset ON asset.hash=job.hash WHERE job.phase='needs-repair' ORDER BY job.rowid`).all();
  }

  async repair(id: string, source: string) {
    await this.checkOnline();
    const job = this.issues().find(row => row.id === id);
    if (!job || !jobId.test(id)) throw new Error('找不到待修复任务');
    const stage = join(this.root, 'staging', uid());
    try {
      await copyFile(source, stage, constants.COPYFILE_EXCL);
      const hash = String(job.hash);
      const bytes = Number(job.bytes);
      if (!await fileMatches(stage, hash, bytes)) throw new Error('所选文件与记录的原件不同');
      const target = this.object(hash);
      const prior = await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (prior && !prior.isFile()) throw new Error('原件位置不是普通文件');
      const handle = await open(stage, 'r+');
      try { await handle.sync(); } finally { await handle.close(); }
      if (prior && !await fileMatches(target, hash, bytes)) {
        await copyFile(target, join(this.root, 'staging', 'damaged-' + uid()), constants.COPYFILE_EXCL);
      }
      await ensureFolder(dirname(target));
      await rename(stage, target);
      const related = this.db.prepare("SELECT * FROM job WHERE hash=? AND phase='needs-repair'").all(hash);
      for (const row of related) {
        this.finishRecovered(row);
        if (jobId.test(String(row.id))) await rm(join(this.root, 'staging', String(row.id)), { force: true });
      }
    } finally { await rm(stage, { force: true }); }
  }

  async import(paths: string[], collection: string | null, progress: (update: any) => void, stopped: () => boolean) {
    await this.checkOnline();
    if (collection) this.folder(collection);
    const result = { added: 0, duplicate: 0, trashed: 0, cancelled: false, failures: [] as any[] };
    try { return await this.importBatch(paths, collection, progress, stopped, result); }
    finally { await this.protect(); }
  }

  async importBatch(paths: string[], collection: string | null, progress: (value: any) => void, stopped: () => boolean, result: any) {
    for (const path of paths) {
      if (stopped()) { result.cancelled = true; break; }
      try {
        const canonical = await realpath(path);
        if (within(this.root, canonical)) throw new Error('不能导入当前素材库');
        for await (const source of files(path, this.root)) {
          if (stopped()) { result.cancelled = true; break; }
          let id: string | undefined;
          let ready = false;
          const name = basename(source);
          try {
            await this.checkOnline();
            const before = await stat(source);
            id = uid();
            this.db.prepare("INSERT INTO job(id,name,collection,phase) VALUES(?,?,?,'copying')").run(id, name, collection);
            const staging = join(this.root, 'staging', id);
            const hash = createHash('sha256');
            let bytes = 0;
            await pipeline(createReadStream(source), new Transform({
              transform(chunk, _encoding, next) {
                if (stopped()) return next(new Error('已取消复制'));
                hash.update(chunk); bytes += chunk.length; next(null, chunk);
              },
            }), createWriteStream(staging, { flags: 'wx' }));
            const after = await stat(source);
            if (before.size !== bytes || before.mtimeMs !== after.mtimeMs || after.size !== bytes) throw new Error('复制期间原文件发生变化');
            const handle = await open(staging, 'r+');
            try { await handle.sync(); } finally { await handle.close(); }
            const job = { id, name, collection, bytes, hash: hash.digest('hex') };
            this.db.prepare("UPDATE job SET phase='ready',hash=?,bytes=? WHERE id=?").run(job.hash, bytes, id);
            ready = true;
            await this.place(job);
            result[this.finish(job, Math.floor(before.mtimeMs))]++;
          } catch (error) {
            if (id && !ready) {
              await rm(join(this.root, 'staging', id), { force: true }).catch(() => {});
              try { this.db.prepare("UPDATE job SET phase='failed',error=? WHERE id=?").run(message(error), id); } catch {}
            }
            if (ready && id && error instanceof OriginalError) {
              this.flag(id, error);
              ready = false;
            }
            if (stopped()) { result.cancelled = true; break; }
            result.failures.push({ source, reason: message(error) });
            if (ready || ['ENOSPC', 'EIO', 'ENODEV'].includes(error.code)) return result;
          }
          progress({ name, added: result.added, duplicate: result.duplicate, failures: result.failures.length });
        }
      } catch (error) { result.failures.push({ source: path, reason: message(error) }); }
    }
    return result;
  }

  // Optional format-3 extension. Opening an existing library never rebuilds it.
  hasOrder() {
    return !!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='gallery_order'").get();
  }

  orderKey(collection = '', inbox = false, descendants = false) {
    return collection ? (descendants ? 'tree:' : 'folder:') + collection : inbox ? 'inbox' : 'all';
  }

  reorder(view: any, expected: string[], next: string[]) {
    const {collection='', inbox=false, descendants=false} = view;
    if (typeof collection !== 'string' || typeof inbox !== 'boolean' || typeof descendants !== 'boolean'
      || (descendants && !collection) || (inbox && collection) || view.trash
      || !Array.isArray(expected) || !Array.isArray(next)) throw new Error('请重新选择浏览范围');
    const scope = this.orderKey(collection,inbox,descendants);
    const previous = transaction(this.db, () => {
      if (collection) this.folder(collection);
      const current = this.list({collection,inbox,descendants,sort:'custom',idsOnly:true}).map(row=>row.id);
      const allowed = new Set(current);
      if (expected.length!==current.length || expected.some((id,i)=>id!==current[i]) ||
          next.length!==current.length || new Set(next).size!==current.length || next.some(id=>!allowed.has(id)))
        throw new Error('列表已变化，请重新排序');
      if (next.every((id,i)=>id===current[i])) return;
      this.db.exec(`CREATE TABLE IF NOT EXISTS gallery_order (
        scope TEXT NOT NULL, asset TEXT NOT NULL REFERENCES asset(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, PRIMARY KEY(scope,asset)
      ) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS order_asset ON gallery_order(asset)`);
      const old = this.db.prepare('SELECT asset FROM gallery_order WHERE scope=? ORDER BY position,asset').all(scope)
        .map(r=>String(r.asset));
      // Preserve the slots of temporarily absent (e.g. trashed) items.
      let cursor = 0;
      const ordered = old.map(id=>allowed.has(id) ? next[cursor++] : id).concat(next.slice(cursor));
      this.writeOrder(scope,ordered);
      return old;
    });
    if (previous) this.undoAction = () => this.writeOrder(scope,previous);
  }

  private writeOrder(scope: string, ids: string[]) {
    this.db.prepare('DELETE FROM gallery_order WHERE scope=?').run(scope);
    const add = this.db.prepare('INSERT INTO gallery_order(scope,asset,position) VALUES(?,?,?)');
    ids.forEach((id,i)=>add.run(scope,id,i));
  }

  list({ query = '', collection = '', trash = false, type = '', since = '', inbox = false, descendants = false, sort = 'recent', idsOnly = false } = {}) {
    const clauses = ['a.trashed=?'];
    const params: any[] = [Number(trash)];
    if (inbox) {
      if (trash || collection) throw new Error('请重新选择浏览范围');
      clauses.push(unfiled);
    }
    if (collection) {
      clauses.push(descendants
        ? `a.id IN (${subtree} SELECT m.asset FROM scope s JOIN membership m ON m.collection=s.id)`
        : 'EXISTS(SELECT 1 FROM membership m WHERE m.asset=a.id AND m.collection=?)');
      params.push(collection);
    }
    if (type) { clauses.push('a.type=?'); params.push(type); }
    if (since !== '' && Number.isFinite(since)) { clauses.push('a.added>=?'); params.push(since); }
    for (const term of fold(query).trim().split(/\s+/).filter(Boolean).slice(0, 20)) {
      clauses.push('(instr(fold(a.name),?) OR instr(fold(a.note),?) OR EXISTS(SELECT 1 FROM tag WHERE asset=a.id AND instr(norm,?)))');
      params.push(term, term, term);
    }
    const manual = !trash && sort==='custom' && this.hasOrder();
    const joinOrder = manual ? 'LEFT JOIN gallery_order g ON g.asset=a.id AND g.scope=?' : '';
    if (manual) params.unshift(this.orderKey(collection,inbox,descendants));
    const order = manual ? 'g.position IS NULL,g.position,' : sort==='name' ? 'fold(a.name),' : '';
    const fields = idsOnly ? 'a.id' : 'a.*, (SELECT json_group_array(value) FROM tag WHERE asset=a.id) tags';
    const result = this.db.prepare(`SELECT ${fields} FROM asset a ${joinOrder}
      WHERE ${clauses.join(' AND ')} ORDER BY ${order}a.added DESC,a.id`).all(...params);
    return idsOnly ? result : result.map(a => ({ ...a, tags: JSON.parse(a.tags) }));
  }

  navigation() {
    return {
      counts: this.db.prepare(`SELECT count(*) FILTER(WHERE trashed=0) AS allCount,
        count(*) FILTER(WHERE trashed=1) AS trashCount,
        count(*) FILTER(WHERE trashed=0 AND ${unfiled}) AS inboxCount FROM asset a`).get(),
      collections: this.db.prepare(`WITH RECURSIVE tree(root,id) AS (
        SELECT id,id FROM collection UNION ALL
        SELECT t.root,c.id FROM tree t JOIN collection c ON c.parent_id=t.id
      ), totals AS (
        SELECT t.root,count(DISTINCT m.asset) n FROM tree t JOIN membership m ON m.collection=t.id
        JOIN asset a ON a.id=m.asset WHERE a.trashed=0 GROUP BY t.root
      ) SELECT c.id,c.name,c.parent_id AS parent,count(a.id) AS total,coalesce(totals.n,0) AS combined
      FROM collection c LEFT JOIN totals ON totals.root=c.id LEFT JOIN membership m ON c.id=m.collection
      LEFT JOIN asset a ON m.asset=a.id AND a.trashed=0
      GROUP BY c.id ORDER BY c.name`).all(),
      types: this.db.prepare("SELECT DISTINCT type FROM asset WHERE type<>'' ORDER BY type").all().map(a => a.type),
      tags: this.db.prepare('SELECT min(value) value FROM tag GROUP BY norm ORDER BY norm').all().map(a => a.value) };
  }

  folder(id: string) {
    const item = this.db.prepare('SELECT id,name,parent_id AS parent FROM collection WHERE id=?').get(id);
    if (!item) throw new Error('文件夹已不存在，请重新选择位置或导入待分类');
    return item;
  }

  folderName(name: string) {
    const value = name.trim();
    if (!value || value.length > 150) throw new Error('文件夹名称需要 1 到 150 个字符');
    return value;
  }

  collection(name: string, parent: string | null = null, ids: string[] = []) {
    const id = uid();
    const initial = new Set(ids);
    transaction(this.db, () => {
      if (parent) this.folder(parent);
      this.db.prepare('INSERT INTO collection(id,name,parent_id) VALUES(?,?,?)').run(id,this.folderName(name),parent);
      checkTree(this.db);
      const insert = this.db.prepare('INSERT INTO membership(asset,collection) VALUES(?,?)');
      for (const asset of initial) {
        if (this.asset(asset).trashed) throw new Error('请先从回收站恢复');
        insert.run(asset,id);
      }
    });
    this.undoAction = () => {
      const current = this.db.prepare('SELECT asset FROM membership WHERE collection=?').all(id);
      if (this.db.prepare("SELECT 1 FROM job WHERE collection=? AND phase IN ('ready','copying')").get(id) ||
          current.length!==initial.size || current.some(row => !initial.has(String(row.asset))) ||
          this.db.prepare('SELECT 1 FROM collection WHERE parent_id=?').get(id))
        throw new Error('文件夹有后续新增内容，请先整理，再解散文件夹');
      this.db.prepare('DELETE FROM collection WHERE id=?').run(id);
    };
    return id;
  }

  changeCollection(id: string, change: {name?: string, parent?: string | null}) {
    const old = this.folder(id);
    const parent = change.parent === undefined ? old.parent : change.parent;
    const name = change.name === undefined ? old.name : this.folderName(change.name);
    if (parent===old.parent && name===old.name) return false;
    const update = (label, target) => {
      if (target) this.folder(target);
      if (target===id) throw new Error('不能移到自身或子文件夹内');
      this.db.prepare('UPDATE collection SET name=?,parent_id=? WHERE id=?').run(label,target,id);
      checkTree(this.db);
    };
    transaction(this.db, () => update(name,parent));
    this.undoAction = () => update(old.name,old.parent);
    return true;
  }

  dissolution(id: string) {
    const row = this.folder(id);
    if (this.db.prepare("SELECT 1 FROM job WHERE collection=? AND phase IN ('ready','copying')").get(id))
      throw new Error('文件夹中还有未完成的导入任务，请先完成导入');
    const children = this.db.prepare('SELECT id FROM collection WHERE parent_id=? ORDER BY id').all(id);
    const conflict = this.db.prepare(`SELECT a.name FROM collection a JOIN collection b ON b.name=a.name
      WHERE a.parent_id=? AND b.parent_id IS ? AND b.id<>?`).get(id,row.parent,id);
    if (conflict) throw new Error('上一级已有「'+conflict.name+'」，请先改名或移动同名文件夹');
    const {n} = this.db.prepare(`SELECT count(*) n FROM membership m JOIN asset a ON a.id=m.asset
      WHERE m.collection=? AND a.trashed=0 AND NOT EXISTS
      (SELECT 1 FROM membership other WHERE other.asset=m.asset AND other.collection<>?)`).get(id,id);
    return {row,children,unfiled:n};
  }

  removeCollection(id: string) {
    const {row,children,unfiled} = this.dissolution(id);
    const members = this.db.prepare('SELECT asset FROM membership WHERE collection=?').all(id);
    const scopes = [this.orderKey(id),this.orderKey(id,false,true)];
    const orders = this.hasOrder() ? scopes.map(scope=>this.db.prepare(
      'SELECT asset FROM gallery_order WHERE scope=? ORDER BY position').all(scope).map(r=>String(r.asset))) : [];
    // Temporarily free the name in case a child has the same name as its parent.
    const rename = this.db.prepare('UPDATE collection SET name=? WHERE id=?');
    const move = this.db.prepare('UPDATE collection SET parent_id=? WHERE id=?');
    transaction(this.db, () => {
      orders.forEach((_,i)=>this.writeOrder(scopes[i],[]));
      rename.run(uid(),id);
      for (const child of children) move.run(row.parent,child.id);
      this.db.prepare('DELETE FROM collection WHERE id=?').run(id);
      checkTree(this.db);
    });
    this.undoAction = () => {
      this.db.prepare('INSERT INTO collection(id,name,parent_id) VALUES(?,?,?)').run(id,uid(),row.parent);
      for (const child of children) {
        if (this.folder(String(child.id)).parent!==row.parent) throw new Error('子文件夹位置已改变，无法撤销');
        move.run(id,child.id);
      }
      rename.run(row.name,id);
      orders.forEach((ids,i)=>this.writeOrder(scopes[i],ids));
      const insert = this.db.prepare('INSERT INTO membership(asset,collection) VALUES(?,?)');
      for (const member of members) insert.run(member.asset,id);
      checkTree(this.db);
    };
    return unfiled;
  }

  edit(ids: string[], change: any) {
    if (change.collection) this.folder(change.collection);
    if (change.unlink) this.folder(change.unlink);
    if (change.collection && change.collection===change.unlink) return;
    const previous: any[] = [];
    transaction(this.db, () => {
      for (const id of new Set(ids)) {
        const row = this.asset(id);
        const tags = this.db.prepare('SELECT value,norm FROM tag WHERE asset=?').all(id);
        const members = this.db.prepare('SELECT collection FROM membership WHERE asset=?').all(id);
        previous.push({ row, tags, members,
          tagKeys: new Set([...(change.addTags ?? []), ...(change.removeTags ?? [])].map(tag => fold(String(tag).trim().slice(0, 100)))),
          collectionKeys: new Set([change.collection, change.unlink].filter(Boolean)),
        });
        if (change.note !== undefined) this.db.prepare('UPDATE asset SET note=? WHERE id=?').run(String(change.note).slice(0, 10000), id);
        if (change.name?.trim()) this.db.prepare('UPDATE asset SET name=? WHERE id=?').run(change.name.trim().slice(0, 240), id);
        if (change.trash !== undefined) this.db.prepare('UPDATE asset SET trashed=? WHERE id=?').run(Number(change.trash), id);
        if (change.collection) this.db.prepare('INSERT OR IGNORE INTO membership VALUES(?,?)').run(id, change.collection);
        if (change.unlink) this.db.prepare('DELETE FROM membership WHERE asset=? AND collection=?').run(id, change.unlink);
        for (const tag of change.addTags ?? []) {
          const value = String(tag).trim().slice(0, 100);
          if (value) this.db.prepare('INSERT OR IGNORE INTO tag VALUES(?,?,?)').run(id, value, fold(value));
        }
        for (const tag of change.removeTags ?? []) this.db.prepare('DELETE FROM tag WHERE asset=? AND norm=?').run(id, fold(tag.trim()));
      }
    });
    this.undoAction = () => {
      for (const { row, tags, members, tagKeys, collectionKeys } of previous) {
        if (change.name?.trim()) this.db.prepare('UPDATE asset SET name=? WHERE id=?').run(row.name, row.id);
        if (change.note !== undefined) this.db.prepare('UPDATE asset SET note=? WHERE id=?').run(row.note, row.id);
        if (change.trash !== undefined) this.db.prepare('UPDATE asset SET trashed=? WHERE id=?').run(row.trashed, row.id);
        for (const key of tagKeys) this.db.prepare('DELETE FROM tag WHERE asset=? AND norm=?').run(row.id, key);
        for (const tag of tags) if (tagKeys.has(tag.norm)) this.db.prepare('INSERT INTO tag VALUES(?,?,?)').run(row.id, tag.value, tag.norm);
        for (const key of collectionKeys) this.db.prepare('DELETE FROM membership WHERE asset=? AND collection=?').run(row.id, key);
        for (const member of members) if (collectionKeys.has(member.collection)) this.db.prepare('INSERT INTO membership VALUES(?,?)').run(row.id, member.collection);
      }
    };
  }

  undo() {
    const action = this.undoStack.at(-1);
    if (!action) return false;
    transaction(this.db, action);
    this.undoStack.pop();
    return true;
  }

  async purge(ids: string[]) {
    await this.checkOnline();
    const targets = [...new Set(ids)].map(id => this.asset(id));
    if (targets.some(row => row.trashed !== 1)) throw new Error('只能永久删除回收站里的素材');
    if (targets.length) {
      await this.protect(true);
      if (this.externalError) throw new Error('异盘备份失败，已停止删除。' + this.externalError);
      if (this.protectionError) throw new Error('未能验证删除前的恢复点，已停止删除。' + this.protectionError);
    }
    transaction(this.db, () => {
      for (const row of targets) {
        this.db.prepare('DELETE FROM membership WHERE asset=?').run(row.id);
        this.db.prepare('DELETE FROM tag WHERE asset=?').run(row.id);
        this.db.prepare('DELETE FROM asset WHERE id=?').run(row.id);
        this.db.prepare("UPDATE job SET phase='purge-staging' WHERE hash=? AND phase <> 'purge-object'").run(row.hash);
        this.db.prepare("INSERT INTO job(id,name,phase,hash) VALUES(?,?,'purge-object',?)")
          .run(uid(), row.name, row.hash);
      }
    });
    if (targets.length) this.undoAction = undefined;
    const pending = await this.flushDeleted();
    await this.protect();
    return { removed: targets.length, pending };
  }

  async flushDeleted() {
    await this.checkOnline();
    const jobs = this.db.prepare("SELECT id,hash,phase FROM job WHERE phase IN ('purge-object','purge-staging')").all();
    let pending = 0;
    for (const job of jobs) {
      try {
        const hash = String(job.hash);
        if (job.phase === 'purge-staging') {
          if (!jobId.test(String(job.id))) throw new Error('无效的任务标识');
          await rm(join(this.root, 'staging', String(job.id)), { force: true });
        } else if (!this.db.prepare('SELECT 1 FROM asset WHERE hash=?').get(hash)) {
          if (!hashPattern.test(hash)) throw new Error('原件校验值无效');
          await ensureFolder(dirname(this.object(hash)));
          await rm(this.object(hash), { force: true });
        }
        this.db.prepare('DELETE FROM job WHERE id=?').run(job.id);
      } catch { pending++; }
    }
    return pending;
  }

  async export(ids: string[], destination: string) {
    await this.checkOnline();
    const used = new Set((await readdir(destination)).map(fold));
    const outputs = [];
    for (const id of ids) {
      const asset = this.asset(id);
      const originalExtension = extname(String(asset.original));
      const display = String(asset.name);
      const displayExtension = extname(display);
      const name = exportName(originalExtension && fold(displayExtension) !== fold(originalExtension)
        ? display + originalExtension : display);
      const extension = extname(name);
      const stem = name.slice(0, name.length - extension.length);
      let candidate = name;
      for (let index = 2; used.has(fold(candidate)); index++) candidate = `${stem} (${index})${extension}`;
      used.add(fold(candidate));
      const output = join(destination, candidate);
      await copyFile(this.object(String(asset.hash)), output, constants.COPYFILE_EXCL);
      if (!await fileMatches(output, String(asset.hash), Number(asset.bytes)).catch(() => false)) {
        await rm(output, { force: true });
        throw new Error(`原件校验失败，无法导出 ${asset.name}`);
      }
      outputs.push(output);
    }
    return outputs;
  }

  static async points(root: string) {
    const dir = join(root, historyName);
    const entries = await readdir(dir, { withFileTypes: true }).catch(e => {
      if (e.code === 'ENOENT') return [];
      throw e;
    });
    return entries.filter(entry => entry.isDirectory() && generation.test(entry.name))
      .map(entry => entry.name).sort().reverse();
  }

  historyObject(hash: string, root = this.root) {
    if (!hashPattern.test(hash)) throw new Error('原件校验值无效');
    return join(root, historyName, 'objects', hash.slice(0, 2), hash);
  }

  async saveObject(hash: string, bytes: number, root = this.root) {
    const live = this.object(hash);
    const saved = this.historyObject(hash,root);
    const stamp = async (path: string) => {
      const s = await lstat(path, { bigint: true });
      if (!s.isFile() || s.size !== BigInt(bytes)) throw new Error('原件或恢复副本异常，请校验图库');
      return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join('/');
    };
    const original = await stamp(live);
    let copy = await stamp(saved).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (copy && this.verified.get(saved) === original + ':' + copy) return;
    if (copy) {
      if (original === copy || !await fileMatches(saved, hash, bytes)) throw new Error('恢复副本校验失败，请先进行独立备份');
      if (!await fileMatches(live, hash, bytes)) throw new Error('原件已损坏，请校验图库');
    } else {
      await ensureFolder(dirname(saved));
      const temp = saved + '.' + uid();
      try {
        await verifiedCopy(live, temp, hash, bytes);
        // Both files are on the backup volume. Removable exFAT disks may lack hard links.
        try { await link(temp,saved); }
        catch (error) {
          if (!['ENOTSUP','EOPNOTSUPP','EPERM','ENOSYS','EINVAL'].includes(error.code)) throw error;
          if (await lstat(saved).catch(e=>{if(e.code!=='ENOENT') throw e;})) throw error;
          await rename(temp,saved);
        }
      } finally { await rm(temp, {force:true}); }
      copy = await stamp(saved);
    }
    this.verified.set(saved, original + ':' + copy);
  }

  // One independent copy per hash. Only retire bytes referenced exclusively by expired points.
  async rotate(dir: string, points: string[]) {
    if (points.length <= 20) return;
    const keep = new Set<string>();
    const expired: any[] = [];
    for (const [i, point] of points.entries()) {
      const folder = join(dir, point);
      const manifest = JSON.parse(await readFile(join(folder, 'shitu-backup.json'), 'utf8'));
      if (!manifest.automatic || !readableFormats.includes(manifest.format) || !Array.isArray(manifest.objects) ||
          (await readdir(folder)).length !== 2 || await digest(join(folder,filename)) !== manifest.databaseHash)
        throw new Error('历史记录异常，已停止清理旧版本');
      const snapshot = new DatabaseSync(join(folder,filename),{readOnly:true,allowExtension:false});
      try {
        snapshot.exec('PRAGMA trusted_schema=OFF');
        if (JSON.stringify(snapshot.prepare('SELECT hash,bytes FROM asset ORDER BY hash').all()) !== JSON.stringify(manifest.objects))
          throw new Error('历史清单与数据库不符，已保留旧版本');
      } finally { snapshot.close(); }
      if (i < 20) for (const item of manifest.objects) keep.add(item.hash);
      else expired.push({folder, objects:manifest.objects});
    }
    for (const { folder, objects } of expired) {
      const retired = folder + '.retired';
      await rename(folder, retired);
      await rm(join(retired,filename));
      await rm(join(retired,'shitu-backup.json'));
      await rmdir(retired);
      for (const {hash} of objects) if (!keep.has(hash)) {
        const file = this.historyObject(hash,dirname(dir));
        await ensureFolder(dirname(file));
        await rm(file, {force:true});
        this.verified.delete(file);
      }
    }
  }

  async checkpoint(root:string) {
    const dir = join(root,historyName);
    await ensureFolder(dir);
    await ensureFolder(join(dir,'objects'));
    const points = await Library.points(root);
    let point = points[0] ?? '';
    const target = await this.backup(dir,true,point);
    const prior = join(dir,point);
    if (point && await digest(join(prior,filename)).catch(() => '') === await digest(join(target,filename))
        && await digest(join(prior,'shitu-backup.json')).catch(() => '') === await digest(join(target,'shitu-backup.json'))) {
      await rm(target,{recursive:true});
    } else {
      point = basename(target);
      points.unshift(point);
    }
    await this.rotate(dir,points);
    return point;
  }

  async configureExternal(parent:string) {
    parent = await realpath(parent);
    await safeDestination(parent);
    if (within(this.root,parent)) throw new Error('请选择当前图库外的位置');
    const token = uid();
    const root = join(parent,'拾图自动备份-'+token);
    await mkdir(root);
    await writeFile(join(root,'.shitu-target'),token,{flag:'wx',flush:true});
    const point = await this.checkpoint(root);
    return {root,token,point};
  }

  async syncExternal(force=false) {
    const target = this.external;
    if (!target) return;
    try {
      await this.checkOnline();
      const changes = Number(this.db.prepare('SELECT total_changes() n').get().n);
      if (!jobId.test(target.token) || !(await lstat(target.root)).isDirectory() ||
          await realpath(target.root) !== target.root ||
          await readFile(join(target.root,'.shitu-target'),'utf8') !== target.token)
        throw new Error('备份盘标识不匹配，请接入原备份盘');
      if (!force && !this.externalError && this.externalChanges===changes) return;
      if (force || this.externalError) this.verified.clear();
      this.externalPoint = await this.checkpoint(target.root);
      this.externalChanges = changes;
      this.externalError = '';
    } catch (e) {
      this.externalError = e.code==='ENOENT' ? '备份盘未连接或目录已移走，重新连接后自动重试' : message(e);
    }
  }

  async protect(force = false) {
    try {
      const changes = Number(this.db.prepare('SELECT total_changes() n').get().n);
      if (force || this.protectionError || this.savedChanges !== changes) {
        await this.checkOnline();
        if (force) this.verified.clear();
        this.lastPoint = await this.checkpoint(this.root);
        this.savedChanges = changes;
        this.protectionError = '';
      }
    } catch (e) { this.protectionError = message(e); }
    await this.syncExternal(force);
  }

  async audit() {
    await this.checkOnline();
    checkDb(this.db);
    const rows = this.db.prepare('SELECT name,hash,bytes FROM asset').all();
    let bad = 0;
    for (const {name,hash,bytes} of rows) {
      const ok = await fileMatches(this.object(String(hash)),String(hash),Number(bytes)).catch(() => false);
      if (!ok) {
        bad++;
        this.db.prepare(`INSERT INTO job(id,name,hash,bytes,phase,error)
          SELECT ?,?,?,?,'needs-repair','原件缺失或校验失败'
          WHERE NOT EXISTS(SELECT 1 FROM job WHERE hash=? AND phase='needs-repair')`).run(uid(),name,hash,bytes,hash);
      }
    }
    await this.protect(true);
    return { checked:rows.length, bad };
  }

  async recoverOriginal(id: string) {
    const issue = this.issues().find(item => item.id === id);
    if (!issue) throw new Error('未找到待修复项');
    await this.repair(id,this.historyObject(String(issue.hash)));
    await this.protect(true);
  }

  async backup(destination: string, automatic = false, previous = '', upgrading = false) {
    await this.checkOnline();
    if (!automatic && !(upgrading && destination === this.root)) await safeDestination(destination);
    const target = join(destination, automatic ? String(Math.max(Date.now(), Number(previous.slice(0,13))+1)) + '-' + uid() : upgrading ? `升级前备份-${uid()}` : `拾图备份-${uid()}`);
    const stage = target + '.partial';
    await mkdir(stage);
    try {
      await sqliteBackup(this.db, join(stage, filename));
      const snapshot = new DatabaseSync(join(stage, filename));
      let rows;
      try {
        snapshot.exec('PRAGMA trusted_schema=OFF; DELETE FROM job;');
        checkDb(snapshot);
        rows = snapshot.prepare('SELECT hash,bytes FROM asset ORDER BY hash').all();
      } finally { snapshot.close(); }
      let failure: Error | undefined;
      for (const asset of rows) {
        const hash = String(asset.hash);
        if (automatic) {
          try { await this.saveObject(hash, Number(asset.bytes),dirname(destination)); }
          catch (error) {
            if (['ENOSPC','ENODEV','EIO'].includes(error.code)) throw error;
            failure ??= error;
          }
        }
        else {
          const output = join(stage, 'objects', hash.slice(0, 2), hash);
          await mkdir(dirname(output), { recursive: true });
          await verifiedCopy(this.object(hash), output, hash, Number(asset.bytes));
        }
      }
      if (failure) throw failure;
      const manifest = { format: Number(this.db.prepare('PRAGMA user_version').get().user_version), automatic, databaseHash: await digest(join(stage, filename)), objects: rows };
      await writeFile(join(stage, 'shitu-backup.json'), JSON.stringify(manifest), { flag: 'wx', flush: true });
      await rename(stage, target);
      return target;
    } catch (error) { await rm(stage, { recursive: true, force: true }); throw error; }
  }

  static async restore(source: string, destination: string) {
    const manifest = JSON.parse(await readFile(join(source, 'shitu-backup.json'), 'utf8'));
    if (!readableFormats.includes(manifest.format) || !Array.isArray(manifest.objects)) throw new Error('不支持此备份版本');
    await safeDestination(destination);
    if (manifest.automatic && (basename(dirname(source)) !== historyName || !generation.test(basename(source))))
      throw new Error('恢复点必须和本地备份原件放在一起');
    if (destination === source || (await readdir(destination)).length) throw new Error('请选择空文件夹恢复');
    const target = join(destination, '拾图素材库');
    const stage = join(destination, '.restore-' + uid());
    await mkdir(stage);
    try {
      await copyFile(join(source, filename), join(stage, filename));
      if (await digest(join(stage, filename)) !== manifest.databaseHash) throw new Error('备份校验失败');
      const db = new DatabaseSync(join(stage, filename), { readOnly: true, allowExtension: false });
      try {
        db.exec('PRAGMA trusted_schema=OFF');
        checkDb(db);
        if (manifest.format===format) checkTree(db);
        if (db.prepare('PRAGMA application_id').get().application_id !== applicationId ||
            db.prepare('PRAGMA user_version').get().user_version !== manifest.format ||
            JSON.stringify(db.prepare('SELECT hash,bytes FROM asset ORDER BY hash').all()) !== JSON.stringify(manifest.objects)) {
          throw new Error('备份内容与清单不符');
        }
      } finally { db.close(); }
      for (const asset of manifest.objects) {
        if (!hashPattern.test(asset.hash)) throw new Error('备份路径无效');
        const relative = join('objects', asset.hash.slice(0, 2), asset.hash);
        const output = join(stage, relative);
        await mkdir(dirname(output), { recursive: true });
        await verifiedCopy(join(manifest.automatic ? dirname(source) : source, relative), output, asset.hash, asset.bytes);
      }
      await rename(stage, target);
      return target;
    } catch (error) { await rm(stage, { recursive: true, force: true }); throw error; }
  }
}
