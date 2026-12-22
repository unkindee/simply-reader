'use strict'
const { app, BrowserWindow, ipcMain, dialog, protocol, net, shell, Menu, session } = require('electron')
const path = require('node:path')
const fs = require('node:fs/promises')
const crypto = require('node:crypto')
const { pathToFileURL, fileURLToPath } = require('node:url')
const files = require('./files')
// library rules shared with the Android version
const { LIBRARY_FIELDS, withoutStaleCover, ontoLatest, cleanGoals, applyStatsAdd, portableName, fitName, numbered, isPlainName, ymd, ymdhm,
  lookupTerm, definitionURL, wikipediaURL, coverURLAllowed, searchBookInfo, RELEASES_URL, latestRelease } = require('./shared/rules.mjs')

const SUPPORTED = ['.epub', '.mobi', '.azw3', '.azw', '.kf8', '.prc', '.fb2', '.fbz', '.cbz', '.pdf']
const isSupported = p => SUPPORTED.includes(path.extname(p).toLowerCase())
const APP_ROOT = path.join(__dirname, '..')
// development/testing only: run against a separate data folder
if (!app.isPackaged && process.env.SIMPLY_READER_APPDATA) {
  app.setPath('appData', process.env.SIMPLY_READER_APPDATA)
  app.setPath('userData', path.join(process.env.SIMPLY_READER_APPDATA, 'Simply Reader'))
} else if (!app.isPackaged && process.env.SIMPLY_READER_USER_DATA) app.setPath('userData', process.env.SIMPLY_READER_USER_DATA)
const DATA_DIR = app.getPath('userData')

// The app used to be called "Inkleaf Reader" and kept its data in a folder of that name.
// On the first start under the new name, move that folder here (or copy it, if the old
// app is still running and holds files open). Stored book paths are fixed up when the
// library loads (relocateLegacyPaths).
const LEGACY_DATA_DIR = path.join(app.getPath('appData'), 'Inkleaf Reader')
const LEGACY_BOOKS_DIR = path.join(LEGACY_DATA_DIR, 'books')
;(function moveLegacyData() {
  if (!app.isPackaged && process.env.SIMPLY_READER_USER_DATA) return
  const fss = require('node:fs')
  if (fss.existsSync(path.join(DATA_DIR, 'library.json')) || !fss.existsSync(path.join(LEGACY_DATA_DIR, 'library.json'))) return
  try {
    if (fss.existsSync(DATA_DIR)) fss.rmdirSync(DATA_DIR) // only if empty; otherwise copy below
    fss.renameSync(LEGACY_DATA_DIR, DATA_DIR)
  } catch {
    try { fss.cpSync(LEGACY_DATA_DIR, DATA_DIR, { recursive: true, force: false, errorOnExist: false }) }
    catch (e) { console.error('could not move the old Inkleaf Reader data', e) }
  }
})()
const LIBRARY_FILE = path.join(DATA_DIR, 'library.json')
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json')
const STATS_FILE = path.join(DATA_DIR, 'stats.json') // reading time per day and per book
// cover images live as files next to the library (not inside library.json, which is
// rewritten on every position save) and are served to the window as app://reader/__covers/<id>.jpg
const COVERS_DIR = path.join(DATA_DIR, 'covers')
const COVERS_ROUTE = '/__covers/'
// every book opened or imported is copied here, so the library keeps working after the
// original file is moved or deleted; removing a book from the library deletes its copy
const BOOKS_DIR = path.join(DATA_DIR, 'books')

// Content-Security-Policy: book content runs in same-origin iframes, so block all
// scripts that are not shipped with the app (inline or blob scripts inside books).
const CSP = [
  "default-src 'self' blob: data:",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' blob: data:",
  "img-src 'self' blob: data:",
  "font-src 'self' blob: data:",
  "media-src 'self' blob: data:",
  "connect-src 'self' blob: data:",
  "object-src 'none'",
].join('; ')

protocol.registerSchemesAsPrivileged([{
  scheme: 'app',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}])

// ---------- persistence ----------
// Files that exist but couldn't be read (still locked after the retries, no permission): the
// app starts with the fallback, but writeJSON refuses to put it over the real file.
const unreadable = new Set()
const readJSON = async (file, fallback) => {
  let text
  try { text = await files.readFile(file, 'utf8') } catch (e) {
    if (e.code === 'ENOENT') return fallback
    unreadable.add(file)
    console.error(`${path.basename(file)} couldn't be read (${e.code ?? e.message}); it won't be written over`)
    return fallback
  }
  try { return JSON.parse(text) } catch (e) {
    // A damaged file (cut short by a power loss, say) is about to be written over with what's
    // left: keep it, so the reading positions, highlights and notes in it can still be recovered.
    const kept = `${file}.damaged-${Date.now()}`
    await fs.copyFile(file, kept).catch(() => {})
    console.error(`${path.basename(file)} couldn't be read (${e.message}); kept as ${kept}`)
    return fallback
  }
}
const writers = new Map() // file -> { running, next, data }
const writeJSON = (file, data) => {
  // serialize writes per file and coalesce bursts: calls made while a write is running
  // share one trailing write of the latest data. Temp file + rename so a crash never corrupts data.
  // The promise rejects if the write fails; saveJSON is for callers that only log that.
  if (unreadable.has(file))
    return Promise.reject(new Error(`${path.basename(file)} couldn’t be read, so it isn’t written over. Restart Simply Reader.`))
  let w = writers.get(file)
  if (!w) writers.set(file, w = { running: Promise.resolve(), next: null, data: null })
  w.data = data
  w.next ??= w.running.catch(() => {}).then(async () => {
    w.next = null
    const tmp = file + '.tmp'
    // flushed before the rename, so a power loss can't leave a renamed but empty file
    await fs.writeFile(tmp, JSON.stringify(w.data), { flush: true })
    await files.rename(tmp, file)
    failing.delete(file)
    shownFailing.delete(file)
  })
  return (w.running = w.next)
}
// Most saves only log a failure: the data stays in memory and the file's next save writes it.
// The window is told too, once when a file starts failing (until it saves again), or a full disk
// would lose everything since the last save at quit without anyone knowing. A page that isn't
// listening yet (starting, reloading after a restore) is told when it asks for its files.
const failing = new Map() // file → the text to show
const shownFailing = new Set() // … of which the page on screen was told
const tellFailing = () => {
  if (!rendererListening || !win || win.isDestroyed()) return
  for (const [file, text] of failing) if (!shownFailing.has(file)) { shownFailing.add(file); win.webContents.send('save-failed', text) }
}
const saveFailText = (file, e) => {
  if (unreadable.has(file)) return e.message // “… couldn’t be read, so it isn’t written over. Restart …”
  const what = { [LIBRARY_FILE]: 'your library', [SETTINGS_FILE]: 'your settings', [STATS_FILE]: 'your reading statistics', [SYNC_FILE]: 'the sync settings' }[file] ?? 'your data'
  const why = { ENOSPC: 'the disk is full', EDQUOT: 'the disk is full', EROFS: 'the disk is read-only', EACCES: 'no permission to write there',
    EPERM: 'the file is locked, or there’s no permission to write there', EBUSY: 'another program is using the file' }[e?.code]
  return `Couldn’t save ${what}${why ? ` (${why})` : ''}. Simply Reader tries again with each change.`
}
const logWriteError = file => e => {
  console.error('write failed', file, e)
  if (failing.has(file)) return
  failing.set(file, saveFailText(file, e))
  tellFailing()
}
// IPC calls that save something; quitting waits for them (see 'will-quit')
const inflight = new Set()
const tracked = fn => (...args) => {
  const p = Promise.resolve().then(() => fn(...args))
  inflight.add(p)
  p.then(() => inflight.delete(p), () => inflight.delete(p))
  return p
}
const saveJSON = (file, data) => writeJSON(file, data).catch(logWriteError(file))

// everything that reads the data folder waits for this first (see finishInterruptedRestore)
let startup = null
const ready = () => (startup ??= finishInterruptedRestore()
  .catch(e => console.error('could not finish an interrupted restore', e))
  .then(removeLeftovers))

let library = null // { books: { [id]: entry } }
let libraryLoad = null
const loadLibrary = () => (libraryLoad ??= ready()
  .then(() => readJSON(LIBRARY_FILE, { books: {} }))
  .then(l => (library = l))
  .then(relocateLegacyPaths)
  .then(migrateToStoredBooks))
  // a restore replaces the object, so callers always get the live one, not the first
  .then(() => library)
const saveLibrary = () => writeJSON(LIBRARY_FILE, library)
let settings = null // kept in memory; settings.json is only written, never re-read
let settingsLoad = null
const loadSettings = () => (settingsLoad ??= ready().then(() => readJSON(SETTINGS_FILE, {})).then(s => (settings = s)))
// Windows paths are case-insensitive (one file can be written several ways); Linux paths
// aren't. Ids and path comparisons follow the platform; on Windows this is the same
// lower-casing 1.0.0 used, so existing ids don't change.
const ON_WINDOWS = process.platform === 'win32'
const pathKey = p => ON_WINDOWS ? path.resolve(p).toLowerCase() : path.resolve(p)
const bookId = p => crypto.createHash('sha1').update(pathKey(p)).digest('hex').slice(0, 16)

// ---------- stored book copies ----------
const isStored = p => pathKey(path.dirname(path.resolve(p))) === pathKey(BOOKS_DIR)
const exists = p => fs.access(p).then(() => true, () => false)
// The stored copy with this file name, whatever its case. Stored names stay unique ignoring
// case, so two books never share an id where paths are case-insensitive, and a library
// restored on Windows never has two clashing files.
async function findStored(name) {
  const exact = path.join(BOOKS_DIR, name)
  if (await exists(exact)) return exact // on Windows this matches any case
  if (ON_WINDOWS) return null
  const lower = name.toLowerCase()
  const hit = (await fs.readdir(BOOKS_DIR).catch(() => [])).find(f => f.toLowerCase() === lower)
  return hit ? path.join(BOOKS_DIR, hit) : null
}
// a file's SHA-256, read in pieces (a book or an installer can be hundreds of MB)
const sha256File = file => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256')
  require('node:fs').createReadStream(file).on('data', c => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')))
})
// copy a book into BOOKS_DIR (or find its existing copy) and return the stored path
// Each destination name is claimed while it's checked and written, so parallel imports never
// write the same file (e.g. two different "Book.epub" files and a "Book (2).epub").
const claimedNames = new Map() // lower-case destination path -> promise that settles when it's free
async function storeBook(src) {
  src = path.resolve(src)
  if (isStored(src)) return src
  await fs.mkdir(BOOKS_DIR, { recursive: true })
  // Linux allows 255 bytes per name, and the copy is first written as "<name>.part": a long
  // Cyrillic or Chinese title is shortened, as a restore does (Windows names stay as they are)
  const base = ON_WINDOWS ? path.basename(src) : fitName(path.basename(src))
  const ext = path.extname(base), stem = path.basename(base, ext)
  // a stored copy with the same name and size is compared by content; the book being added is
  // hashed once, however many "name (n)" copies there are
  let size = null, hash = null
  const sameAsSrc = async other => {
    size ??= (await fs.stat(src)).size
    if ((await fs.stat(other)).size !== size) return false
    hash ??= sha256File(src)
    return await hash === await sha256File(other)
  }
  for (let n = 1; ; n++) {
    const name = n === 1 ? stem + ext : `${stem} (${n})${ext}`
    const dest = path.join(BOOKS_DIR, name)
    const key = dest.toLowerCase()
    while (claimedNames.has(key)) await claimedNames.get(key)
    let release
    claimedNames.set(key, new Promise(r => (release = r))) // no await between the check and the claim
    try {
      const existing = await findStored(name)
      if (!existing) {
        const tmp = dest + '.part'
        try {
          await fs.copyFile(src, tmp)
          await files.rename(tmp, dest)
        } catch (e) { await fs.rm(tmp, { force: true }); throw e }
        return dest
      }
      if (await sameAsSrc(existing)) return existing // already stored
    } finally {
      claimedNames.delete(key)
      release()
    }
  }
}

// Books stored by "Inkleaf Reader" point into its old data folder. After that folder moved
// here, point them at the new place. A book's id comes from its path, so the entry, its
// cover file and its reading time are re-keyed to the new id.
async function relocateLegacyPaths() {
  const legacy = LEGACY_BOOKS_DIR.toLowerCase() + path.sep
  const moved = []
  for (const [id, b] of Object.entries(library.books ?? {})) {
    if (!b?.path || !b.path.toLowerCase().startsWith(legacy)) continue
    const dest = path.join(BOOKS_DIR, b.path.slice(legacy.length))
    if (!await exists(dest)) continue // not moved: it still opens from the old folder
    const newId = bookId(dest)
    delete library.books[id]
    b.path = dest
    b.id = newId
    if (b.cover?.includes(COVERS_ROUTE)) {
      try {
        await fs.rename(path.join(COVERS_DIR, id + '.jpg'), path.join(COVERS_DIR, newId + '.jpg'))
        b.cover = `app://reader${COVERS_ROUTE}${newId}.jpg?v=${Date.now()}`
      } catch { delete b.cover; delete b.coverRes } // regenerated from the book on the next start
    }
    library.books[newId] = b
    moved.push([id, newId])
  }
  if (!moved.length) return
  await saveLibrary().catch(logWriteError(LIBRARY_FILE))
  await moveBookStats(moved)
}

// library entries from before books were stored: copy the file in and re-key the entry
async function migrateToStoredBooks() {
  let changed = false
  const moved = [] // [old id, new id]: reading time follows the book
  for (const [id, b] of Object.entries(library.books ?? {})) {
    if (!b?.path || isStored(b.path) || !await exists(b.path)) continue
    try {
      const dest = await storeBook(b.path)
      const newId = bookId(dest)
      if (newId === id) continue
      delete library.books[id]
      changed = true
      moved.push([id, newId])
      const same = library.books[newId]
      if (same) { // the same book is already in the library under its stored copy: keep one entry
        mergeEntries(same, b)
        if (b.cover?.includes(COVERS_ROUTE)) await fs.rm(path.join(COVERS_DIR, id + '.jpg'), { force: true }).catch(() => {})
        continue
      }
      b.originalPath = b.path
      b.path = dest
      b.id = newId
      if (b.cover?.includes(COVERS_ROUTE)) {
        const from = path.join(COVERS_DIR, id + '.jpg'), to = path.join(COVERS_DIR, newId + '.jpg')
        try { await fs.rename(from, to); b.cover = `app://reader${COVERS_ROUTE}${newId}.jpg?v=${Date.now()}` }
        catch { delete b.cover; delete b.coverRes } // regenerated on the next start
      }
      library.books[newId] = b
    } catch (e) { console.error('could not store', b.path, e) }
  }
  if (!changed) return
  await saveLibrary().catch(logWriteError(LIBRARY_FILE))
  await moveBookStats(moved)
}
// stats.books follows a book whose id changed (its path did)
async function moveBookStats(moved) {
  if (!moved.length) return
  await loadStats()
  let changed = false
  for (const [from, to] of moved) {
    if (stats.books[from] == null) continue
    stats.books[to] = (stats.books[to] ?? 0) + stats.books[from]
    delete stats.books[from]
    changed = true
  }
  if (changed) await saveJSON(STATS_FILE, stats)
}
// One book with two entries (a copy that failed once, then the same file imported again):
// what the other entry holds is added to `into`, so no highlight, bookmark or position is lost.
function mergeEntries(into, from) {
  const union = (a, b, key) => {
    const seen = new Set((a ?? []).map(x => x?.[key]))
    return [...(a ?? []), ...(b ?? []).filter(x => x && !seen.has(x[key]))]
  }
  into.annotations = union(into.annotations, from.annotations, 'value')
  into.bookmarks = union(into.bookmarks, from.bookmarks, 'cfi')
  const colls = [...new Set([...(into.collections ?? []), ...(from.collections ?? [])])]
  if (colls.length) into.collections = colls
  if ((from.lastOpened ?? 0) > (into.lastOpened ?? 0)) // the position read last
    for (const k of ['cfi', 'fraction', 'chapter', 'lastOpened']) if (k in from) into[k] = from[k]
  into.finishedAt ??= from.finishedAt
  if (!into.custom && from.custom) into.custom = from.custom
  into.originalPath ??= from.path
}

// ---------- window ----------
let win = null
let pendingOpen = [] // files passed on the command line before the window is ready
let rendererListening = false // the page has asked for pendingOpen, so it hears 'open-files'
let incoming = [], incomingTimer = null

// files given on the command line. Linux file managers pass file:// URIs (the .desktop
// entry's %U); Windows passes plain paths.
const argPath = a => {
  if (/^file:\/\//i.test(a)) { try { return fileURLToPath(a) } catch { return null } }
  if (/^[a-z][a-z\d+.-]+:\/\//i.test(a)) return null // another kind of URI (https:// …)
  return path.resolve(a)
}
const filesFromArgv = argv => argv.slice(1)
  .filter(a => !a.startsWith('-'))
  .map(argPath)
  .filter(p => p && isSupported(p))

const openExternalIfWeb = url => { if (/^https?:|^mailto:/i.test(url)) shell.openExternal(url) }

const createWindow = async () => {
  await loadSettings()
  const bounds = settings.windowBounds ?? { width: 1200, height: 850 }
  win = new BrowserWindow({
    ...bounds,
    minWidth: 480,
    minHeight: 400,
    backgroundColor: '#1d1d21',
    title: 'Simply Reader',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'renderer', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // the preload reads it into api.capabilities: the update note's button installs
      additionalArguments: UPDATE_KIND ? ['--sr-app-update'] : [],
    },
  })
  Menu.setApplicationMenu(null)
  if (settings.windowMaximized) win.maximize()

  const saveBounds = async () => {
    if (!win || win.isDestroyed()) return
    // capture synchronously: the window is gone after the first await
    const maximized = win.isMaximized()
    const bounds = !maximized && !win.isFullScreen() ? win.getBounds() : null
    settings.windowMaximized = maximized
    if (bounds) settings.windowBounds = bounds
    await saveJSON(SETTINGS_FILE, settings)
  }
  win.on('close', saveBounds)
  // In front again: fetch what the other devices did. (While it runs a change is heard of within
  // seconds, waitForChange, but not over a connection that sleep or a lost network cut.)
  let lastFront = 0
  win.on('focus', () => {
    if (!syncState?.connected || Date.now() - lastFront < 20000) return
    lastFront = Date.now()
    syncEngine.now()
  })

  // never navigate the app window away; open web links in the default browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalIfWeb(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('app://')) {
      e.preventDefault()
      openExternalIfWeb(url)
    }
  })
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return
    if (input.key === 'F12' && !app.isPackaged) win.webContents.toggleDevTools()
    // Ctrl+Q quits, as in other Linux apps
    if (process.platform === 'linux' && input.control && !input.alt && !input.shift && input.key.toLowerCase() === 'q') {
      e.preventDefault()
      win.close()
    }
  })

  // A reload (after a restore) starts a page that isn't listening for 'open-files' yet. Only
  // the page itself counts: every book section is an iframe, and its loads must not reset this.
  win.webContents.on('did-start-navigation', e => {
    if (e.isMainFrame && !e.isSameDocument) { rendererListening = false; shownFailing.clear() }
  })
  win.loadURL('app://reader/src/renderer/index.html')

  // development-only: run an external test driver script (never active in packaged builds)
  if (!app.isPackaged && process.env.SIMPLY_READER_TEST_SCRIPT) {
    win.webContents.on('console-message', e => console.log(`[renderer:${e.level}] ${e.message}`))
    win.webContents.once('did-finish-load', () => {
      require(process.env.SIMPLY_READER_TEST_SCRIPT)(win, app).catch(e => console.error(e)).finally(() => app.quit())
    })
  }
}

// single instance: a second launch (e.g. double-clicking a book) opens it in the existing window
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', (_e, argv) => {
    const files = filesFromArgv(argv)
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
    if (!files.length) return
    // Until the page has started listening (the window is still being made, or reloading),
    // the files wait with those from the command line. Several books opened from Explorer
    // at once arrive as one launch each: they're sent together, so they're all added.
    if (!rendererListening) { pendingOpen.push(...files); return }
    incoming.push(...files)
    clearTimeout(incomingTimer)
    incomingTimer = setTimeout(() => {
      const batch = incoming
      incoming = []
      if (rendererListening && win && !win.isDestroyed()) win.webContents.send('open-files', batch)
      else pendingOpen.push(...batch)
    }, 300)
  })

  app.whenReady().then(async () => {
    protocol.handle('app', async request => {
      const { pathname } = new URL(request.url)
      if (pathname.startsWith(COVERS_ROUTE)) {
        const name = path.basename(decodeURIComponent(pathname))
        if (!/^[0-9a-f]{16}\.jpg$/.test(name)) return new Response('Not found', { status: 404 })
        try {
          return new Response(await fs.readFile(path.join(COVERS_DIR, name)),
            { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache' } })
        } catch { return new Response('Not found', { status: 404 }) }
      }
      const filePath = path.normalize(path.join(APP_ROOT, decodeURIComponent(pathname)))
      // inside APP_ROOT only (a plain prefix test would also let through siblings such as
      // "app.asar.unpacked" or "simply-reader-old")
      const rel = path.relative(APP_ROOT, filePath)
      if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return new Response('Forbidden', { status: 403 })
      const res = await net.fetch(pathToFileURL(filePath).toString())
      if (filePath.endsWith('.html')) {
        const headers = new Headers(res.headers)
        headers.set('Content-Security-Policy', CSP)
        headers.set('Content-Type', 'text/html; charset=utf-8')
        return new Response(res.body, { status: res.status, headers })
      }
      return res
    })
    pendingOpen = filesFromArgv(process.argv)
    // the window needs no browser permissions except writing to the clipboard (Copy in the
    // selection pop-up); camera, location, notifications and the rest are refused
    const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write'])
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)))
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission))
    loadLibrary() // start reading now; IPC handlers await the same promise
    await createWindow()
    startSync().catch(e => console.error('sync', e))
    removeOldUpdates()
    // weekly automatic backup (if turned on): shortly after start, then every few hours
    setTimeout(() => autoBackupIfDue().catch(e => console.error(e)), 60e3)
    setInterval(() => autoBackupIfDue().catch(e => console.error(e)), 6 * 3600e3)
  })

  app.on('window-all-closed', () => app.quit())
  // app.quit() doesn't wait for saves still running: the reading position sent as the window
  // closed, the window's size. Finish them first (at most a few seconds).
  let savedBeforeQuit = false
  app.on('will-quit', e => {
    if (savedBeforeQuit) return
    savedBeforeQuit = true
    e.preventDefault()
    const pause = ms => new Promise(r => setTimeout(r, ms))
    const settle = async () => {
      await pause(100) // messages sent while the window closed reach their handlers
      await Promise.allSettled([...inflight])
      // the last position and changes reach Dropbox, if that's quick
      if (syncState?.connected) await Promise.race([syncEngine.leave().catch(() => {}), pause(3000)])
      await Promise.allSettled([...writers.values()].map(w => w.running))
    }
    Promise.race([settle(), pause(5000)]).finally(() => app.quit())
  })
}

// ---------- IPC ----------
const assertBookPath = p => {
  if (typeof p !== 'string' || !isSupported(p))
    throw new Error('Unsupported file type')
  return path.resolve(p)
}

ipcMain.handle('get-pending-files', () => {
  rendererListening = true
  tellFailing()
  const files = pendingOpen
  pendingOpen = []
  return files
})

ipcMain.handle('choose-files', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Open e-books',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'E-books and PDFs', extensions: SUPPORTED.map(e => e.slice(1)) },
      { name: 'All files', extensions: ['*'] },
    ],
  })
  return r.canceled ? [] : r.filePaths
})

// a cover image for "Edit details": returns its bytes, since the window can't read local files
ipcMain.handle('choose-image', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose a cover image',
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif'] }],
  })
  if (r.canceled || !r.filePaths[0]) return null
  const file = r.filePaths[0]
  if ((await fs.stat(file)).size > 40 * 1024 * 1024) throw new Error('Image is too large')
  return { name: path.basename(file), data: await fs.readFile(file) }
})

ipcMain.handle('choose-folder', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Import a folder of e-books', properties: ['openDirectory'] })
  if (r.canceled || !r.filePaths[0]) return []
  const found = []
  const walk = async (dir, depth) => {
    if (depth > 8 || found.length > 5000) return
    let entries
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) await walk(full, depth + 1)
      else if (isSupported(ent.name)) found.push(full)
    }
  }
  await walk(r.filePaths[0], 0)
  return found
})

ipcMain.handle('read-book', async (_e, p) => {
  const file = assertBookPath(p)
  // a Buffer arrives in the renderer as a Uint8Array; no extra copy needed here
  return { name: path.basename(file), data: await fs.readFile(file) }
})

ipcMain.handle('library-get', async () => {
  await loadLibrary()
  // flag books whose file no longer exists
  await Promise.all(Object.values(library.books).map(async b => {
    try { await fs.access(b.path); b.missing = false } catch { b.missing = true }
  }))
  return library
})

ipcMain.handle('library-upsert', tracked(async (_e, p, data) => {
  const file = assertBookPath(p)
  await Promise.all([loadLibrary(), loadSyncState()])
  const id = bookId(file)
  // never create an entry for a file that isn't there (e.g. a late save for a book that a
  // restore has just replaced)
  if (!library.books[id] && !await exists(file)) throw new Error('File not found')
  const existed = library.books[id]
  let prev = existed ?? { id, path: file, added: Date.now(), annotations: [], bookmarks: [] }
  if (!existed && storedFrom.has(pathKey(file))) prev.originalPath = storedFrom.get(pathKey(file)) // where the user's file was
  data = withoutStaleCover(prev, data)
  // a new cover arrives as a JPEG data URL: store it as a file, keep only its URL
  if (typeof data.cover === 'string' && data.cover.startsWith('data:image/jpeg;base64,')) {
    await fs.mkdir(COVERS_DIR, { recursive: true })
    // temp file + rename: a backup reading the old cover meanwhile still gets a whole file.
    // Its own temp name: two saves of one book's cover at once mustn't write into one file.
    const coverFile = path.join(COVERS_DIR, id + '.jpg')
    const tmp = `${coverFile}.${crypto.randomBytes(4).toString('hex')}.tmp`
    try {
      await fs.writeFile(tmp, Buffer.from(data.cover.slice(data.cover.indexOf(',') + 1), 'base64'))
      await files.rename(tmp, coverFile)
    } catch (e) { await fs.rm(tmp, { force: true }).catch(() => {}); throw e }
    // The book may have been removed (or a restore replaced the library) while the cover was
    // written: putting `prev` back would bring a removed book back.
    const now = library.books[id]
    if (existed && now !== existed) {
      if (!now) await fs.rm(coverFile, { force: true }).catch(() => {})
      throw new Error('File not found')
    }
    if (!existed && now) prev = now // added meanwhile by another save
    data = { ...data, cover: `app://reader${COVERS_ROUTE}${id}.jpg?v=${Date.now()}` }
  }
  const before = library.books[id] === prev ? { ...prev } : null // null: a new entry
  if (before) data = ontoLatest(prev, data) // keeps what sync changed since the window last looked
  for (const k of LIBRARY_FIELDS) if (k in data) prev[k] = data[k]
  prev.path = file
  // what the user changed, for sync (src/shared/sync.mjs); also before Dropbox is connected
  syncLib.stampChanges(before, prev, data, syncEngine.ctx())
  library.books[id] = prev
  await saveLibrary().catch(logWriteError(LIBRARY_FILE))
  syncEngine.changed()
  return prev
}))

ipcMain.handle('library-remove', tracked(async (_e, id) => {
  await Promise.all([loadLibrary(), loadSyncState()])
  // every device removes it too: sync needs the book's content hash, read before the file goes
  if (syncState.connected && library.books[id] && !library.books[id].hash) await syncHost.describe(library.books[id]).catch(() => {})
  const removed = library.books[id]
  delete library.books[id]
  try { await saveLibrary() }
  catch (e) { // the entry (and its stored copy) stay if the library couldn't be saved
    if (removed) library.books[id] = removed
    throw e
  }
  if (removed?.hash) {
    syncEngine.noteRemoved(removed)
    await saveSyncState().catch(logWriteError(SYNC_FILE))
    syncEngine.changed()
  }
  // The stored copy belongs to the library: delete it with the entry (never the user's original).
  // A backup running now may be reading it, so the files go once it's done; by then a restore
  // may have put another book at that path, so it's checked again then.
  exclusive(async () => {
    if (removed?.path && isStored(removed.path) && !Object.values(library.books).some(b => b.path === removed.path))
      await fs.rm(removed.path, { force: true })
    if (/^[0-9a-f]{16}$/.test(id) && !library.books[id]) await fs.rm(path.join(COVERS_DIR, id + '.jpg'), { force: true })
  }).catch(e => console.error('remove: could not delete the files', e))
}))

// ---------- dictionary / Wikipedia look-up, book details search ----------
// Done here rather than in the window, whose content policy blocks all network access. Only
// fixed hosts can be reached; the URLs and the result ranking are in src/shared/rules.mjs.
const LOOKUP_UA = 'SimplyReader/1.0 (desktop e-book reader; Electron)'
// As on Android (Net.java): redirects are followed by hand and every hop must stay on these hosts
// (Open Library's covers are served from the Internet Archive); a stalled connection gives up after
// 20 s, and a response is read only up to a size limit.
const JSON_HOSTS = /^(en\.wiktionary\.org|[a-z]{2,3}\.wikipedia\.org|itunes\.apple\.com|openlibrary\.org|api\.github\.com)$/
const IMAGE_HOSTS = /^(is\d+-ssl\.mzstatic\.com|covers\.openlibrary\.org|archive\.org|ia\d+\.us\.archive\.org)$/
// net.request, not net.fetch: only it reports each redirect before following it
function fetchAllowed(url, image) {
  const hosts = image ? IMAGE_HOSTS : JSON_HOSTS
  const max = image ? 20 * 1024 * 1024 : 5 * 1024 * 1024
  const allowed = u => u.protocol === 'https:' && !u.port && hosts.test(u.hostname)
  return new Promise((resolve, reject) => {
    const start = new URL(String(url))
    if (!allowed(start)) return reject(new Error('Host not allowed'))
    const req = net.request({ url: start.href, redirect: 'manual' })
    req.setHeader('User-Agent', LOOKUP_UA)
    req.setHeader('Api-User-Agent', LOOKUP_UA)
    req.setHeader('Accept', image ? 'image/*' : 'application/json')
    let done = false
    const fail = e => { if (done) return; done = true; clearTimeout(timer); req.abort(); reject(e) }
    const timer = setTimeout(() => fail(new Error('The connection timed out')), 20000)
    let hops = 0
    req.on('redirect', (_status, _method, to) => {
      let next
      try { next = new URL(to) } catch { return fail(new Error('Redirect to a bad address')) }
      if (++hops > 5) return fail(new Error('Too many redirects'))
      if (!allowed(next)) return fail(new Error('Redirect to a host that isn’t allowed'))
      req.followRedirect()
    })
    req.on('response', res => {
      const header = name => [].concat(res.headers[name] ?? [])[0] ?? ''
      if (res.statusCode < 200 || res.statusCode >= 300) {
        done = true; clearTimeout(timer); req.abort()
        return resolve({ status: res.statusCode })
      }
      if (Number(header('content-length')) > max) return fail(new Error('Response too large'))
      const chunks = []
      let total = 0
      res.on('data', chunk => {
        total += chunk.length
        if (total > max) return fail(new Error('Response too large'))
        chunks.push(chunk)
      })
      res.on('end', () => {
        if (done) return
        done = true; clearTimeout(timer)
        resolve({ status: res.statusCode, type: header('content-type'), body: Buffer.concat(chunks) })
      })
      res.on('error', fail)
    })
    req.on('error', fail)
    req.end()
  })
}
async function fetchJSON(url) {
  const r = await fetchAllowed(url, false)
  if (r.status === 404) return null
  if (!r.body) throw new Error(`HTTP ${r.status}`)
  return JSON.parse(r.body.toString('utf8'))
}
ipcMain.handle('lookup-definition', async (_e, word) => {
  word = lookupTerm(word)
  if (!word) return null
  return fetchJSON(definitionURL(word))
})
ipcMain.handle('lookup-wikipedia', async (_e, title, lang) => {
  title = lookupTerm(title)
  if (!title) return null
  return fetchJSON(wikipediaURL(title, lang))
})
// Edit details → Find online
ipcMain.handle('search-book-info', (_e, opts = {}) => searchBookInfo(opts, fetchJSON))
// cover images for the results: only from the two services searched
ipcMain.handle('fetch-cover-image', async (_e, url) => {
  if (!coverURLAllowed(url)) throw new Error('Image host not allowed')
  const r = await fetchAllowed(url, true)
  if (!r.body || !r.type.startsWith('image/')) return null
  if (r.body.length < 200) return null // empty placeholders
  return { type: r.type, data: r.body }
})

// ---------- reading statistics ----------
// { days: { 'YYYY-MM-DD': { ms, pages } }, books: { [bookId]: ms } }
let stats = null
let statsLoad = null
const loadStats = () => (statsLoad ??= ready().then(() => readJSON(STATS_FILE, {})).then(s => {
  stats = { days: {}, books: {}, ...s }
})).then(() => stats) // the live object (a restore replaces it)
// this computer's reading time plus what other devices report through sync
const statsForWindow = async () => {
  await Promise.all([loadStats(), loadLibrary(), loadSyncState()])
  if (!syncState.others || !Object.keys(syncState.others).length) return stats
  const idByHash = new Map(Object.values(library.books).filter(b => b.hash).map(b => [b.hash, b.id]))
  return syncLib.totalStats(stats, syncState.others, idByHash)
}
ipcMain.handle('stats-get', statsForWindow)
ipcMain.handle('stats-add', tracked(async (_e, add) => {
  await loadStats()
  if (!applyStatsAdd(stats, add)) return statsForWindow() // clamped: at most 6 hours and 10,000 pages a call
  await saveJSON(STATS_FILE, stats)
  return statsForWindow()
}))

// ---------- backup & restore ----------
// A backup is one .zip: manifest.json, library.json, stats.json, settings.json (reading
// settings), prefs.json (view choices kept by the window), books/<file> and covers/<id>.jpg.
const { writeZip, openZip } = require('./zip')
const BACKUPS_DIR = path.join(DATA_DIR, 'backups') // copies saved automatically before a restore
const AUTO_EVERY = 7 * 24 * 3600e3
const AUTO_KEEP = 5
const AUTO_NAME = /^Simply Reader auto-backup \d{4}-\d{2}-\d{2}\.zip$/
let uiPrefs = null // the window's view preferences, included in backups
const backupConfig = () => (settings.backup ??= {})
// Book names in a backup go through portableName() (src/shared/rules.mjs), so a backup made
// on Linux or Android restores on Windows and the other way round.

// one backup or restore at a time: the weekly timer, "Back up now" and "Restore" never read
// files that another job is writing or deleting (or write the same .part file)
let backupJob = Promise.resolve()
const exclusive = job => {
  const run = backupJob.then(job)
  backupJob = run.catch(() => {})
  return run
}

// A restore that couldn't finish or undo its swap is completed at the next start; until then
// the library's original books are only in REPLACED_DIR, which a new restore would delete.
async function assertNoUnfinishedRestore() {
  if (await exists(RESTORE_JOURNAL)) throw new Error('Restart Simply Reader to finish the last restore first.')
}

async function createBackup(dest) {
  await assertNoUnfinishedRestore()
  await Promise.all([loadLibrary(), loadStats(), loadSettings()])
  const lib = JSON.parse(JSON.stringify(library)) // a snapshot: saves may continue meanwhile
  const manifest = { app: 'Simply Reader', format: 1, created: Date.now(), books: {} }
  const entries = []
  const used = new Set()
  for (const b of Object.values(lib.books ?? {})) {
    delete b.missing
    if (!b?.id || !b.path || !await exists(b.path)) continue // a missing file: keep the entry only
    const safe = portableName(path.basename(b.path))
    let name = safe
    for (let n = 2; used.has(name.toLowerCase()); n++) name = numbered(safe, n)
    used.add(name.toLowerCase())
    manifest.books[b.id] = name
    entries.push({ name: 'books/' + name, file: b.path })
    const cover = path.join(COVERS_DIR, b.id + '.jpg')
    if (b.cover?.includes(COVERS_ROUTE) && await exists(cover)) entries.push({ name: `covers/${b.id}.jpg`, file: cover })
  }
  const json = o => Buffer.from(JSON.stringify(o))
  entries.unshift(
    { name: 'manifest.json', data: json(manifest) },
    { name: 'library.json', data: json(lib) },
    { name: 'stats.json', data: json(stats) },
    { name: 'settings.json', data: json({ reader: settings.reader ?? {}, goals: settings.goals ?? {} }) },
    ...(uiPrefs ? [{ name: 'prefs.json', data: json(uiPrefs) }] : []))
  await fs.mkdir(path.dirname(dest), { recursive: true })
  const size = await writeZip(dest, entries)
  return { path: dest, size, books: Object.keys(lib.books ?? {}).length }
}

async function openBackup(file) {
  if (typeof file !== 'string' || !/\.zip$/i.test(file)) throw new Error('Choose a .zip backup file')
  const zip = await openZip(file) // reads only the archive's index; books are extracted one by one
  // a damaged file throws; one that isn't valid JSON counts as missing
  const parse = async n => {
    if (!zip.has(n)) return null
    const text = (await zip.read(n)).toString('utf8')
    try { return JSON.parse(text) } catch { return null }
  }
  const [manifest, lib, statsData, settingsData, prefs] =
    await Promise.all(['manifest', 'library', 'stats', 'settings', 'prefs'].map(n => parse(n + '.json')))
  if (manifest?.app !== 'Simply Reader' || !lib?.books || typeof lib.books !== 'object')
    throw new Error('This file is not a Simply Reader backup')
  return { zip, manifest, lib, stats: statsData, settings: settingsData, prefs }
}

// A restore first unpacks the backup into STAGING_DIR, so a damaged backup or a full disk
// leaves the library as it was. Then the staged books and covers swap places with the
// library's (which move to REPLACED_DIR) and the JSON files are written. RESTORE_JOURNAL
// exists during the swap: if the app stops half-way, the next start completes it.
const STAGING_DIR = path.join(DATA_DIR, 'restore-staging')
const REPLACED_DIR = path.join(DATA_DIR, 'restore-replaced')
const RESTORE_JOURNAL = path.join(DATA_DIR, 'restore-journal.json')
const SWAPPED_DIRS = ['books', 'covers'] // BOOKS_DIR and COVERS_DIR
const STAGED_JSON = ['library.json', 'stats.json', 'settings.json']
const rmDir = dir => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
// flushed before the rename: after a power loss the journal is either whole or not there
const writeFileAtomic = async (file, text) => { await fs.writeFile(file + '.tmp', text, { flush: true }); await files.rename(file + '.tmp', file) }
const unchanged = e => new Error(`${e.code === 'ENOSPC' ? 'There isn’t enough free disk space to restore this backup'
  : String(e.message).replace(/\.$/, '')}. Your library wasn’t changed.`, { cause: e })

// unpack a backup next to the library without touching it; returns what the library becomes
async function stageRestore(bk) {
  await Promise.all([rmDir(STAGING_DIR), rmDir(REPLACED_DIR)])
  const stagedBooks = path.join(STAGING_DIR, 'books'), stagedCovers = path.join(STAGING_DIR, 'covers')
  await fs.mkdir(stagedBooks, { recursive: true })
  await fs.mkdir(stagedCovers, { recursive: true })
  const books = {}, idMap = new Map(), staged = new Set(), keep = new Set()
  for (const [oldId, entry] of Object.entries(bk.lib.books)) {
    if (!entry || typeof entry !== 'object') continue
    const zipName = bk.manifest.books?.[oldId]
    let p = entry.path
    if (isPlainName(zipName) && isSupported(zipName) && bk.zip.has('books/' + zipName)) {
      // books live in this computer's library folder, under a name every system accepts
      // (a backup made elsewhere, or by hand, may use names this system doesn't)
      // Linux allows 255 bytes per name (a long Cyrillic title from Windows can be more);
      // Windows names stay as they are
      const safe = ON_WINDOWS ? portableName(zipName) : fitName(portableName(zipName))
      let fileName = safe
      for (let n = 2; staged.has(fileName.toLowerCase()); n++) fileName = numbered(safe, n)
      p = path.join(BOOKS_DIR, fileName)
      await bk.zip.extract('books/' + zipName, path.join(stagedBooks, fileName))
      staged.add(fileName.toLowerCase())
    } else if (typeof p === 'string' && p && isStored(p)) keep.add(path.basename(p)) // not in the backup: keep this computer's copy, if any
    if (typeof p !== 'string' || !p) continue
    const id = bookId(p)
    const e = { ...entry, id, path: p }
    delete e.missing
    // page counts depend on the fonts and window size of the system that made them: counted again
    delete e.pagination
    const cover = `covers/${oldId}.jpg`
    if (/^[0-9a-f]{16}$/.test(oldId) && bk.zip.has(cover)) {
      await bk.zip.extract(cover, path.join(stagedCovers, id + '.jpg'))
      e.cover = `app://reader${COVERS_ROUTE}${id}.jpg?v=${Date.now()}`
    } else if (typeof e.cover === 'string' && e.cover.includes(COVERS_ROUTE)) {
      delete e.cover; delete e.coverRes // made again from the book
    }
    books[id] = e
    idMap.set(oldId, id)
  }
  const statBooks = {}
  for (const [oldId, ms] of Object.entries(bk.stats?.books ?? {}))
    if (idMap.has(oldId) && Number.isFinite(ms)) statBooks[idMap.get(oldId)] = ms
  const next = {
    library: { ...bk.lib, books },
    stats: { days: bk.stats?.days && typeof bk.stats.days === 'object' ? bk.stats.days : {}, books: statBooks },
    reader: bk.settings?.reader && typeof bk.settings.reader === 'object' ? bk.settings.reader : settings.reader,
    goals: bk.settings?.goals && typeof bk.settings.goals === 'object' ? cleanGoals(bk.settings.goals) : settings.goals,
    keep: [...keep].filter(n => !staged.has(n.toLowerCase())),
  }
  // what the next start writes if the app stops before the restore is complete (on disk
  // before the journal is written, so a journal always has them)
  await fs.writeFile(path.join(STAGING_DIR, 'library.json'), JSON.stringify(next.library), { flush: true })
  await fs.writeFile(path.join(STAGING_DIR, 'stats.json'), JSON.stringify(next.stats), { flush: true })
  await fs.writeFile(path.join(STAGING_DIR, 'settings.json'), JSON.stringify({ ...settings, reader: next.reader, goals: next.goals }), { flush: true })
  return next
}

// Put the staged books and covers in place of the library's. Every step checks what's
// already done, so it can run again after an interruption.
async function swapInStaged(keep) {
  await fs.mkdir(REPLACED_DIR, { recursive: true })
  for (const dir of SWAPPED_DIRS) {
    const live = path.join(DATA_DIR, dir), staged = path.join(STAGING_DIR, dir), replaced = path.join(REPLACED_DIR, dir)
    if (!await exists(staged)) continue // already in place
    if (await exists(live)) {
      if (await exists(replaced)) throw new Error(`Unexpected folder: ${replaced}`)
      await files.rename(live, replaced)
    }
    await files.rename(staged, live)
  }
  // books missing from the backup that this computer still has (see stageRestore)
  for (const name of keep) {
    const from = path.join(REPLACED_DIR, 'books', name), to = path.join(BOOKS_DIR, name)
    if (await exists(from) && !await exists(to)) await files.rename(from, to)
  }
}
// undo a swapInStaged that failed half-way
async function swapBack(keep) {
  for (const name of keep) {
    const from = path.join(BOOKS_DIR, name), to = path.join(REPLACED_DIR, 'books', name)
    if (await exists(from) && !await exists(to)) await files.rename(from, to)
  }
  for (const dir of SWAPPED_DIRS) {
    const live = path.join(DATA_DIR, dir), staged = path.join(STAGING_DIR, dir), replaced = path.join(REPLACED_DIR, dir)
    if (await exists(replaced)) { // the library's folder was moved away
      if (await exists(live)) await files.rename(live, staged)
      await files.rename(replaced, live)
    } else if (!await exists(staged) && await exists(live)) await files.rename(live, staged) // there was none: take the staged one back out
  }
}

// Runs before anything reads the data folder: completes a restore that was interrupted
// while it replaced the library, and removes what's left of one that never got that far.
// The journal, or null when no restore was under way. A journal that exists but can't be
// read means one was: deleting the folders then could lose the library's books, so anything
// that can't be worked out throws, and the folders and the journal stay.
async function readRestoreJournal() {
  let text
  try { text = await files.readFile(RESTORE_JOURNAL, 'utf8') } catch (e) {
    if (e.code === 'ENOENT') return null
    throw e
  }
  try {
    const job = JSON.parse(text)
    if (job && typeof job === 'object') return job
  } catch {}
  // Damaged (written before journals were flushed). The books it kept from this computer are
  // the stored ones the new library lists: the staged library, or the live one once moved.
  for (const file of [path.join(STAGING_DIR, 'library.json'), LIBRARY_FILE]) {
    let lib
    try { lib = JSON.parse(await files.readFile(file, 'utf8')) } catch { continue }
    if (!lib?.books || typeof lib.books !== 'object') continue
    console.error('restore journal damaged: completing the restore from', file)
    return { keep: Object.values(lib.books).map(b => b?.path).filter(p => typeof p === 'string' && isStored(p)).map(p => path.basename(p)) }
  }
  throw new Error('the restore journal is damaged and no library was found to complete it')
}

// Temp files a quit or a crash cut short (a book being copied in, a safety copy being written,
// a cover): only those from before this start, so nothing being written now is touched.
const STARTED = Date.now()
async function removeLeftovers() {
  const sweep = async (dir, test) => {
    for (const name of await fs.readdir(dir).catch(() => [])) {
      if (!test(name)) continue
      const p = path.join(dir, name)
      const st = await fs.stat(p).catch(() => null)
      if (st?.isFile() && st.mtimeMs < STARTED) await fs.rm(p, { force: true }).catch(() => {})
    }
  }
  await Promise.all([
    sweep(BOOKS_DIR, n => n.endsWith('.part')),
    sweep(BACKUPS_DIR, n => /^Before restore .*\.zip\.part$/.test(n)),
    sweep(COVERS_DIR, n => n.endsWith('.tmp')),
  ]).catch(e => console.error('leftover temp files', e))
}

async function finishInterruptedRestore() {
  const job = await readRestoreJournal()
  if (job) {
    const keep = (Array.isArray(job.keep) ? job.keep : []).filter(n => typeof n === 'string' && n && n === path.basename(n))
    await swapInStaged(keep)
    for (const name of STAGED_JSON) {
      const staged = path.join(STAGING_DIR, name)
      if (await exists(staged)) await files.rename(staged, path.join(DATA_DIR, name))
    }
    await fs.rm(RESTORE_JOURNAL, { force: true })
    console.log('completed an interrupted restore')
  }
  await Promise.all([rmDir(STAGING_DIR), rmDir(REPLACED_DIR)])
}

// A name in dir that no file has yet: two restores in the same minute (or restoring the
// safety copy itself, to undo one) must never write over an earlier safety copy.
async function unusedPath(dir, name) {
  let p = path.join(dir, name)
  for (let n = 2; await exists(p); n++) p = path.join(dir, numbered(name, n))
  return p
}

// Each restore saves a whole copy of the library, books included: keep the newest few (Android
// keeps 3). Only after a restore has succeeded, and never the file just restored from.
const SAFETY_KEEP = 5
async function pruneSafetyCopies(restoredFrom) {
  const names = (await fs.readdir(BACKUPS_DIR).catch(() => [])).filter(n => /^Before restore .*\.zip$/.test(n))
  const copies = await Promise.all(names.map(async name => {
    const p = path.join(BACKUPS_DIR, name)
    return { p, t: (await fs.stat(p).catch(() => null))?.mtimeMs ?? 0 }
  }))
  copies.sort((a, b) => b.t - a.t)
  for (const { p } of copies.slice(SAFETY_KEEP))
    if (pathKey(p) !== pathKey(restoredFrom)) await fs.rm(p, { force: true })
}

// replace the library with a backup; what was there is saved to BACKUPS_DIR first
async function restoreBackup(file) {
  await assertNoUnfinishedRestore()
  const bk = await openBackup(file)
  await Promise.all([loadLibrary(), loadStats(), loadSettings()])
  let safety = null, next
  try {
    // keep what's being replaced (an empty library has nothing worth keeping)
    if (Object.keys(library.books ?? {}).length)
      safety = await createBackup(await unusedPath(BACKUPS_DIR, `Before restore ${ymdhm()}.zip`))
    next = await stageRestore(bk)
  } catch (e) {
    await rmDir(STAGING_DIR).catch(() => {})
    throw unchanged(e)
  }
  // from here on, a restore that's interrupted is completed on the next start
  await writeFileAtomic(RESTORE_JOURNAL, JSON.stringify({ started: Date.now(), keep: next.keep }))
  try {
    await swapInStaged(next.keep)
  } catch (e) {
    console.error('restore: could not put the backup in place', e)
    try {
      await swapBack(next.keep)
      await fs.rm(RESTORE_JOURNAL, { force: true })
    } catch (e2) {
      console.error('restore: could not undo', e2)
      throw new Error(`The restore couldn’t finish (${e.message}). Restart Simply Reader to complete it.`, { cause: e })
    }
    await rmDir(STAGING_DIR).catch(() => {})
    throw unchanged(e)
  }
  library = next.library
  stats = next.stats
  settings.reader = next.reader
  settings.goals = next.goals
  try {
    await Promise.all([saveLibrary(), writeJSON(STATS_FILE, stats), writeJSON(SETTINGS_FILE, settings)])
  } catch (e) {
    throw new Error(`The restore couldn’t finish (${e.message}). Restart Simply Reader to complete it.`, { cause: e })
  }
  await fs.rm(RESTORE_JOURNAL, { force: true }).catch(e => console.error('restore: journal', e))
  // the replaced books and covers are in the safety copy
  await Promise.all([rmDir(STAGING_DIR), rmDir(REPLACED_DIR)]).catch(e => console.error('restore: cleanup', e))
  await pruneSafetyCopies(file).catch(e => console.error('restore: could not remove old safety copies', e))
  syncEngine.changed()
  return { books: Object.keys(next.library.books).length, prefs: bk.prefs, safety: safety?.path ?? null }
}

function autoBackupIfDue(force) { return exclusive(() => autoBackup(force)) }
async function autoBackup(force) {
  await loadSettings()
  const cfg = backupConfig()
  if (!cfg.auto || !cfg.folder) return
  if (!force && Date.now() - (cfg.lastAutoAt ?? 0) < AUTO_EVERY) return
  if (!Object.keys((await loadLibrary()).books ?? {}).length) return
  try {
    const r = await createBackup(path.join(cfg.folder, `Simply Reader auto-backup ${ymd()}.zip`))
    Object.assign(cfg, { lastAutoAt: Date.now(), lastAt: Date.now(), lastPath: r.path })
    delete cfg.lastError
    // keep only the newest automatic backups in that folder (never touches other files)
    const names = await fs.readdir(cfg.folder)
    const old = names.filter(n => AUTO_NAME.test(n)).sort().reverse().slice(AUTO_KEEP)
    // and what an automatic backup cut short by a quit left (this one is complete by now)
    const cut = names.filter(n => n.endsWith('.part') && AUTO_NAME.test(n.slice(0, -5)))
    for (const n of [...old, ...cut]) await fs.rm(path.join(cfg.folder, n), { force: true })
  } catch (e) {
    cfg.lastError = String(e?.message ?? e)
    console.error('automatic backup failed', e)
  }
  await saveJSON(SETTINGS_FILE, settings)
}

const backupInfo = async () => {
  await loadSettings()
  const c = backupConfig()
  return { lastAt: c.lastAt ?? null, lastPath: c.lastPath ?? null, auto: !!c.auto, folder: c.folder ?? null, lastAutoAt: c.lastAutoAt ?? null, error: c.lastError ?? null }
}
const setPrefs = p => { if (p && typeof p === 'object' && JSON.stringify(p).length < 10000) uiPrefs = p }

ipcMain.handle('backup-info', backupInfo)
ipcMain.handle('backup-create', async (_e, prefs) => {
  setPrefs(prefs)
  await loadSettings()
  const c = backupConfig()
  const r = await dialog.showSaveDialog(win, {
    title: 'Save a backup of your library',
    defaultPath: path.join(c.lastPath ? path.dirname(c.lastPath) : app.getPath('documents'), `Simply Reader backup ${ymd()}.zip`),
    filters: [{ name: 'Backup', extensions: ['zip'] }],
  })
  if (r.canceled || !r.filePath) return null
  const res = await exclusive(() => createBackup(r.filePath))
  Object.assign(c, { lastAt: Date.now(), lastPath: res.path })
  await saveJSON(SETTINGS_FILE, settings)
  return res
})
ipcMain.handle('backup-pick', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose a backup to restore',
    defaultPath: (await backupInfo()).lastPath ?? app.getPath('documents'),
    properties: ['openFile'],
    filters: [{ name: 'Backup', extensions: ['zip'] }],
  })
  if (r.canceled || !r.filePaths[0]) return null
  const bk = await openBackup(r.filePaths[0])
  return { path: r.filePaths[0], created: bk.manifest.created ?? null, books: Object.keys(bk.lib.books).length }
})
ipcMain.handle('backup-restore', (_e, file) => exclusive(() => restoreBackup(file)))
ipcMain.handle('backup-auto', async (_e, opts = {}) => {
  await loadSettings()
  const c = backupConfig()
  if (opts.chooseFolder) {
    const r = await dialog.showOpenDialog(win, {
      title: 'Choose a folder for automatic backups', properties: ['openDirectory', 'createDirectory'],
      defaultPath: c.folder ?? app.getPath('documents'),
    })
    if (r.canceled || !r.filePaths[0]) return backupInfo()
    c.folder = r.filePaths[0]
    if (opts.enable !== false) c.auto = true
  } else if (typeof opts.enable === 'boolean') c.auto = opts.enable
  await saveJSON(SETTINGS_FILE, settings)
  if (c.auto && c.folder) await autoBackupIfDue(!c.lastAutoAt || opts.chooseFolder) // first backup right away
  return backupInfo()
})
ipcMain.handle('backup-prefs', (_e, prefs) => { setPrefs(prefs) })
ipcMain.handle('backup-show', async (_e, which) => {
  const c = (await backupInfo())
  if (which === 'last' && c.lastPath && await exists(c.lastPath)) return shell.showItemInFolder(c.lastPath)
  if (which === 'folder' && c.folder) return shell.openPath(c.folder)
  await fs.mkdir(BACKUPS_DIR, { recursive: true })
  return shell.openPath(BACKUPS_DIR)
})

// copy books into the library folder; returns the stored paths (the original if copying fails)
// stored copy -> the user's file it was copied from, for the entry the first save creates
const storedFrom = new Map()
ipcMain.handle('store-books', (_e, paths) => Promise.all((Array.isArray(paths) ? paths : []).map(async p => {
  const file = assertBookPath(p)
  try {
    const dest = await storeBook(file)
    if (pathKey(dest) !== pathKey(file)) storedFrom.set(pathKey(dest), file)
    return dest
  } catch (e) { console.error('could not store', file, e); return file }
})))

// A copy stored for a file that then couldn't be opened (not a book after all, damaged): no
// entry refers to it, and nothing would ever delete it. Only a stored copy, after a running
// backup, and only if no entry has meanwhile been made for it.
ipcMain.handle('discard-stored', tracked(async (_e, p) => {
  const file = assertBookPath(p)
  if (!isStored(file)) return false
  return exclusive(async () => {
    await loadLibrary()
    if (Object.values(library.books ?? {}).some(b => b?.path && pathKey(b.path) === pathKey(file))) return false
    await fs.rm(file, { force: true })
    storedFrom.delete(pathKey(file))
    return true
  })
}))

ipcMain.handle('book-id', (_e, p) => bookId(assertBookPath(p)))

ipcMain.handle('settings-get', async () => (await loadSettings()).reader ?? {})
ipcMain.handle('settings-set', tracked(async (_e, reader) => {
  await loadSettings()
  settings.reader = reader
  await saveJSON(SETTINGS_FILE, settings)
}))

// reading goals: minutes a day and books a year (null = no goal)
ipcMain.handle('goals-get', async () => cleanGoals((await loadSettings()).goals))
ipcMain.handle('goals-set', tracked(async (_e, goals) => {
  await Promise.all([loadSettings(), loadSyncState()])
  settings.goals = cleanGoals(goals)
  syncEngine.noteGoals(settings.goals) // with it: a sync between the two would put the old ones back
  await saveJSON(SETTINGS_FILE, settings)
  await saveSyncState().catch(logWriteError(SYNC_FILE))
  syncEngine.changed()
  return settings.goals
}))

ipcMain.handle('show-in-folder', (_e, p) => shell.showItemInFolder(assertBookPath(p)))
// export notes: the user picks where the text file goes
ipcMain.handle('save-text', async (_e, suggestedName, text) => {
  const safe = String(suggestedName).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 150)
  const r = await dialog.showSaveDialog(win, {
    title: 'Export notes',
    defaultPath: path.join(app.getPath('documents'), safe),
    filters: [{ name: 'Markdown', extensions: ['md'] }, { name: 'Text', extensions: ['txt'] }],
  })
  if (r.canceled || !r.filePath) return false
  await fs.writeFile(r.filePath, String(text), 'utf8')
  return true
})

// snapshot of part of the window, used for the page-turn animation
ipcMain.handle('capture', async (_e, rect) => {
  const r = {
    x: Math.max(0, Math.round(rect.x)), y: Math.max(0, Math.round(rect.y)),
    width: Math.max(1, Math.round(rect.width)), height: Math.max(1, Math.round(rect.height)),
  }
  const img = await win.webContents.capturePage(r)
  return img.toJPEG(88)
})

// the app's version, shown beside the name in the library
ipcMain.handle('app-version', () => app.getVersion())
// the newest published version (the window offers it if it's newer than this one)
// (not in test runs, which must not depend on what's published)
ipcMain.handle('check-update', async () => !app.isPackaged && process.env.SIMPLY_READER_TEST_SCRIPT ? null : latestRelease(await fetchJSON(RELEASES_URL)))

// ---------- updating from the app (Windows) ----------
// The update note's Update button downloads the release's installer (an installed copy) or its
// portable exe (a portable copy) from GitHub, checks it against the release's SHA256SUMS.txt and,
// once the user says so, closes the app and hands over: the installer runs (its update mode keeps
// the install folder and the library) or the new portable exe takes the old one's place, and the
// app opens again. Linux packages and development runs offer the release page instead.
const RELEASE_FILES = 'https://github.com/unkindee/simply-reader/releases/download/v'
const DOWNLOAD_HOSTS = /^(github\.com|objects\.githubusercontent\.com|release-assets\.githubusercontent\.com)$/
const UPDATES_DIR = path.join(DATA_DIR, 'updates')
// Our portable launcher (scripts/portable.js) sets this for the app it starts from its folder in
// %LOCALAPPDATA%; anything else that sets it (another portable app starting this one) doesn't count.
const PORTABLE_EXE = process.env.PORTABLE_EXECUTABLE_FILE && process.env.LOCALAPPDATA
  && path.relative(path.join(process.env.LOCALAPPDATA, 'Simply Reader Portable'), process.execPath).split(path.sep).length === 2
  ? path.resolve(process.env.PORTABLE_EXECUTABLE_FILE) : null
const UPDATE_KIND = !app.isPackaged || process.platform !== 'win32' ? null
  : PORTABLE_EXE ? 'portable'
  : require('node:fs').existsSync(path.join(path.dirname(process.execPath), `Uninstall ${app.getName()}.exe`)) ? 'installer'
  : null
const updateAsset = version => UPDATE_KIND === 'portable' ? `SimplyReader-Portable-${version}.exe` : `SimplyReader-Setup-${version}.exe`
const PORTABLE_NAME = /^SimplyReader-Portable-\d+\.\d+\.\d+\.exe$/i

// A file of a GitHub release: into dest (or returned, without dest), at most max bytes, across
// redirects that stay on GitHub's hosts. 30 s without a byte or 10 minutes in all end it.
function fetchRelease(url, { dest, max, onProgress }) {
  const allowed = (u, first) => u.protocol === 'https:' && !u.port && (first ? u.hostname === 'github.com' : DOWNLOAD_HOSTS.test(u.hostname))
  return new Promise((resolve, reject) => {
    const start = new URL(url)
    if (!allowed(start, true)) return reject(new Error('Host not allowed'))
    const req = net.request({ url: start.href, redirect: 'manual' })
    req.setHeader('User-Agent', LOOKUP_UA)
    let done = false, out = null, stall = null
    const finish = (e, value) => {
      if (done) return
      done = true
      clearTimeout(stall); clearTimeout(overall)
      if (!e) return resolve(value)
      req.abort()
      if (out) out.destroy()
      reject(e)
    }
    const overall = setTimeout(() => finish(new Error('The download took too long')), 10 * 60e3)
    const waitForData = () => { clearTimeout(stall); stall = setTimeout(() => finish(new Error('The download stopped')), 30e3) }
    waitForData()
    let hops = 0
    req.on('redirect', (_status, _method, to) => {
      let next
      try { next = new URL(to) } catch { return finish(new Error('Redirect to a bad address')) }
      if (++hops > 5) return finish(new Error('Too many redirects'))
      if (!allowed(next, false)) return finish(new Error('Redirect to a host that isn’t allowed'))
      req.followRedirect()
    })
    req.on('response', res => {
      if (res.statusCode === 404) return finish(new Error('That version isn’t on GitHub'))
      if (res.statusCode < 200 || res.statusCode >= 300) return finish(new Error(`GitHub answered ${res.statusCode}`))
      const total = Number([].concat(res.headers['content-length'] ?? [])[0]) || 0
      if (total > max) return finish(new Error('The download is too large'))
      const chunks = []
      let got = 0
      if (dest) {
        out = require('node:fs').createWriteStream(dest)
        out.on('error', finish)
        out.on('drain', () => res.resume())
      }
      res.on('data', chunk => {
        if (done) return
        waitForData()
        got += chunk.length
        if (got > max) return finish(new Error('The download is too large'))
        if (!out) return chunks.push(chunk)
        if (!out.write(chunk)) res.pause()
        onProgress?.(got, total)
      })
      res.on('end', () => {
        if (done) return
        if (!out) return finish(null, Buffer.concat(chunks))
        clearTimeout(stall)
        out.on('close', () => finish(null))
        out.end()
      })
      res.on('error', finish)
    })
    req.on('error', finish)
    req.end()
  })
}

let updateBusy = false, readyUpdate = null
ipcMain.handle('install-update', async (e, version) => {
  if (!UPDATE_KIND) throw new Error('This copy can’t update itself')
  if (!/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(String(version))) throw new Error('Not a version number')
  if (updateBusy) throw new Error('An update is already downloading')
  updateBusy = true
  try {
    const name = updateAsset(version)
    const sums = (await fetchRelease(`${RELEASE_FILES}${version}/SHA256SUMS.txt`, { max: 64 * 1024 })).toString('utf8')
    const line = sums.split('\n').map(l => l.trim().match(/^([0-9a-f]{64}) [ *](.+)$/)).find(m => m?.[2] === name)
    if (!line) throw new Error('This release has no Windows app')
    await fs.mkdir(UPDATES_DIR, { recursive: true })
    const file = path.join(UPDATES_DIR, name)
    // a copy downloaded before (the restart was put off) is used again
    if (await sha256File(file).catch(() => null) !== line[1]) {
      const part = file + '.part'
      let sent = 0
      await fetchRelease(`${RELEASE_FILES}${version}/${name}`, {
        dest: part, max: 600 * 1024 * 1024,
        onProgress: (done, total) => {
          if (Date.now() - sent < 250 || e.sender.isDestroyed()) return
          sent = Date.now()
          e.sender.send('update-progress', { done, total })
        },
      })
      const fh = await fs.open(part, 'r+') // on disk before it's checked and run
      await fh.sync().finally(() => fh.close())
      if (await sha256File(part) !== line[1]) {
        await fs.rm(part, { force: true })
        throw new Error('The download was damaged. Try again.')
      }
      await files.rename(part, file)
    }
    readyUpdate = { version, file }
    return true
  } finally {
    updateBusy = false
  }
})

// The hand-over (written to updates/update.ps1; everything it uses comes in environment variables).
// A failure is written to updates/update.log: the window is gone by then.
const HAND_OVER = `$ErrorActionPreference = 'Stop'
try {
  try { Wait-Process -Id ([int]$env:SR_WAIT) -Timeout 60 } catch {}
  if ($env:SR_INSTALLER) {
    $p = Start-Process -FilePath $env:SR_INSTALLER -ArgumentList '/S','--updated' -Wait -PassThru
    if ($p.ExitCode) { "$(Get-Date -Format s) the installer ended with $($p.ExitCode)" | Out-File -Append -Encoding utf8 $env:SR_LOG }
  }
  # quoted, with a trailing backslash doubled so it doesn't escape the quote
  $a = $env:SR_ARGS -split [char]10 | ForEach-Object { '"' + ($_ -replace '(\\\\+)$', '$1$1') + '"' }
  Start-Process -FilePath $env:SR_RUN -ArgumentList $a
} catch { "$(Get-Date -Format s) $_" | Out-File -Append -Encoding utf8 $env:SR_LOG }
`

// Closes the app and hands over to the download. A small PowerShell script waits until this
// process has ended (the library saved, the single-instance lock released), runs the installer
// silently in its update mode (Windows asks first if the app was installed for all users), then
// starts the app again with this run's options (--user-data-dir and the like) and --updated.
ipcMain.handle('restart-to-update', async () => {
  if (!readyUpdate || !UPDATE_KIND) throw new Error('There’s no update to install')
  let run = process.execPath, installer = ''
  if (UPDATE_KIND === 'portable') {
    // beside the old one, named for its version; the old one goes to the Recycle Bin. A launcher
    // the user renamed is replaced under its own name.
    const keepName = !PORTABLE_NAME.test(path.basename(PORTABLE_EXE))
    run = keepName ? PORTABLE_EXE : path.join(path.dirname(PORTABLE_EXE), path.basename(readyUpdate.file))
    try {
      await fs.copyFile(readyUpdate.file, run + '.part')
      await files.rename(run + '.part', run)
    } catch (err) {
      await fs.rm(run + '.part', { force: true }).catch(() => {})
      throw new Error(`Couldn’t put the new version in ${path.dirname(run)} (${err.code ?? err.message})`)
    }
    if (path.resolve(run).toLowerCase() !== PORTABLE_EXE.toLowerCase())
      await shell.trashItem(PORTABLE_EXE).catch(err => console.error('update: the old version stays', err))
  } else installer = readyUpdate.file
  const args = [...new Set([...process.argv.slice(1).filter(a => /^--[a-z]/i.test(a) && !/[\r\n"]/.test(a)), '--updated'])]
  const script = path.join(UPDATES_DIR, 'update.ps1')
  await fs.writeFile(script, '\ufeff' + HAND_OVER) // with a BOM: Windows PowerShell reads UTF-8 only with one
  const { spawn } = require('node:child_process')
  const env = {
    ...process.env, SR_WAIT: String(process.pid), SR_INSTALLER: installer, SR_RUN: run, SR_ARGS: args.join('\n'), // one per line
    SR_LOG: path.join(UPDATES_DIR, 'update.log'), SR_SCRIPT: script,
    SR_PS: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  }
  delete env.PORTABLE_EXECUTABLE_FILE; delete env.PORTABLE_EXECUTABLE_DIR
  // It must outlive the app: a child that isn't detached is ended with it (Node keeps those in a
  // job object), and PowerShell started detached has no console and quits at once. So a detached
  // cmd starts it with a console of its own (minimized, then hidden). The paths are expanded by
  // cmd from the environment, so no file name is ever parsed as part of the command.
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d /c start "" /min "%SR_PS%" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "%SR_SCRIPT%"'],
    { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true, env })
  // quit only once it runs: if it can't start, the app stays open and says so (the update stays
  // ready for another try) instead of closing with nothing to install it
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.on('error', reject) }) // (a later error: no-op)
    .catch(err => { throw new Error(`the updater didn’t start (${err.code ?? err.message}). Try again, or download it from the release page.`) })
  child.unref()
  readyUpdate = null
  setTimeout(() => app.quit(), 100) // after this answer reaches the window
  return true
})

// At start: downloads of this version or older are done with, and so are cut-short ones
async function removeOldUpdates() {
  const newer = v => {
    const a = v.split('.').map(Number), b = app.getVersion().split('.').map(Number)
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
    return false
  }
  for (const name of await fs.readdir(UPDATES_DIR).catch(() => [])) {
    const m = name.match(/^SimplyReader-(?:Setup|Portable)-(\d+\.\d+\.\d+)\.exe$/)
    if (name === 'update.log') continue // what went wrong last time, if anything
    if (!m || !newer(m[1])) await fs.rm(path.join(UPDATES_DIR, name), { force: true, recursive: true }).catch(() => {})
  }
}

ipcMain.handle('set-fullscreen', (_e, on) => {
  const next = typeof on === 'boolean' ? on : !win.isFullScreen()
  win.setFullScreen(next)
  return next
})

// ---------- sync between devices (Dropbox) ----------
// The engine (merging, what to download and upload) is shared with Android: src/shared/sync.mjs.
// Here: its state files, this computer's library and files, and the HTTP calls, which may only
// reach Dropbox's API hosts. The window asks through the sync-* IPC calls and hears 'sync-event'.
const syncLib = require('./shared/sync.mjs')
const SYNC_FILE = path.join(DATA_DIR, 'sync.json') // device id and name, the Dropbox token, removals; never in backups
const SYNC_CACHE = path.join(DATA_DIR, 'sync-cache.json') // the other devices' files, as last downloaded
const SYNC_TMP = path.join(DATA_DIR, 'sync-tmp')
// development and tests only: a folder that stands in for Dropbox (scripts/fake-dropbox.mjs)
const SYNC_FAKE = !app.isPackaged && process.env.SIMPLY_READER_SYNC_FAKE ? path.resolve(process.env.SIMPLY_READER_SYNC_FAKE) : null
// the Dropbox app's key isn't in the code: the user pastes it once per device (sync.json appKey)
const dropboxKey = () => SYNC_FAKE ? 'fake' : syncState?.appKey || syncLib.DROPBOX_APP_KEY || (!app.isPackaged && process.env.SIMPLY_READER_DROPBOX_KEY) || ''
const REDIRECT_PORT = 53682
const REDIRECT_URI = `http://localhost:${REDIRECT_PORT}/`
let syncState = null, syncStateLoad = null, syncCache = null, openPath = null

const loadSyncState = () => (syncStateLoad ??= ready().then(() => readJSON(SYNC_FILE, {})).then(async s => {
  syncState = s && typeof s === 'object' ? s : {}
  if (!/^[0-9a-f]{16}$/.test(syncState.deviceId ?? '')) {
    syncState.deviceId = crypto.randomBytes(8).toString('hex')
    syncState.deviceName ??= require('node:os').hostname() || 'Computer'
    syncState.primary ??= true // a computer is the main device: it wins conflicts
    await saveJSON(SYNC_FILE, syncState)
  }
  return syncState
}))
const saveSyncState = () => writeJSON(SYNC_FILE, syncState)

// the refresh token, encrypted with the system's key store when there is one
const { safeStorage } = require('electron')
const getRefresh = async () => {
  const t = (await loadSyncState()).token
  if (!t) return null
  if (t.plain) return t.plain
  try { return safeStorage.decryptString(Buffer.from(t.enc, 'base64')) } catch { return null }
}
const setRefresh = async token => {
  await loadSyncState()
  if (!token) delete syncState.token
  else if (safeStorage.isEncryptionAvailable() && !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text'))
    syncState.token = { enc: safeStorage.encryptString(token).toString('base64') }
  else syncState.token = { plain: token }
  await saveSyncState()
}

// One HTTPS call to Dropbox. A response saved to a file (saveTo) is streamed; one stalled for a
// minute gives up. Redirects are refused: Dropbox's API never sends any.
const DROPBOX_UA = 'SimplyReader/1.0 (desktop e-book reader; Electron)'
let fakeHandle = null
async function dropboxHttp({ url, headers = {}, body, bodyFile, saveTo, timeout = 60000 }) {
  const u = new URL(url)
  if (u.protocol !== 'https:' || u.port || !syncLib.DROPBOX_HOSTS.includes(u.hostname)) throw new Error('Host not allowed')
  let data = body == null ? null : Buffer.from(body)
  if (bodyFile) {
    // a file that can't be read is that file's failure, not the connection's: sync goes on
    // with the next one (local)
    try {
      const fh = await fs.open(bodyFile.ref, 'r')
      try {
        data = Buffer.alloc(bodyFile.length)
        const { bytesRead } = await fh.read(data, 0, bodyFile.length, bodyFile.offset)
        if (bytesRead !== bodyFile.length) throw new Error('The file changed while it was being sent')
      } finally { await fh.close() }
    } catch (e) { e.local = true; throw e }
  }
  if (SYNC_FAKE) {
    fakeHandle ??= (await import(pathToFileURL(path.join(APP_ROOT, 'scripts', 'fake-dropbox.mjs')).href)).fakeDropbox(SYNC_FAKE).handle
    const r = await fakeHandle({ url: u.href, headers, body: data })
    if (saveTo && r.status === 200) { await fs.mkdir(path.dirname(saveTo), { recursive: true }); await fs.writeFile(saveTo, r.body); return { status: 200, headers: r.headers, text: '' } }
    return { status: r.status, headers: r.headers, text: r.body.toString('utf8') }
  }
  const ctl = new AbortController()
  // An upload also gets time for its size: a book goes up in 8 MB pieces, which a slow
  // connection needs minutes for (16 KB/s allowed; Android counts only the time between pieces)
  let timer = setTimeout(() => ctl.abort(), timeout + (data?.length ?? 0) / 16)
  const alive = () => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(), Math.max(timeout, 60000)) }
  try {
    const res = await net.fetch(u.href, { method: 'POST', headers: { ...headers, 'User-Agent': DROPBOX_UA }, body: data, redirect: 'error', signal: ctl.signal })
    const hdrs = {}
    res.headers.forEach((v, k) => { hdrs[k.toLowerCase()] = v })
    if (saveTo && res.status === 200) {
      await fs.mkdir(path.dirname(saveTo), { recursive: true })
      const out = await fs.open(saveTo, 'w')
      try {
        try {
          for await (const chunk of res.body) { alive(); await out.write(chunk) }
          await out.sync()
        } finally { await out.close() }
      } catch (e) {
        // a download cut short doesn't stay behind: each try gets a new temp file (as on Android)
        await fs.rm(saveTo, { force: true }).catch(() => {})
        throw e
      }
      return { status: res.status, headers: hdrs, text: '' }
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > 64 * 1024 * 1024) throw new Error('Response too large')
    return { status: res.status, headers: hdrs, text: buf.toString('utf8') }
  } catch (e) {
    if (ctl.signal.aborted) throw new Error('The connection to Dropbox timed out')
    throw e
  } finally { clearTimeout(timer) }
}

// a downloaded book into the library folder, under its own name (" (2)" if another book has it)
async function storeDownloaded(tmp, name, hash) {
  if (await sha256File(tmp) !== hash) { await fs.rm(tmp, { force: true }); console.error('sync: a downloaded book was damaged'); return null }
  await fs.mkdir(BOOKS_DIR, { recursive: true })
  const base = ON_WINDOWS ? portableName(name) : fitName(portableName(name))
  if (!isSupported(base)) { await fs.rm(tmp, { force: true }); return null }
  for (let n = 1; ; n++) {
    const fileName = n === 1 ? base : numbered(base, n)
    const dest = path.join(BOOKS_DIR, fileName)
    const key = dest.toLowerCase()
    while (claimedNames.has(key)) await claimedNames.get(key)
    let release
    claimedNames.set(key, new Promise(r => (release = r)))
    try {
      const existing = await findStored(fileName)
      if (!existing) { await files.rename(tmp, dest); return dest }
      if (await sha256File(existing) === hash) { await fs.rm(tmp, { force: true }); return existing }
    } finally { claimedNames.delete(key); release() }
  }
}

// Files that sync brings go into the library's folders when no backup or restore is at work: a
// restore moves those folders away and puts others in their place
const intoLibrary = job => exclusive(async () => { await assertNoUnfinishedRestore(); return job() })

const syncHost = {
  platform: process.platform,
  appKey: dropboxKey,
  http: dropboxHttp,
  getRefresh, setRefresh,
  me: () => syncState.deviceId,
  primary: () => syncState.primary !== false,
  now: () => Date.now(),
  state: () => syncState,
  saveState: () => saveSyncState(),
  cache: async () => (syncCache ??= await readJSON(SYNC_CACHE, null).then(c => c?.files ? c : { files: {}, revs: {} })),
  saveCache: () => writeJSON(SYNC_CACHE, syncCache),
  library: () => loadLibrary(),
  saveLibrary: () => saveLibrary(),
  // the entry's content hash (once), its stored file's name and size; true if any changed
  async describe(e) {
    if (!e.path || !await exists(e.path)) return false
    const name = path.basename(e.path)
    const size = (await fs.stat(e.path)).size
    let changed = false
    if (!e.hash || e.size !== size) { e.hash = await sha256File(e.path); changed = true }
    if (e.storedName !== name || e.size !== size) { e.storedName = name; e.size = size; changed = true }
    return changed
  },
  ownStats: () => syncLib.ownStatsByHash(stats, library),
  goals: () => cleanGoals(settings?.goals),
  bookRef: async e => (await exists(e.path)) ? e.path : null,
  coverRef: async e => {
    const f = path.join(COVERS_DIR, e.id + '.jpg')
    return await exists(f) ? { ref: f, size: (await fs.stat(f)).size } : null
  },
  tempRef: async name => {
    await fs.mkdir(SYNC_TMP, { recursive: true })
    return path.join(SYNC_TMP, `${crypto.randomBytes(6).toString('hex')}-${String(name).replace(/[^\w.-]/g, '_').slice(-40)}`)
  },
  dropTemp: tmp => fs.rm(tmp, { force: true }).catch(() => {}),
  placeBook: (tmp, name, hash) => intoLibrary(() => storeDownloaded(tmp, name, hash)),
  async addEntry(file, fields) {
    const id = bookId(file)
    if (library.books[id]) return library.books[id]
    const e = { id, path: file, ...fields, storedName: path.basename(file), size: (await fs.stat(file)).size }
    library.books[id] = e
    return e
  },
  async removeEntry(e) {
    if (library.books[e.id] !== e) return
    delete library.books[e.id]
    await saveLibrary()
    exclusive(async () => {
      if (e.path && isStored(e.path) && !Object.values(library.books).some(b => b.path === e.path)) await fs.rm(e.path, { force: true })
      if (!library.books[e.id]) await fs.rm(path.join(COVERS_DIR, e.id + '.jpg'), { force: true })
    }).catch(err => console.error('sync: could not delete the files', err))
  },
  async writeCover(e, tmp) {
    await intoLibrary(async () => {
      await fs.mkdir(COVERS_DIR, { recursive: true })
      await files.rename(tmp, path.join(COVERS_DIR, e.id + '.jpg'))
    })
    e.cover = `app://reader${COVERS_ROUTE}${e.id}.jpg?v=${Date.now()}`
    e.customCover = true
  },
  isOpen: e => !!openPath && pathKey(openPath) === pathKey(e.path),
  async setGoals(g) { await loadSettings(); settings.goals = cleanGoals(g); await saveJSON(SETTINGS_FILE, settings) },
  emit: ev => { if (win && !win.isDestroyed()) win.webContents.send('sync-event', ev) },
}
const syncEngine = syncLib.createSync(syncHost)

async function startSync() {
  await Promise.all([loadSyncState(), loadLibrary(), loadStats(), loadSettings()])
  await fs.rm(SYNC_TMP, { recursive: true, force: true }).catch(() => {})
  syncEngine.start()
  // while the app runs, a change made on another device is fetched within seconds
  const pause = ms => new Promise(r => setTimeout(r, ms))
  for (let failed = 0; ;) {
    const { connected, cursor } = syncState
    if (!connected || !cursor) { await pause(20000); continue }
    try {
      const changed = await syncEngine.waitForChange(120)
      failed = 0
      if (!changed) continue
      await syncEngine.now(60000) // not for the files that go up or down after it
      // the change is still there to fetch (that sync failed, or waits behind a large file):
      // asking again at once would get the same answer, over and over
      if (syncState.cursor === cursor) await pause(60000)
    } catch (e) {
      console.warn('sync: waiting for changes', e.message)
      await pause(Math.min(60000, 5000 * 2 ** failed++)) // soon after sleep or a short outage, then less often
    }
  }
}

// sign in: Dropbox's page in the browser, which sends the code back to a one-time local server.
// authWait is the sign-in waiting for that answer; Cancel, closing the dialog or a new sign-in
// ends it at once (it would otherwise hold the dialog for 5 minutes).
let pendingAuth = null, authWait = null
const cancelAuthWait = () => authWait?.cancel()
ipcMain.handle('sync-info', async () => { await loadSyncState(); return syncEngine.status() })
ipcMain.handle('sync-connect', async (_e, mode) => {
  await loadSyncState()
  if (!dropboxKey()) throw new Error('Paste the Dropbox app key first.')
  const pk = await syncLib.pkcePair()
  if (SYNC_FAKE) { await syncEngine.connect({ code: 'fake', verifier: pk.verifier }); return { connected: true } }
  cancelAuthWait()
  if (mode === 'code') {
    pendingAuth = { ...pk, redirectUri: null }
    shell.openExternal(syncLib.authorizeURL({ appKey: dropboxKey(), challenge: pk.challenge }))
    return { needCode: true }
  }
  const http = require('node:http')
  const got = new Promise((resolve, reject) => {
    const wait = {}, servers = []
    // settles once, and closes only this sign-in's servers (a late request can't end a newer one)
    const finish = (ok, v) => {
      if (authWait !== wait) return
      authWait = null
      clearTimeout(timer)
      for (const s of servers) s.close()
      if (ok) resolve(v); else reject(v)
    }
    const timer = setTimeout(() => finish(false, new Error('Dropbox didn’t answer in time. Try again.')), 5 * 60e3)
    wait.cancel = () => finish(false, Object.assign(new Error('Sign-in cancelled'), { cancelled: true }))
    authWait = wait
    const handler = (req, res) => {
      const q = new URL(req.url, REDIRECT_URI).searchParams
      // Connection: close, so no kept-alive connection outlives the server
      if (!q.has('state')) { res.writeHead(404, { Connection: 'close' }); res.end(); return }
      const ok = authWait === wait && q.get('state') === pk.state && q.get('code')
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' })
      res.end(`<!doctype html><meta charset="utf-8"><title>Simply Reader</title><body style="font:16px system-ui;padding:40px">${ok
        ? 'Simply Reader is connected to Dropbox. You can close this tab.' : 'Dropbox didn’t connect. Go back to Simply Reader and try again.'}</body>`)
      if (ok) finish(true, q.get('code')); else finish(false, new Error(q.get('error_description') || 'Dropbox didn’t connect'))
    }
    // localhost may be 127.0.0.1 or ::1 in the browser: listen on both
    let listening = 0, failed = 0
    for (const host of ['127.0.0.1', '::1']) {
      const s = http.createServer(handler)
      s.on('error', () => { if (++failed === 2) finish(false, Object.assign(new Error('port'), { port: true })) })
      s.listen(REDIRECT_PORT, host, () => {
        if (++listening === 1 && authWait === wait) shell.openExternal(syncLib.authorizeURL({ appKey: dropboxKey(), challenge: pk.challenge, state: pk.state, redirectUri: REDIRECT_URI }))
      })
      servers.push(s)
    }
  })
  let code
  try { code = await got } catch (e) {
    if (e.cancelled) return { cancelled: true }
    if (e.port) { // the port is taken: Dropbox shows a code to paste instead
      pendingAuth = { ...pk, redirectUri: null }
      shell.openExternal(syncLib.authorizeURL({ appKey: dropboxKey(), challenge: pk.challenge }))
      return { needCode: true }
    }
    throw e
  }
  await syncEngine.connect({ code, verifier: pk.verifier, redirectUri: REDIRECT_URI })
  return { connected: true }
})
ipcMain.handle('sync-code', async (_e, code) => {
  if (!pendingAuth) throw new Error('Start again with “Connect Dropbox”.')
  await syncEngine.connect({ code, verifier: pendingAuth.verifier, redirectUri: pendingAuth.redirectUri })
  pendingAuth = null
  return { connected: true }
})
ipcMain.handle('sync-cancel', () => { cancelAuthWait(); pendingAuth = null })
ipcMain.handle('sync-disconnect', async (_e, opts) => { await syncEngine.disconnect(opts ?? {}); return syncEngine.status() })
ipcMain.handle('sync-now', (_e, wait, retry) => syncEngine.now(typeof wait === 'number' ? wait : 0, retry === true).then(() => syncEngine.status()))
ipcMain.handle('sync-set', async (_e, o = {}) => {
  await loadSyncState()
  if ('appKey' in o) {
    if (syncState.connected) throw new Error('Disconnect first to change the app key.')
    if (o.appKey && !syncLib.validAppKey(o.appKey)) throw new Error('That doesn’t look like a Dropbox app key.')
  }
  // a save that fails changes nothing: sync and the dialog keep the old values
  const keys = ['deviceName', 'primary', 'appKey'], was = Object.fromEntries(keys.map(k => [k, syncState[k]]))
  if (typeof o.name === 'string' && o.name.trim()) syncState.deviceName = o.name.trim().slice(0, 60)
  if (typeof o.primary === 'boolean') syncState.primary = o.primary
  if ('appKey' in o) { if (o.appKey) syncState.appKey = o.appKey.trim(); else delete syncState.appKey }
  delete syncState.lastPushed
  try { await saveSyncState() } catch (e) {
    for (const k of keys) if (was[k] === undefined) delete syncState[k]; else syncState[k] = was[k]
    throw e
  }
  syncEngine.changed()
  return syncEngine.status()
})
// the book open in the window: a removal from another device waits until it's closed
ipcMain.handle('sync-reading', (_e, p) => {
  const was = openPath
  openPath = typeof p === 'string' && isSupported(p) ? path.resolve(p) : null
  if (was && !openPath) syncEngine.changed()
})
ipcMain.handle('sync-answer', (_e, ok, id) => syncEngine.answerRemoval(!!ok, typeof id === 'number' ? id : undefined))
