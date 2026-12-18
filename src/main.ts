import { app, clipboard, ClipboardItem, BrowserWindow, dialog, ipcMain, Menu, nativeImage, protocol, session, shell } from 'electron';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Library, message } from './library.js';
import { randomUUID } from 'node:crypto';

protocol.registerSchemesAsPrivileged([{ scheme: 'shitu-media', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
app.setPath('userData', process.env.SHITU_SMOKE_PROFILE || app.getPath('userData'));
app.setName('拾图');
app.commandLine.appendSwitch('lang', 'zh-CN');
app.commandLine.appendSwitch('disable-background-networking');
const entry = new URL('./index.html', import.meta.url);
let win: BrowserWindow;
let library: Library | undefined;
let chain = Promise.resolve();
let importing = false;
let cancelled = false;
let requestedDrag = '';
let pendingDrag: { token: string, id: string, paths: string[] } | undefined;
let retryBatch: { id: string, epoch: number, collection: string | null, paths: string[] } | undefined;
let startupError = '';
const runningThumbs = new Map<string, Promise<Buffer | undefined>>();
let dragRoot: string;
let mediaTail = Promise.resolve();
let mediaEpoch = 0;
let quitting = false;

function enqueue(operation: () => any) {
  const next = chain.then(operation);
  chain = next.then(() => {}, () => {});
  return next;
}
function current() {
  if (!library) throw new Error('请先打开素材库');
  return library;
}
function trusted(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) {
  return event.sender === win?.webContents && event.senderFrame?.url === entry.href;
}
function handler(name: string, action: (...args: any[]) => any, serialized = false) {
  ipcMain.handle(name, (event, ...args) => {
    if (!trusted(event)) throw new Error('操作不可用');
    const run = async () => {
      try { return await action(...args); }
      catch (error) { throw new Error(message(error)); }
    };
    return serialized ? enqueue(run) : run();
  });
}
async function pick(properties: Electron.OpenDialogOptions['properties'], title: string) {
  const result = await dialog.showOpenDialog(win, {
    properties, title, buttonLabel: title.startsWith('导入') ? '导入' : title.startsWith('打开') ? '打开' : '选择',
  });
  return result.canceled ? [] : result.filePaths;
}
async function setLibrary(path: string, create = false, interactive = false) {
  if (library?.root === path) return true;
  const confirm = interactive ? async () => {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning', message: '素材库可能仍在使用',
      detail: '请先退出其他正在使用此库的拾图，再继续打开。',
      buttons: ['取消', '已退出，继续打开'], defaultId: 0, cancelId: 0,
    });
    return response === 1;
  } : undefined;
  const next = await Library.open(path, create, confirm);
  const old = library;
  library = next;
  mediaEpoch++;
  pendingDrag = undefined;
  retryBatch = undefined;
  startupError = '';
  if (old) await old.close();
  await writeFile(join(app.getPath('userData'), 'last-library.json'), JSON.stringify({ path: next.root }));
  return true;
}
function progress(value: any) { if (!win.isDestroyed()) win.webContents.send('progress', value); }

function imageKind(data: Buffer, maxPixels = 120_000_000) {
  let width = 0;
  let height = 0;
  let type: string;
  if (data.length >= 24 && data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) {
    type = 'image/png'; width = data.readUInt32BE(16); height = data.readUInt32BE(20);
  } else if (data[0] === 255 && data[1] === 216 && data[2] === 255) {
    type = 'image/jpeg';
    for (let i = 2; i + 8 < data.length && data[i] === 255;) {
      while (data[i] === 255) i++;
      const marker = data[i++];
      if (marker === 218 || marker === 217 || i + 2 > data.length) break;
      const length = data.readUInt16BE(i);
      if (length < 2 || i + length > data.length) break;
      if ([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker) && length >= 8) {
        height = data.readUInt16BE(i + 3); width = data.readUInt16BE(i + 5); break;
      }
      i += length;
    }
  } else return;
  if (width > 0 && height > 0 && width * height <= maxPixels && Math.max(width,height) <= 65535) return type;
}

function thumbnail(path: string, key: string) {
  const existing = runningThumbs.get(key);
  if (existing) return existing;
  const operation = mediaTail.then(async () => {
    const directory = join(app.getPath('userData'), 'thumbs-v1');
    const cache = join(directory, key + '.png');
    try { return await readFile(cache); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const file = await stat(path);
    if (file.size > 25 * 1024 * 1024) return;
    const encoded = await readFile(path);
    if (!imageKind(encoded, 16_000_000)) return;
    const image = nativeImage.createFromBuffer(encoded);
    if (image.isEmpty()) return;
    const { width, height } = image.getSize();
    if (width > 50000 || height > 50000) return;
    const size = Math.min(1, 400 / Math.max(width, height));
    const data = image.resize({ width: Math.max(1, Math.round(width * size)), height: Math.max(1, Math.round(height * size)) }).toPNG();
    await mkdir(directory, { recursive: true });
    if ((await stat(directory)).isDirectory()) await writeFile(cache, data).catch(() => {});
    return data;
  });
  mediaTail = operation.then(() => {}, () => {});
  runningThumbs.set(key, operation);
  void operation.finally(() => runningThumbs.delete(key)).catch(() => {});
  return operation;
}

async function runImport(paths: string[], collection: string | null) {
  if (!paths.length) return;
  importing = true;
  cancelled = false;
  try {
    const result = await current().import(paths, collection, progress, () => cancelled);
    const batchId = randomUUID();
    retryBatch = { id: batchId, epoch: mediaEpoch, collection, paths: result.failures.map(a => a.source) };
    return { ...result, batchId, failures: result.failures.map(a => ({ name: a.source.split(/[\\/]/).pop(), reason: a.reason })) };
  } finally { importing = false; }
}

app.whenReady().then(async () => {
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  const mac = process.platform === 'darwin';
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ label: '拾图', submenu: [
      { label: '关于拾图', role: 'about' }, { type: 'separator' },
      { label: '隐藏拾图', role: 'hide' }, { label: '隐藏其他应用', role: 'hideOthers' },
      { label: '显示全部', role: 'unhide' }, { type: 'separator' }, { label: '退出拾图', role: 'quit' },
    ] }] : [{ label: '文件', submenu: [{ label: '退出拾图', role: 'quit' }] }]),
    { label: '编辑', submenu: [
      { label: '撤销输入', role: 'undo' }, { label: '重做输入', role: 'redo' }, { type: 'separator' },
      { label: '剪切', role: 'cut' }, { label: '复制', role: 'copy' }, { label: '粘贴', role: 'paste' },
      { label: '全选', role: 'selectAll' },
    ] },
    { label: '窗口', submenu: [
      { label: '最小化', role: 'minimize' }, { label: '切换全屏', role: 'togglefullscreen' },
      { label: '关闭窗口', role: 'close' },
    ] },
  ]));
  app.setAboutPanelOptions({ applicationName: '拾图', applicationVersion: app.getVersion() });
  await mkdir(app.getPath('userData'), { recursive: true });
  const dragCache = join(app.getPath('userData'), 'drag-cache');
  await mkdir(dragCache, { recursive: true, mode: 0o700 });
  for (const item of await readdir(dragCache, { withFileTypes: true })) {
    if (!item.isDirectory() || !/^session-[a-zA-Z0-9]+$/.test(item.name)) continue;
    const path = join(dragCache, item.name);
    const info = await stat(path).catch(() => undefined);
    if (info && Date.now() - info.mtimeMs > 7 * 86400000) await rm(path, { recursive: true, force: true }).catch(() => {});
  }
  dragRoot = await mkdtemp(join(dragCache, 'session-'));
  session.defaultSession.setPermissionRequestHandler((_web, _name, callback) => callback(false));
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (_details, callback) => callback({ cancel: true }));
  protocol.handle('shitu-media', async request => {
    try {
      const url = new URL(request.url);
      const id = url.pathname.slice(1);
      if (!/^[a-f0-9-]{36}$/.test(id) || url.searchParams.get('v') !== String(mediaEpoch)) return new Response(null, { status: 404 });
      const db = current();
      const item = db.asset(id);
      if (db.issues().some(issue => issue.asset === id)) return new Response(null, { status: 409 });
      const type = String(item.type);
      if (!['jpg', 'jpeg', 'png'].includes(type)) return new Response(null, { status: 415 });
      const path = db.object(String(item.hash));
      if (url.hostname === 'preview') {
        if (Math.max(Number(item.bytes), (await stat(path)).size) > 100 * 1024 * 1024) return new Response(null, { status: 413 });
        const file = await readFile(path);
        const type = imageKind(file);
        if (!type) return new Response(null, { status: 415 });
        return new Response(file, { headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' } });
      }
      const image = await thumbnail(path, String(item.hash));
      return image ? new Response(image, { headers: { 'Content-Type': 'image/png' } }) : new Response(null, { status: 404 });
    } catch { return new Response(null, { status: 404 }); }
  });
  handler('image-output', async (id, epoch, mode, bytes) => {
    if (epoch !== mediaEpoch) throw new Error('素材库已切换');
    const db = current();
    const source = db.asset(id);
    if (!(bytes instanceof Uint8Array) || bytes.length > 100 * 1024 * 1024) throw new Error('请先缩小图片');
    const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (imageKind(data) !== 'image/png' || data.readUInt32BE(16) * data.readUInt32BE(20) > 32000000)
      throw new Error('图片无效或尺寸过大');
    if (mode === 'copy') {
      // Electron 45 writes MIME-typed items asynchronously.
      const png = new Blob([data], { type: 'image/png' });
      try {
        await clipboard.write([new ClipboardItem({ 'image/png': png })]);
      } catch {
        throw new Error('复制失败，请重试或另存副本');
      }
      return '已复制到剪贴板';
    }
    if (mode !== 'save' || source.trashed) throw new Error('请先恢复原件');
    const dir = await mkdtemp(join(dragRoot, 'edit-'));
    try {
      const stem = String(source.name).replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N} _-]/gu, '_').slice(0,48);
      const path = join(dir, stem + '-编辑.png');
      await writeFile(path, data, { flag: 'wx' });
      const result = await db.import([path], null, () => {}, () => false);
      if (!result.added && !result.duplicate) throw new Error(result.trashed ? '相同图片已在回收站' : '保存失败，请检查磁盘空间');
      return result.added ? '已存入「全部素材」' : '库中已有相同图片';
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, true);
  handler('state', () => ({ startupError, issues: library?.issues().map(({ id, name, error }) => ({ id, name, error })) ?? [], name: library?.root.split(/[\\/]/).pop(), epoch: mediaEpoch, importing, ...library?.navigation() }));
  handler('choose-library', async (create) => {
    const [path] = await pick(['openDirectory', 'createDirectory'], create ? '选择空文件夹新建库' : '打开素材库');
    return path ? setLibrary(path, Boolean(create), true) : false;
  }, true);
  handler('close-library', async () => {
    const old = library;
    library = undefined;
    retryBatch = undefined;
    pendingDrag = undefined;
    mediaEpoch++;
    await old?.close();
    await rm(join(app.getPath('userData'), 'last-library.json'), { force: true });
  }, true);
  handler('browse', filters => library?.list(filters) ?? []);
  handler('choose-import', async (folders, collection) => runImport(await pick(
    [folders ? 'openDirectory' : 'openFile', 'multiSelections'], folders ? '导入文件夹' : '导入文件'), collection), true);
  handler('drop-import', (paths, collection) => runImport(paths, collection), true);
  handler('retry', (batch, indexes) => {
    const task = retryBatch;
    if (!task || task.id !== batch || task.epoch !== mediaEpoch) throw new Error('请重新导入');
    return runImport(indexes.map(i => task.paths[i]).filter(Boolean), task.collection);
  }, true);
  handler('repair', async id => {
    const [source] = await pick(['openFile'], '选择原件');
    if (!source) return false;
    await current().repair(id, source);
    return true;
  }, true);
  handler('cancel-import', () => { cancelled = true; });
  handler('edit', async (ids, change, epoch) => {
    if (epoch !== undefined && epoch !== mediaEpoch) throw new Error('素材库已切换，请重新选择');
    await current().checkOnline();
    current().edit(ids, change);
  }, true);
  handler('collection', async name => { await current().checkOnline(); return current().collection(name); }, true);
  handler('remove-collection', async id => { await current().checkOnline(); current().removeCollection(id); }, true);
  handler('undo', async () => { await current().checkOnline(); return current().undo(); }, true);
  handler('purge', async (ids, epoch) => {
    if (epoch !== mediaEpoch) throw new Error('素材库已切换，请重新选择');
    pendingDrag = undefined;
    requestedDrag = '';
    return current().purge(ids);
  }, true);
  handler('export', async ids => {
    const [destination] = await pick(['openDirectory', 'createDirectory'], '导出原件');
    return destination ? (await current().export(ids, destination)).length : 0;
  }, true);
  handler('prepare-drag', async (id, ids, token) => {
    requestedDrag = token;
    const db = current();
    const dir = await mkdtemp(join(dragRoot, 'items-'));
    try {
      const paths = await db.export(ids, dir);
      if (db !== library || requestedDrag !== token) throw new Error('请重新拖出');
      pendingDrag = { id, token, paths };
      return token;
    } catch (error) { await rm(dir, { recursive: true, force: true }); throw error; }
  }, true);
  ipcMain.on('drag-out', (event, token) => {
    if (!trusted(event) || pendingDrag?.token !== token) return;
    const icon = nativeImage.createFromPath(fileURLToPath(new URL('./icon.png', import.meta.url))).resize({ width: 48 });
    event.sender.startDrag({ file: pendingDrag.paths[0], files: pendingDrag.paths, icon });
  });
  handler('backup', async () => {
    const [destination] = await pick(['openDirectory', 'createDirectory'], '选择备份存放位置');
    return destination ? current().backup(destination) : null;
  }, true);
  handler('restore', async () => {
    const [source] = await pick(['openDirectory'], '选择拾图备份文件夹');
    if (!source) return false;
    const [destination] = await pick(['openDirectory', 'createDirectory'], '选择空文件夹恢复素材库');
    return destination ? setLibrary(await Library.restore(source, destination)) : false;
  }, true);
  handler('open-image', async id => {
    const a = current().asset(id);
    if (!['jpg','jpeg','png'].includes(String(a.type))) throw new Error('请先导出原件，再用对应应用打开');
    const target = await mkdtemp(join(dragRoot, 'preview-'));
    const [path] = await current().export([id], target);
    if (!/\.(jpg|jpeg|png)$/i.test(path)) throw new Error('请先导出原件');
    const error = await shell.openPath(path);
    if (error) throw new Error(error);
  }, true);
  try {
    const { path } = JSON.parse(await readFile(join(app.getPath('userData'), 'last-library.json'), 'utf8'));
    await setLibrary(path);
  } catch (error) { if (error.code !== 'ENOENT') startupError = message(error); }
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 790, minHeight: 590,
    icon: fileURLToPath(new URL('./icon.png', import.meta.url)),
    title: '拾图', backgroundColor: '#17191d',
    webPreferences: { preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  app.on('second-instance', () => { if (win.isMinimized()) win.restore(); win.focus(); });
  await win.loadURL(entry.href);
}).catch(error => { console.error(error.message); app.exit(1); });

app.on('window-all-closed', () => app.quit());
app.on('before-quit', event => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  cancelled = true;
  void chain.then(async () => { await library?.close(); }).catch(() => {})
    .finally(() => { app.quit(); });
});
