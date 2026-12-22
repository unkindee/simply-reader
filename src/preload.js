'use strict'
const { contextBridge, ipcRenderer, webUtils } = require('electron')

contextBridge.exposeInMainWorld('api', {
  platform: process.platform, // 'win32', 'linux'…: for platform-specific fonts and wording
  chooseFiles: () => ipcRenderer.invoke('choose-files'),
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  readBook: p => ipcRenderer.invoke('read-book', p),
  getPendingFiles: () => ipcRenderer.invoke('get-pending-files'),
  onOpenFiles: cb => ipcRenderer.on('open-files', (_e, files) => cb(files)),
  // a save main couldn't write (a full disk, no permission): the text to show
  onSaveFailed: cb => ipcRenderer.on('save-failed', (_e, text) => cb(text)),
  pathForFile: file => webUtils.getPathForFile(file),
  library: {
    get: () => ipcRenderer.invoke('library-get'),
    upsert: (p, data) => ipcRenderer.invoke('library-upsert', p, data),
    remove: id => ipcRenderer.invoke('library-remove', id),
  },
  bookId: p => ipcRenderer.invoke('book-id', p),
  storeBooks: paths => ipcRenderer.invoke('store-books', paths),
  discardStored: p => ipcRenderer.invoke('discard-stored', p),
  chooseImage: () => ipcRenderer.invoke('choose-image'),
  backup: {
    info: () => ipcRenderer.invoke('backup-info'),
    create: prefs => ipcRenderer.invoke('backup-create', prefs),
    pick: () => ipcRenderer.invoke('backup-pick'),
    restore: file => ipcRenderer.invoke('backup-restore', file),
    auto: opts => ipcRenderer.invoke('backup-auto', opts),
    setPrefs: prefs => ipcRenderer.invoke('backup-prefs', prefs),
    show: which => ipcRenderer.invoke('backup-show', which),
  },
  stats: {
    get: () => ipcRenderer.invoke('stats-get'),
    add: entry => ipcRenderer.invoke('stats-add', entry),
  },
  goals: {
    get: () => ipcRenderer.invoke('goals-get'),
    set: goals => ipcRenderer.invoke('goals-set', goals),
  },
  searchBookInfo: opts => ipcRenderer.invoke('search-book-info', opts),
  fetchCoverImage: url => ipcRenderer.invoke('fetch-cover-image', url),
  lookupDefinition: word => ipcRenderer.invoke('lookup-definition', word),
  lookupWikipedia: (title, lang) => ipcRenderer.invoke('lookup-wikipedia', title, lang),
  settings: {
    get: () => ipcRenderer.invoke('settings-get'),
    set: s => ipcRenderer.invoke('settings-set', s),
  },
  showInFolder: p => ipcRenderer.invoke('show-in-folder', p),
  setFullscreen: on => ipcRenderer.invoke('set-fullscreen', on),
  getVersion: () => ipcRenderer.invoke('app-version'),
  checkUpdate: () => ipcRenderer.invoke('check-update'),
  // Windows: installed and portable copies update from the app (see 'install-update' in main)
  capabilities: { appUpdate: process.argv.includes('--sr-app-update') },
  installUpdate: async (version, onProgress) => {
    const h = (_e, p) => onProgress?.(p)
    ipcRenderer.on('update-progress', h)
    try { return await ipcRenderer.invoke('install-update', version) } finally { ipcRenderer.removeListener('update-progress', h) }
  },
  restartToUpdate: () => ipcRenderer.invoke('restart-to-update'),
  capture: rect => ipcRenderer.invoke('capture', rect),
  saveText: (name, text) => ipcRenderer.invoke('save-text', name, text),
  // sync between devices through Dropbox (src/shared/sync.mjs)
  sync: {
    info: () => ipcRenderer.invoke('sync-info'),
    connect: mode => ipcRenderer.invoke('sync-connect', mode),
    submitCode: code => ipcRenderer.invoke('sync-code', code),
    cancel: () => ipcRenderer.invoke('sync-cancel'),
    disconnect: opts => ipcRenderer.invoke('sync-disconnect', opts),
    now: (wait, retry) => ipcRenderer.invoke('sync-now', wait, retry),
    set: o => ipcRenderer.invoke('sync-set', o),
    reading: p => ipcRenderer.invoke('sync-reading', p),
    answerRemoval: (ok, id) => ipcRenderer.invoke('sync-answer', ok, id),
    onEvent: cb => ipcRenderer.on('sync-event', (_e, ev) => cb(ev)),
  },
})
