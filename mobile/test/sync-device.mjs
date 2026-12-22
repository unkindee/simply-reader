// A simulated device for sync tests: its own library, files and sync state, kept the way
// desktop main keeps them, on a shared fake Dropbox (scripts/fake-dropbox.mjs).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createSync, stampChanges, ownStatsByHash } from '../../src/shared/sync.mjs'
import { LIBRARY_FIELDS, ontoLatest } from '../../src/shared/rules.mjs'

export const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-sync-test-'))
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {} })
export let clock = 1_700_000_000_000
export const tick = (ms = 1000) => (clock += ms)
export const sha = b => crypto.createHash('sha256').update(b).digest('hex')

export function device(name, { primary = false, dropbox }) {
  const dir = path.join(TMP, name), books = path.join(dir, 'books'), covers = path.join(dir, 'covers'), tmp = path.join(dir, 'tmp')
  for (const d of [books, covers, tmp]) fs.mkdirSync(d, { recursive: true })
  const d = {
    name, dir, events: [], open: null, skew: 0,
    lib: { books: {} }, stats: { days: {}, books: {} }, goals: null,
    state: { deviceId: crypto.randomBytes(8).toString('hex'), deviceName: name, primary }, cache: null, refresh: null,
  }
  const idOf = p => crypto.createHash('sha1').update(p).digest('hex').slice(0, 16)
  d.host = {
    platform: 'test', appKey: 'fake',
    http: async ({ url, headers, body, bodyFile, saveTo }) => {
      let data = body == null ? null : Buffer.from(body)
      if (bodyFile) data = fs.readFileSync(bodyFile.ref).subarray(bodyFile.offset, bodyFile.offset + bodyFile.length)
      const r = await dropbox.handle({ url, headers, body: data })
      if (saveTo && r.status === 200) { fs.writeFileSync(saveTo, r.body); return { status: 200, headers: r.headers, text: '' } }
      return { status: r.status, headers: r.headers, text: r.body.toString('utf8') }
    },
    getRefresh: async () => d.refresh, setRefresh: async t => { d.refresh = t },
    me: () => d.state.deviceId, primary: () => d.state.primary, now: () => clock + d.skew,
    state: () => d.state, saveState: async () => {},
    cache: async () => (d.cache ??= { files: {}, revs: {} }), saveCache: async () => {},
    library: async () => d.lib, saveLibrary: async () => {},
    async describe(e) {
      if (!fs.existsSync(e.path)) return false
      const buf = fs.readFileSync(e.path)
      if (e.hash && e.storedName) return false
      Object.assign(e, { hash: sha(buf), storedName: path.basename(e.path), size: buf.length })
      return true
    },
    ownStats: () => ownStatsByHash(d.stats, d.lib), goals: () => d.goals,
    bookRef: async e => fs.existsSync(e.path) ? e.path : null,
    coverRef: async e => { const f = path.join(covers, e.id + '.jpg'); return fs.existsSync(f) ? { ref: f, size: fs.statSync(f).size } : null },
    tempRef: async n => path.join(tmp, crypto.randomBytes(4).toString('hex') + n),
    dropTemp: async t => fs.rmSync(t, { force: true }),
    async placeBook(t, n, hash) {
      if (sha(fs.readFileSync(t)) !== hash) { fs.rmSync(t, { force: true }); return null } // as main.js and the adapter do
      let dest = path.join(books, n)
      for (let k = 2; fs.existsSync(dest); k++) dest = path.join(books, n.replace(/(\.\w+)$/, ` (${k})$1`))
      fs.renameSync(t, dest)
      return dest
    },
    async addEntry(p, fields) {
      const id = idOf(p)
      return (d.lib.books[id] ??= { id, path: p, ...fields, storedName: path.basename(p), size: fs.statSync(p).size })
    },
    async removeEntry(e) { delete d.lib.books[e.id]; fs.rmSync(e.path, { force: true }) },
    async writeCover(e, t) { fs.renameSync(t, path.join(covers, e.id + '.jpg')); e.cover = `cover:${e.id}:${clock}`; e.customCover = true },
    isOpen: e => d.open === e.id,
    setGoals: async g => { d.goals = g },
    emit: ev => d.events.push(ev),
  }
  d.engine = createSync(d.host)
  // the window's library writes, the way main's library-upsert does them
  d.upsert = (id, data) => {
    const prev = d.lib.books[id]
    if (prev) data = ontoLatest(prev, data)
    const before = prev ? { ...prev } : null
    const e = prev ?? { id, added: clock, annotations: [], bookmarks: [] }
    for (const k of LIBRARY_FIELDS) if (k in data) e[k] = data[k]
    if (data.path) e.path = data.path
    stampChanges(before, e, data, d.engine.ctx())
    d.lib.books[id] = e
    d.engine.changed()
    return e
  }
  d.addBook = (file, text) => {
    const p = path.join(books, file)
    fs.writeFileSync(p, text)
    return d.upsert(idOf(p), { path: p, title: file.replace(/\.\w+$/, ''), author: 'A. Writer', format: 'EPUB' })
  }
  // text: the first words of that page, which the window saves with the position
  d.read = (id, fraction, text) => {
    tick()
    const cfi = `epubcfi(/6/${Math.round(fraction * 100)}!)`
    return d.upsert(id, { cfi, fraction, chapter: 'Ch', lastOpened: clock, ...(text ? { excerpt: { cfi, text } } : {}), posAt: true })
  }
  d.remove = id => { tick(); const e = d.lib.books[id]; d.engine.noteRemoved(e); delete d.lib.books[id]; d.engine.changed() }
  d.setGoals = goals => { tick(); d.goals = goals; d.engine.noteGoals(goals); d.engine.changed() }
  d.byTitle = t => Object.values(d.lib.books).find(b => b.title === t)
  d.connect = async () => { await d.engine.connect({ code: 'x', verifier: 'v' }); await d.engine.now() }
  d.sync = async () => { tick(); await d.engine.now(); assert.equal(d.engine.status().error, null, `${name}: ${d.engine.status().error}`) }
  return d
}

