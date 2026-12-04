'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const call = (ch) => (...args) => ipcRenderer.invoke(ch, ...args);

contextBridge.exposeInMainWorld('api', {
  state: call('state'),
  saveSettings: call('settings:save'),
  download: call('download'),
  listFiles: call('files:list'),
  readFile: call('file:read'),
  createFile: call('file:create'),
  renameFile: call('file:rename'),
  deleteFile: call('file:delete'),
  fileRefs: call('file:refs'),
  writeFile: call('file:write'),
  pickImage: call('image:pick'),
  publish: call('publish'),
  listChanges: call('changes:list'),
  diffChange: call('changes:diff'),
  remoteTree: call('remote:tree'),
  remoteRead: call('remote:read'),
  openSite: call('open:site'),
  openTokenHelp: call('open:tokenHelp'),
  generateSshKey: call('ssh:generate'),
  openDeployKeys: call('open:deployKeys'),
  sshPrivateKey: call('ssh:private'),
  exportSshKey: call('ssh:export'),
  importSshKey: call('ssh:import'),
  newSite: call('sites:new'),
  switchSite: call('sites:switch'),
  discardSite: call('sites:discard'),
  removeSite: call('sites:remove'),
  listReleases: call('releases:list'),
  previewRelease: call('releases:preview'),
  restoreRelease: call('releases:restore'),
});
