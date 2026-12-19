const { contextBridge, ipcRenderer, webUtils } = require('electron');
const invoke = channel => (...args) => ipcRenderer.invoke(channel, ...args);
contextBridge.exposeInMainWorld('shitu', {
  state: invoke('state'), chooseLibrary: invoke('choose-library'), closeLibrary: invoke('close-library'),
  reorder: invoke('reorder'), browse: invoke('browse'), chooseImport: invoke('choose-import'), retry: invoke('retry'),
  drop: (files, collection, epoch) => {
    const paths = files.map(file => webUtils.getPathForFile(file)).filter(Boolean);
    if (!paths.length) throw new Error('无法读取拖入的文件，请使用「导入文件」');
    return ipcRenderer.invoke('drop-import', paths, collection, epoch);
  },
  imageOutput: invoke('image-output'),
  repair: invoke('repair'),
  cancel: invoke('cancel-import'), edit: invoke('edit'), collection: invoke('collection'),
  changeCollection: invoke('change-collection'), dissolution: invoke('dissolution'),
  removeCollection: invoke('remove-collection'), undo: invoke('undo'), purge: invoke('purge'), export: invoke('export'),
  prepareDrag: invoke('prepare-drag'), startDrag: token => ipcRenderer.send('drag-out', token),
  findLibraries: invoke('find-libraries'), openFound: invoke('open-found'),
  setBackup:invoke('set-backup'), externalHistory:invoke('external-history'),
  scan:invoke('scan'),cancelScan:invoke('cancel-scan'),selectScan:invoke('select-scan'),
  protectionChange:callback=>ipcRenderer.on('protection-change',()=>callback()),
  history: invoke('history'), restorePoint: invoke('restore-point'),
  audit: invoke('audit'), recoverOriginal: invoke('recover-original'),
  backup: invoke('backup'), restore: invoke('restore'), openImage: invoke('open-image'),
  onProgress: callback => ipcRenderer.on('progress', (_event, value) => callback(value)),
});
