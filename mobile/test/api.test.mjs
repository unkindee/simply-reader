// Runs the Android window.api adapter (mobile/web/api.js) in Node against a fake native plugin
// that keeps its files in a temporary folder. ZIP files are written and read with the desktop
// app's own src/zip.js, so backups are checked against the desktop format.
// Run with: npm test (after npm ci; it builds www/ first).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as rules from '../../src/shared/rules.mjs'
import { fakePlugin } from './fake-plugin.mjs'

const MOBILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const { writeZip, openZip } = require('../../src/zip.js')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-android-test-'))
const FILES = path.join(TMP, 'files'), CACHE = path.join(TMP, 'cache'), OUT = path.join(TMP, 'saved')
for (const d of [FILES, CACHE, OUT]) fs.mkdirSync(d, { recursive: true })
const sha16 = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16)

// ---------------------------------------------------------------- the fake plugin
const { SR, App, fake, dropbox: fakeDbx } = fakePlugin({ FILES, CACHE, OUT, TMP })

globalThis.window = globalThis
globalThis.document = { documentElement: { classList: { add() {} } } }
globalThis.Capacitor = {
  registerPlugin: name => name === 'App' ? App : SR,
  convertFileSrc: p => 'https://localhost/_capacitor_file_' + p,
}
// readBook fetches the converted URL: serve it from the temporary folder
globalThis.fetch = async url => {
  const p = decodeURIComponent(new URL(url).pathname.slice('/_capacitor_file_'.length).replace(/^\/([A-Za-z]:)/, '$1'))
  if (!fs.existsSync(p)) return { ok: false, status: 404 }
  const data = fs.readFileSync(p)
  return { ok: true, status: 200, arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.length) }
}

let generation = 0
const loadApi = async () => {
  delete globalThis.api
  await import(pathToFileURL(path.join(MOBILE, 'www/src/android/api.js')).href + `?gen=${++generation}`)
  return globalThis.api
}
const addBook = (name, text = 'book ' + name) => { fs.mkdirSync(path.join(FILES, 'books'), { recursive: true }); fs.writeFileSync(path.join(FILES, 'books', name), text) }
const readLib = () => JSON.parse(fs.readFileSync(path.join(FILES, 'library.json'), 'utf8'))
const JPEG = 'data:image/jpeg;base64,' + Buffer.from('fake jpeg bytes').toString('base64')

before(() => { execFileSync(process.execPath, [path.join(MOBILE, 'scripts/prepare-web.mjs')], { stdio: 'ignore' }) })
after(() => { fs.rmSync(TMP, { recursive: true, force: true }) })

// ---------------------------------------------------------------- shared rules
test('extname matches Node for odd names', () => {
  for (const n of ['a.epub', '.epub', '..epub', 'a.', '..', '.', 'x.tar.gz', 'Book (2).EPUB', '....'])
    assert.equal(rules.extname(n), path.posix.extname(n), n)
})
test('portableName makes names every system accepts', () => {
  assert.equal(rules.portableName('a:b?.epub'), 'a_b_.epub')
  assert.equal(rules.portableName('CON.epub'), '_CON.epub')
  assert.equal(rules.portableName('Plain name.epub'), 'Plain name.epub')
  assert.equal(rules.numbered('Book.epub', 2), 'Book (2).epub')
})
test('stats additions are clamped', () => {
  const st = { days: {}, books: {} }
  assert.equal(rules.applyStatsAdd(st, { day: 'bad', ms: 5 }), false)
  rules.applyStatsAdd(st, { day: '2026-01-02', ms: 1e12, pages: 1e9, bookId: '0123456789abcdef' })
  assert.deepEqual(st.days['2026-01-02'], { ms: 6 * 3600e3, pages: 10000 })
  assert.equal(st.books['0123456789abcdef'], 6 * 3600e3)
})

// ---------------------------------------------------------------- the adapter
test('book references are validated', async () => {
  const api = await loadApi()
  for (const bad of ['../x.epub', 'sr-book:a/b.epub', 'sr-book:..', 'sr-book:x.txt', 'C:\\books\\x.epub', 'sr-book:a\nb.epub'])
    await assert.rejects(api.bookId(bad), /Unsupported/, bad)
  assert.equal(await api.bookId('sr-book:A.epub'), sha16('sr-book:A.epub')) // the desktop formula, on the ref
})

test('import, upsert, covers and library.get', async () => {
  const api = await loadApi()
  addBook('Moby Dick.epub')
  fake.picks = ['sr-book:Moby Dick.epub']
  const refs = await api.chooseFiles()
  assert.deepEqual([...refs], ['sr-book:Moby Dick.epub'])
  assert.deepEqual(refs.rejected, [])
  assert.deepEqual(await api.storeBooks(refs), [...refs])
  const e = await api.library.upsert(refs[0], { title: 'Moby Dick', cover: JPEG, notAllowed: 1, annotations: [{ value: 'epubcfi(/6/2)', color: 'yellow' }] })
  const id = sha16('sr-book:Moby Dick.epub')
  assert.equal(e.id, id)
  assert.match(e.cover, /^https:\/\/localhost\/_capacitor_file_.*\/covers\/[0-9a-f]{16}\.jpg\?v=\d+$/)
  assert.equal(e.notAllowed, undefined)
  const disk = readLib().books[id]
  assert.match(disk.cover, /^app:\/\/reader\/__covers\/[0-9a-f]{16}\.jpg\?v=\d+$/) // desktop form on disk
  assert.ok(fs.existsSync(path.join(FILES, 'covers', id + '.jpg')))
  // sending the shown URL back keeps the stored form
  await api.library.upsert(refs[0], { cover: e.cover })
  assert.equal(readLib().books[id].cover, disk.cover)
  // the window's objects are copies
  e.annotations.push({ value: 'x' })
  assert.equal(readLib().books[id].annotations.length, 1)
  const lib = await api.library.get()
  assert.equal(lib.books[id].missing, false)
  const { data, name } = await api.readBook(refs[0])
  assert.equal(name, 'Moby Dick.epub')
  assert.equal(Buffer.from(data).toString(), 'book Moby Dick.epub')
  await assert.rejects(api.library.upsert('sr-book:Not there.epub', { title: 'x' }), /not found/i)
})

test('a failed write rejects (so the window keeps it pending) and the next save writes it', async () => {
  const api = await loadApi()
  const ref = 'sr-book:Moby Dick.epub', id = sha16(ref)
  fake.failWrites = true
  await assert.rejects(api.library.upsert(ref, { cfi: 'epubcfi(/6/4)', fraction: 0.5 }), /disk full/)
  fake.failWrites = false
  assert.notEqual(readLib().books[id].cfi, 'epubcfi(/6/4)')
  await api.library.upsert(ref, { cfi: 'epubcfi(/6/4)', fraction: 0.5 })
  assert.equal(readLib().books[id].cfi, 'epubcfi(/6/4)')
})

test('reading time whose save failed is counted once when the window sends it again', async () => {
  const api = await loadApi()
  const add = { day: '2026-04-02', ms: 60000, pages: 3, bookId: sha16('sr-book:Moby Dick.epub') }
  const before = (await api.stats.get()).books[add.bookId] ?? 0
  fake.failWrites = true
  await assert.rejects(api.stats.add(add), /disk full/)
  fake.failWrites = false
  await api.stats.add(add) // flushReading keeps what failed and sends it again
  const st = await api.stats.get()
  assert.deepEqual(st.days['2026-04-02'], { ms: 60000, pages: 3 })
  assert.equal(st.books[add.bookId], before + 60000)
})

test('stats.get returns a copy', async () => {
  const api = await loadApi()
  const a = await api.stats.get()
  a.days['2000-01-01'] = { ms: 1, pages: 1 }
  await api.stats.add({ day: '2026-03-01', ms: 60000, pages: 2, bookId: sha16('sr-book:Moby Dick.epub') })
  const b = await api.stats.get()
  assert.equal(b.days['2000-01-01'], undefined)
  assert.deepEqual(b.days['2026-03-01'], { ms: 60000, pages: 2 })
})

test('a backup has the desktop layout', async () => {
  const api = await loadApi()
  await api.backup.setPrefs({ libMode: 'list' })
  const r = await api.backup.create({ libMode: 'list' })
  assert.equal(r.books, 1)
  const file = fake.saved.at(-1)
  const z = await openZip(file)
  const manifest = JSON.parse((await z.read('manifest.json')).toString())
  assert.equal(manifest.app, 'Simply Reader')
  const id = sha16('sr-book:Moby Dick.epub')
  assert.equal(manifest.books[id], 'Moby Dick.epub')
  assert.ok(z.has('books/Moby Dick.epub') && z.has(`covers/${id}.jpg`) && z.has('stats.json') && z.has('settings.json'))
  assert.deepEqual(JSON.parse((await z.read('prefs.json')).toString()), { libMode: 'list' })
  assert.ok(!fs.existsSync(path.join(CACHE, 'backup')), 'the temporary copy is removed')
})

// a backup as the Windows app writes it
async function desktopBackup(file, { damaged = false } = {}) {
  const winPath = 'C:\\Users\\someone\\AppData\\Roaming\\Simply Reader\\books\\Pride: and Prejudice.epub'
  const oldId = sha16(winPath.toLowerCase())
  const missingId = 'aaaaaaaaaaaaaaaa'
  const lib = { books: {
    [oldId]: { id: oldId, path: winPath, title: 'Pride and Prejudice', cfi: 'epubcfi(/6/8)', fraction: 0.3,
      cover: `app://reader/__covers/${oldId}.jpg?v=1`, pagination: { key: 'k', pages: [1, 2] }, missing: false },
    [missingId]: { id: missingId, path: 'C:\\elsewhere\\Gone.epub', title: 'Gone' },
  } }
  const entries = [
    { name: 'manifest.json', data: Buffer.from(JSON.stringify({ app: 'Simply Reader', format: 1, created: 1700000000000, books: { [oldId]: 'Pride: and Prejudice.epub' } })) },
    { name: 'library.json', data: Buffer.from(JSON.stringify(lib)) },
    { name: 'stats.json', data: Buffer.from(JSON.stringify({ days: { '2026-01-01': { ms: 5, pages: 1 } }, books: { [oldId]: 1234, ffffffffffffffff: 9 } })) },
    { name: 'settings.json', data: Buffer.from(JSON.stringify({ reader: { theme: 'sepia', fontFamily: 'Georgia, serif' }, goals: { dailyMinutes: 30, yearBooks: 99999 } })) },
    { name: 'prefs.json', data: Buffer.from(JSON.stringify({ sort: 'title' })) },
    { name: 'books/Pride: and Prejudice.epub', data: Buffer.from('pride text') },
    { name: `covers/${oldId}.jpg`, data: Buffer.from('cover bytes') },
  ]
  await writeZip(file, entries)
  if (damaged) { // flip a byte of the stored book: its CRC no longer matches
    const buf = fs.readFileSync(file)
    const i = buf.indexOf(Buffer.from('pride text'))
    buf[i] ^= 0xff
    fs.writeFileSync(file, buf)
  }
  return { oldId }
}

test('a damaged backup leaves the library as it was', async () => {
  const api = await loadApi()
  const before = fs.readFileSync(path.join(FILES, 'library.json'), 'utf8')
  fake.pickFile = path.join(TMP, 'damaged.zip')
  await desktopBackup(fake.pickFile, { damaged: true })
  const pick = await api.backup.pick()
  assert.equal(pick.books, 2)
  await assert.rejects(api.backup.restore(pick.path), /wasn’t changed/)
  assert.equal(fs.readFileSync(path.join(FILES, 'library.json'), 'utf8'), before)
  assert.ok(fs.existsSync(path.join(FILES, 'books', 'Moby Dick.epub')))
  assert.ok(!fs.existsSync(path.join(FILES, 'restore-staging')))
})

test('restoring a desktop backup re-keys books, covers and stats', async () => {
  const api = await loadApi()
  fake.pickFile = path.join(TMP, 'desktop.zip')
  const { oldId } = await desktopBackup(fake.pickFile)
  const pick = await api.backup.pick()
  const r = await api.backup.restore(pick.path)
  assert.equal(r.books, 2)
  assert.deepEqual(r.prefs, { sort: 'title' })
  assert.match(r.safety, /^Before restore .*\.zip$/)
  assert.ok(fs.existsSync(path.join(FILES, 'backups', r.safety)), 'safety copy kept')
  const lib = readLib()
  const ref = 'sr-book:Pride_ and Prejudice.epub', id = sha16(ref)
  const e = lib.books[id]
  assert.ok(e, 'entry re-keyed by its new reference')
  assert.equal(e.path, ref)
  assert.equal(e.cfi, 'epubcfi(/6/8)')
  assert.equal(e.pagination, undefined, 'page counts are dropped')
  assert.equal(e.missing, undefined)
  assert.match(e.cover, new RegExp(`^app://reader/__covers/${id}\\.jpg\\?v=`))
  assert.equal(fs.readFileSync(path.join(FILES, 'covers', id + '.jpg'), 'utf8'), 'cover bytes')
  assert.equal(fs.readFileSync(path.join(FILES, 'books', 'Pride_ and Prejudice.epub'), 'utf8'), 'pride text')
  assert.ok(!fs.existsSync(path.join(FILES, 'books', 'Moby Dick.epub')), 'the replaced library is gone (it is in the safety copy)')
  assert.ok(lib.books.aaaaaaaaaaaaaaaa === undefined && Object.values(lib.books).some(b => b.title === 'Gone'), 'a book without its file keeps its entry')
  const st = JSON.parse(fs.readFileSync(path.join(FILES, 'stats.json'), 'utf8'))
  assert.deepEqual(st.books, { [id]: 1234 })
  assert.equal(st.books[oldId], undefined)
  const settings = JSON.parse(fs.readFileSync(path.join(FILES, 'settings.json'), 'utf8'))
  assert.equal(settings.reader.theme, 'sepia')
  assert.deepEqual(settings.goals, { dailyMinutes: 30, yearBooks: null })
  for (const left of ['restore-staging', 'restore-replaced', 'restore-journal.json']) assert.ok(!fs.existsSync(path.join(FILES, left)), left)
  // after the reload the window does, the restored library shows
  const api2 = await loadApi()
  const shown = await api2.library.get()
  assert.equal(shown.books[id].missing, false)
  assert.equal(Object.values(shown.books).find(b => b.title === 'Gone').missing, true)
})

test('an interrupted restore is completed on the next start', async () => {
  // as if the app stopped right after the journal was written
  const staging = path.join(FILES, 'restore-staging')
  fs.mkdirSync(path.join(staging, 'books'), { recursive: true })
  fs.mkdirSync(path.join(staging, 'covers'), { recursive: true })
  fs.writeFileSync(path.join(staging, 'books', 'New.epub'), 'new')
  const ref = 'sr-book:New.epub', id = sha16(ref)
  fs.writeFileSync(path.join(staging, 'library.json'), JSON.stringify({ books: { [id]: { id, path: ref, title: 'New' } } }))
  fs.writeFileSync(path.join(staging, 'stats.json'), JSON.stringify({ days: {}, books: {} }))
  fs.writeFileSync(path.join(staging, 'settings.json'), JSON.stringify({ reader: { theme: 'light' } }))
  fs.writeFileSync(path.join(FILES, 'restore-journal.json'), JSON.stringify({ started: Date.now(), keep: [] }))
  const api = await loadApi()
  const lib = await api.library.get()
  assert.deepEqual(Object.keys(lib.books), [id])
  assert.equal(lib.books[id].missing, false)
  assert.equal((await api.settings.get()).theme, 'light')
  for (const left of ['restore-staging', 'restore-replaced', 'restore-journal.json']) assert.ok(!fs.existsSync(path.join(FILES, left)), left)
})

test('removing a book deletes its stored copy and cover', async () => {
  const api = await loadApi()
  const ref = 'sr-book:New.epub', id = sha16(ref)
  await api.library.upsert(ref, { cover: JPEG })
  await api.library.remove(id)
  assert.ok(!fs.existsSync(path.join(FILES, 'books', 'New.epub')))
  assert.ok(!fs.existsSync(path.join(FILES, 'covers', id + '.jpg')))
  assert.deepEqual(readLib().books, {})
})

test('an old WebView is detected', async () => {
  await loadApi()
  const { webViewTooOld } = globalThis.__srAndroid
  assert.equal(webViewTooOld('Mozilla/5.0 (Linux; Android 9) Chrome/129.0.6668.70 Mobile Safari/537.36'), 0)
  assert.equal(webViewTooOld('Mozilla/5.0 (Linux; Android 8) Chrome/96.0.4664.104 Mobile Safari/537.36'), 96)
  assert.equal(webViewTooOld('no chrome here'), 0)
})

// ---------------------------------------------------------------- sync (the adapter's side; the engine has sync.test.mjs)
test('sync: books, positions and removals go between a computer and this device', async () => {
  const { device, tick } = await import('./sync-device.mjs')
  const pc = device('PC', { primary: true, dropbox: fakeDbx() })
  const a = pc.addBook('Walden.epub', 'walden contents')
  pc.read(a.id, 0.3)
  await pc.connect()
  const api = await loadApi()
  const events = []
  api.sync.onEvent(e => events.push(e))
  addBook('Journal.epub', 'a journal read on the tablet')
  await api.library.upsert('sr-book:Journal.epub', { title: 'Journal', author: 'H. D. Thoreau', format: 'EPUB' })
  assert.equal((await api.sync.info()).connected, false)
  assert.equal((await api.sync.info()).appKey, false)
  await assert.rejects(api.sync.connect(), /app key/)
  await assert.rejects(api.sync.set({ appKey: 'not a key!' }), /doesn’t look like/)
  assert.equal((await api.sync.set({ appKey: ' testkey123456ab ' })).appKey, true)
  assert.equal(JSON.parse(fs.readFileSync(path.join(FILES, 'sync.json'), 'utf8')).appKey, 'testkey123456ab', 'kept on the device')
  assert.deepEqual(await api.sync.connect(), { needCode: true })
  assert.match(fake.signIn, /client_id=testkey123456ab/)
  assert.match(fake.signIn, /^https:\/\/www\.dropbox\.com\/oauth2\/authorize\?.*code_challenge=/)
  await api.sync.submitCode('from dropbox')
  assert.equal(fake.secrets.dropbox, 'fake-refresh', 'sign-in kept in the key store')
  const st = await api.sync.now()
  assert.equal(st.error, null)
  assert.equal(st.primary, false, 'Android is not the main device')
  const lib = await api.library.get()
  const w = Object.values(lib.books).find(b => b.title === 'Walden')
  assert.ok(w, 'the computer’s book arrived')
  assert.equal(w.path, 'sr-book:Walden.epub')
  assert.equal(fs.readFileSync(path.join(FILES, 'books', 'Walden.epub'), 'utf8'), 'walden contents')
  assert.equal(w.fraction, 0.3)
  // this device's books went the other way
  await pc.sync()
  assert.equal(fs.readFileSync(pc.byTitle('Journal')?.path ?? '', 'utf8'), 'a journal read on the tablet', 'this device’s book reached the computer')
  // reading here moves the computer
  tick(5000)
  await api.library.upsert(w.path, { cfi: 'epubcfi(/6/70!)', fraction: 0.7, chapter: 'Higher Laws', lastOpened: Date.now(), posAt: true })
  await api.sync.now()
  await pc.sync()
  assert.equal(pc.byTitle('Walden').fraction, 0.7)
  // removed on the computer: removed here, stored copy too
  pc.remove(pc.byTitle('Walden').id)
  await pc.sync()
  await api.sync.now()
  assert.ok(!Object.values((await api.library.get()).books).some(b => b.title === 'Walden'))
  assert.ok(!fs.existsSync(path.join(FILES, 'books', 'Walden.epub')))
  assert.ok(events.some(e => e.type === 'library'))
  await api.sync.disconnect({ removeDeviceFile: true })
  assert.equal(fake.secrets.dropbox, undefined)
})

test('sync: a book file that’s here already is used; a late save doesn’t bring back a removed book', async () => {
  const { device } = await import('./sync-device.mjs')
  const pc = device('PC 2', { primary: true, dropbox: fakeDbx() })
  pc.addBook('Emma.epub', 'emma contents')
  pc.addBook('Persuasion.epub', 'persuasion contents')
  await pc.connect()
  // files without an entry: the app ended before the library was saved, or another book of that name
  addBook('Emma.epub', 'emma contents')
  addBook('Persuasion.epub', 'notes on Persuasion')
  const api = await loadApi()
  if (!(await api.sync.info()).appKey) await api.sync.set({ appKey: 'testkey123456ab' })
  await api.sync.connect(); await api.sync.submitCode('from dropbox')
  assert.equal((await api.sync.now()).error, null)
  const pathOf = async title => Object.values((await api.library.get()).books).find(b => b.title === title)?.path
  assert.equal(await pathOf('Emma'), 'sr-book:Emma.epub')
  assert.equal(await pathOf('Persuasion'), 'sr-book:Persuasion (2).epub')
  assert.equal(fs.readFileSync(path.join(FILES, 'books', 'Persuasion.epub'), 'utf8'), 'notes on Persuasion')
  assert.deepEqual(fs.readdirSync(path.join(FILES, 'sync-tmp')), [])
  // a sync looks at the stored books in one native call, not one for each
  const { stat, writeBase64 } = SR
  let looked = 0
  SR.stat = o => { if (o.path.startsWith('books/')) looked++; return stat(o) }
  try { await api.sync.now() } finally { SR.stat = stat }
  assert.equal(looked, 0)
  // removed (here, or on another device) while its new cover is written
  const ref = 'sr-book:Emma.epub', id = sha16(ref)
  SR.writeBase64 = async o => { await writeBase64(o); await api.library.remove(id) }
  try { await assert.rejects(api.library.upsert(ref, { cover: JPEG }), /not found/) } finally { SR.writeBase64 = writeBase64 }
  assert.equal(await pathOf('Emma'), undefined)
  assert.ok(!fs.existsSync(path.join(FILES, 'covers', id + '.jpg')))
  await api.sync.disconnect({ removeDeviceFile: true })
})

test('sync: a sign-in survives Android ending the app while Dropbox’s page is open', async () => {
  let api = await loadApi()
  if (!(await api.sync.info()).appKey) await api.sync.set({ appKey: 'testkey123456ab' })
  assert.deepEqual(await api.sync.connect(), { needCode: true })
  api = await loadApi() // the app was ended and started again
  const st = await api.sync.info()
  assert.equal(st.awaitingCode, true, 'the dialog asks for the code again')
  await api.sync.submitCode('from dropbox')
  assert.equal((await api.sync.info()).connected, true)
  assert.equal((await api.sync.info()).awaitingCode, undefined)
  assert.equal(JSON.parse(fs.readFileSync(path.join(FILES, 'sync.json'), 'utf8')).pendingAuth, undefined, 'the verifier is gone once used')
  await api.sync.disconnect({ removeDeviceFile: true })
})
