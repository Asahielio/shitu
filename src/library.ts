import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { hostname } from 'node:os';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const filename = 'library.sqlite';
const format = 2;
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
    if (samePath(await realpath(path), libraryRoot)) return;
    for (const child of await readdir(path)) yield* files(join(path, child), libraryRoot);
  }
}

const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const jobId = /^[a-f0-9-]{36}$/i;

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

const schema = `
CREATE TABLE asset (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, original TEXT NOT NULL,
  type TEXT NOT NULL, bytes INTEGER NOT NULL, added INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', trashed INTEGER NOT NULL DEFAULT 0);
CREATE TABLE collection (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE membership (asset TEXT REFERENCES asset(id), collection TEXT REFERENCES collection(id) ON DELETE CASCADE, PRIMARY KEY(asset, collection));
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
  undoAction?: () => void;

  constructor(root: string, db: DatabaseSync, unlock: () => Promise<void>) {
    this.root = root;
    this.db = db;
    this.unlock = unlock;
    db.function('fold', { deterministic: true }, fold);
  }

  static async open(root: string, create = false, confirmLegacy?: () => Promise<boolean>) {
    root = await realpath(root);
    if (create && (await readdir(root)).length) throw new Error('请选择空文件夹创建素材库');
    if (!create) await lstat(join(root, filename));
    const unlock = await ownLock(root, confirmLegacy);
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(join(root, filename), { timeout: 3000 });
      if (create) {
        transaction(db, () => db.exec(`PRAGMA application_id=${applicationId}; ${schema}
          ALTER TABLE asset ADD COLUMN source_mtime INTEGER; PRAGMA user_version=${format};`));
      } else {
        const identity = db.prepare('PRAGMA application_id').get().application_id;
        const version = Number(db.prepare('PRAGMA user_version').get().user_version);
        if (identity !== applicationId || version < 1 || version > format) throw new Error('不支持此素材库版本');
        if (version === 1) {
          await sqliteBackup(db, join(root, `before-v2-${uid()}.sqlite`));
          transaction(db, () => db.exec('ALTER TABLE asset ADD COLUMN source_mtime INTEGER; PRAGMA user_version=2;'));
        }
      }
      db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;');
      await mkdir(join(root, 'objects'), { recursive: true });
      await mkdir(join(root, 'staging'), { recursive: true });
      const library = new Library(root, db, unlock);
      await library.flushDeleted();
      await library.recover();
      return library;
    } catch (error) {
      db?.close();
      await unlock().catch(() => {});
      throw error;
    }
  }

  async close() { this.db.close(); await this.unlock(); }

  object(hash: string) {
    if (!hashPattern.test(hash)) throw new Error('无效的素材校验值');
    return join(this.root, 'objects', hash.slice(0, 2), hash);
  }

  async checkOnline() {
    if (!(await stat(join(this.root, filename))).isFile()) throw new Error('素材库已离线');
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
      if (!existing?.trashed && job.collection) this.db.prepare(
        'INSERT OR IGNORE INTO membership SELECT ?,id FROM collection WHERE id=?').run(id, job.collection);
      this.db.prepare("UPDATE job SET phase='done',error=NULL WHERE id=?").run(job.id);
      return existing ? (existing.trashed ? 'trashed' : 'duplicate') : 'added';
    });
  }

  async place(job: any, verifiedStaging = false) {
    const staging = join(this.root, 'staging', job.id);
    const target = this.object(job.hash);
    await mkdir(dirname(target), { recursive: true });
    const prior = await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (prior) {
      if (!await fileMatches(target, job.hash, job.bytes)) throw new OriginalError('库内原件校验失败');
      await rm(staging, { force: true });
    } else {
      const valid = verifiedStaging || await fileMatches(staging, job.hash, job.bytes).catch(error => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      if (!valid) throw new OriginalError('暂存原件缺失或校验失败');
      await rename(staging, target);
    }
  }

  async recover() {
    for (const job of this.db.prepare("SELECT * FROM job WHERE phase IN ('copying','ready')").all()) {
      if (!/^[0-9a-f-]{36}$/i.test(String(job.id))) throw new Error('无效的任务标识');
      if (job.phase === 'ready') {
        try {
          await this.place(job);
          this.finish(job);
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
      await mkdir(dirname(target), { recursive: true });
      await rename(stage, target);
      const related = this.db.prepare("SELECT * FROM job WHERE hash=? AND phase='needs-repair'").all(hash);
      for (const row of related) {
        this.finish(row);
        if (jobId.test(String(row.id))) await rm(join(this.root, 'staging', String(row.id)), { force: true });
      }
    } finally { await rm(stage, { force: true }); }
  }

  async import(paths: string[], collection: string | null, progress: (update: any) => void, stopped: () => boolean) {
    await this.checkOnline();
    const result = { added: 0, duplicate: 0, trashed: 0, cancelled: false, failures: [] as any[] };
    for (const path of paths) {
      if (stopped()) { result.cancelled = true; break; }
      try {
        const canonical = await realpath(path);
        if (samePath(canonical, this.root)) throw new Error('不能导入当前素材库');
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
            await this.place(job, true);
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

  list({ query = '', collection = '', trash = false, type = '', since = '' } = {}) {
    const clauses = ['a.trashed=?'];
    const params: any[] = [Number(trash)];
    if (collection) { clauses.push('EXISTS(SELECT 1 FROM membership m WHERE m.asset=a.id AND m.collection=?)'); params.push(collection); }
    if (type) { clauses.push('a.type=?'); params.push(type); }
    if (since !== '' && Number.isFinite(since)) { clauses.push('a.added>=?'); params.push(since); }
    for (const term of fold(query).trim().split(/\s+/).filter(Boolean).slice(0, 20)) {
      clauses.push('(instr(fold(a.name),?) OR instr(fold(a.note),?) OR EXISTS(SELECT 1 FROM tag WHERE asset=a.id AND instr(norm,?)))');
      params.push(term, term, term);
    }
    return this.db.prepare(`SELECT a.*, (SELECT json_group_array(value) FROM tag WHERE asset=a.id) tags
      FROM asset a WHERE ${clauses.join(' AND ')} ORDER BY added DESC,id`).all(...params).map(a => ({ ...a, tags: JSON.parse(a.tags) }));
  }

  navigation() {
    return { collections: this.db.prepare(`SELECT c.id,c.name,count(a.id) AS total
      FROM collection c LEFT JOIN membership m ON c.id=m.collection
      LEFT JOIN asset a ON m.asset=a.id AND a.trashed=0
      GROUP BY c.id ORDER BY c.name`).all(),
      types: this.db.prepare("SELECT DISTINCT type FROM asset WHERE type<>'' ORDER BY type").all().map(a => a.type),
      tags: this.db.prepare('SELECT min(value) value FROM tag GROUP BY norm ORDER BY norm').all().map(a => a.value) };
  }

  collection(name: string) {
    name = name.trim().slice(0, 150);
    if (!name) throw new Error('请输入分组名称');
    const id = uid();
    this.db.prepare('INSERT INTO collection VALUES(?,?)').run(id, name);
    this.undoAction = () => this.db.prepare('DELETE FROM collection WHERE id=?').run(id);
    return id;
  }

  removeCollection(id: string) {
    const row = this.db.prepare('SELECT * FROM collection WHERE id=?').get(id);
    if (!row) return;
    const members = this.db.prepare('SELECT asset FROM membership WHERE collection=?').all(id);
    this.db.prepare('DELETE FROM collection WHERE id=?').run(id);
    this.undoAction = () => {
      this.db.prepare('INSERT INTO collection VALUES(?,?)').run(id, row.name);
      for (const member of members) this.db.prepare('INSERT INTO membership VALUES(?,?)').run(member.asset, id);
    };
  }

  edit(ids: string[], change: any) {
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
    if (!this.undoAction) return false;
    transaction(this.db, this.undoAction);
    this.undoAction = undefined;
    return true;
  }

  async purge(ids: string[]) {
    await this.checkOnline();
    const targets = [...new Set(ids)].map(id => this.asset(id));
    if (targets.some(row => row.trashed !== 1)) throw new Error('只能永久删除回收站里的素材');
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
    return { removed: targets.length, pending: await this.flushDeleted() };
  }

  async flushDeleted() {
    const jobs = this.db.prepare("SELECT id,hash,phase FROM job WHERE phase IN ('purge-object','purge-staging')").all();
    let pending = 0;
    for (const job of jobs) {
      try {
        const hash = String(job.hash);
        if (job.phase === 'purge-staging') {
          if (!jobId.test(String(job.id))) throw new Error('无效的任务标识');
          await rm(join(this.root, 'staging', String(job.id)), { force: true });
        } else if (!this.db.prepare('SELECT 1 FROM asset WHERE hash=?').get(hash)) {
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

  async backup(destination: string) {
    await this.checkOnline();
    const target = join(destination, `拾图备份-${uid()}`);
    const stage = target + '.partial';
    await mkdir(stage);
    try {
      await sqliteBackup(this.db, join(stage, filename));
      const snapshot = new DatabaseSync(join(stage, filename));
      let rows;
      try {
        snapshot.exec('DELETE FROM job;');
        rows = snapshot.prepare('SELECT hash,bytes FROM asset ORDER BY hash').all();
      } finally { snapshot.close(); }
      for (const asset of rows) {
        const hash = String(asset.hash);
        const output = join(stage, 'objects', hash.slice(0, 2), hash);
        await mkdir(dirname(output), { recursive: true });
        await copyFile(this.object(hash), output);
        if (await digest(output) !== hash) throw new Error('备份原件校验失败');
      }
      const manifest = { format, databaseHash: await digest(join(stage, filename)), objects: rows };
      await writeFile(join(stage, 'shitu-backup.json'), JSON.stringify(manifest, null, 2));
      await rename(stage, target);
      return target;
    } catch (error) { await rm(stage, { recursive: true, force: true }); throw error; }
  }

  static async restore(source: string, destination: string) {
    const manifest = JSON.parse(await readFile(join(source, 'shitu-backup.json'), 'utf8'));
    if (![1, format].includes(manifest.format) || !Array.isArray(manifest.objects)) throw new Error('不支持此备份版本');
    if (destination === source || (await readdir(destination)).length) throw new Error('请选择空文件夹恢复');
    const target = join(destination, '拾图素材库');
    const stage = join(destination, '.restore-' + uid());
    await mkdir(stage);
    try {
      await copyFile(join(source, filename), join(stage, filename));
      if (await digest(join(stage, filename)) !== manifest.databaseHash) throw new Error('备份校验失败');
      const db = new DatabaseSync(join(stage, filename), { readOnly: true, allowExtension: false });
      try {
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
        await copyFile(join(source, relative), output);
        if (await digest(output) !== asset.hash) throw new Error('备份原件校验失败');
      }
      await rename(stage, target);
      return target;
    } catch (error) { await rm(stage, { recursive: true, force: true }); throw error; }
  }
}
