// The fake native plugin (SimplyReaderPlugin.java and Capacitor's App) that the Android adapter
// (mobile/web/api.js) runs against in tests: files live in ordinary folders, ZIP files are
// written and read with the desktop app's own src/zip.js, and Dropbox is the fake one in
// scripts/fake-dropbox.mjs. Used by test/api.test.mjs (in Node) and test/ui-check.cjs (in a window).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { fakeDropbox } from '../../scripts/fake-dropbox.mjs'

const require = createRequire(import.meta.url)
const { writeZip, openZip } = require('../../src/zip.js')

// { FILES, CACHE, OUT, TMP }: the app's files and cache folders, where saved documents go, and
// the folder for the fake Dropbox. extra: more plugin methods (or replacements).
export function fakePlugin({ FILES, CACHE, OUT, TMP }, extra = {}) {
  const fake = { picks: [], pickFile: null, failWrites: false, saved: [], secrets: {}, signIn: null, updates: [], http: [] }
  const listeners = {}
  let dbx = null
  const fakeDbx = () => (dbx ??= fakeDropbox(path.join(TMP, 'dropbox')))
  const resolve = (root, rel) => {
    assert.ok(typeof rel === 'string' && rel && !rel.startsWith('/') && !rel.split('/').some(p => !p || p === '.' || p === '..'), `bad path ${rel}`)
    return path.join(root === 'cache' ? CACHE : FILES, rel)
  }
  const at = (o, key) => resolve(o[key + 'Root'] ?? o.root ?? 'files', o[key])
  const SR = {
    info: async () => ({ filesDir: FILES.replaceAll('\\', '/'), cacheDir: CACHE.replaceAll('\\', '/'), sdk: 35, version: '1.0.0' }),
    readText: async o => { const f = at(o, 'path'); return { text: fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null } },
    writeText: async o => {
      if (fake.failWrites) throw new Error('disk full')
      const f = at(o, 'path'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', o.text); fs.renameSync(f + '.tmp', f)
    },
    writeBase64: async o => { const f = at(o, 'path'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, Buffer.from(o.data, 'base64')) },
    stat: async o => { const f = at(o, 'path'); const s = fs.existsSync(f) && fs.statSync(f); return { exists: !!s, dir: !!s && s.isDirectory(), size: s && s.isFile() ? s.size : 0 } },
    list: async o => { const f = at(o, 'path'); const names = fs.existsSync(f) ? fs.readdirSync(f) : []; return { names, sizes: names.map(n => { const s = fs.statSync(path.join(f, n)); return s.isFile() ? s.size : -1 }) } },
    mkdir: async o => { fs.mkdirSync(at(o, 'path'), { recursive: true }) },
    remove: async o => { fs.rmSync(at(o, 'path'), { recursive: true, force: true }) },
    rename: async o => {
      const from = at(o, 'from'), to = at(o, 'to')
      if (!fs.existsSync(from)) { if (o.ifExists) return; throw new Error('Not found') }
      fs.mkdirSync(path.dirname(to), { recursive: true }); fs.renameSync(from, to)
    },
    freeSpace: async () => ({ bytes: 1e12 }),
    pickBooks: async () => { const r = fake.picks; fake.picks = []; return { refs: r, errors: [] } },
    takeOpenedFiles: async () => ({ refs: [], errors: [] }),
    pickFile: async o => {
      if (!fake.pickFile) return { cancelled: true }
      const dest = at(o, 'dest'); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(fake.pickFile, dest)
      return { cancelled: false, name: path.basename(fake.pickFile), size: fs.statSync(dest).size }
    },
    saveDocument: async o => {
      const dest = path.join(OUT, o.name)
      if (o.text != null) fs.writeFileSync(dest, o.text); else fs.copyFileSync(at(o, 'path'), dest)
      fake.saved.push(dest)
      return { saved: true, name: o.name }
    },
    zipCreate: async o => {
      const entries = o.entries.map(e => e.text != null ? { name: e.name, data: Buffer.from(e.text) } : { name: e.name, file: resolve(e.root ?? 'files', e.path) })
      const dest = at(o, 'dest'); fs.mkdirSync(path.dirname(dest), { recursive: true })
      return { size: await writeZip(dest, entries) }
    },
    zipList: async o => { const z = await openZip(at(o, 'path')); return { names: z.names, sizes: z.names.map(() => 0) } },
    zipReadText: async o => { const z = await openZip(at(o, 'path')); return { text: z.has(o.name) ? (await z.read(o.name)).toString('utf8') : null } },
    zipExtract: async o => {
      const z = await openZip(at(o, 'path'))
      for (const it of o.items) { const d = resolve(o.destRoot ?? 'files', it.dest); fs.mkdirSync(path.dirname(d), { recursive: true }); await z.extract(it.name, d) }
      return { bytes: 0 }
    },
    setChrome: async () => {}, setImmersive: async o => ({ on: o.on }), httpGet: async o => { fake.http.push(o.url); return { status: 404 } },
    // sync: Dropbox calls go to the fake Dropbox (scripts/fake-dropbox.mjs) in TMP/dropbox
    dropbox: async o => {
      let body = o.body == null ? null : Buffer.from(o.body)
      if (o.bodyFile) body = fs.readFileSync(resolve('files', o.bodyFile.path)).subarray(o.bodyFile.offset, o.bodyFile.offset + o.bodyFile.length)
      const r = await fakeDbx().handle({ url: o.url, headers: o.headers, body })
      if (o.saveTo && r.status === 200) { const f = resolve('files', o.saveTo); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, r.body); return { status: 200, headers: r.headers, text: '' } }
      return { status: r.status, headers: r.headers, text: r.body.toString('utf8') }
    },
    hashFile: async o => { const b = fs.readFileSync(at(o, 'path')); return { sha256: crypto.createHash('sha256').update(b).digest('hex'), size: b.length } },
    openSignIn: async o => { fake.signIn = o.url },
    secretGet: async o => ({ value: fake.secrets[o.name] }),
    secretSet: async o => { if (o.value == null) delete fake.secrets[o.name]; else fake.secrets[o.name] = o.value },
    addListener: (name, cb) => { (listeners[name] ??= new Set()).add(cb); return { remove() { listeners[name].delete(cb) } } },
    // the update: progress, then "the installer is open"
    installUpdate: async o => {
      fake.updates.push(o.version)
      for (const cb of listeners.updateProgress ?? []) cb({ done: 40, total: 100 })
      await new Promise(r => setTimeout(r, 400))
    },
  }
  const App = { addListener: () => ({ remove() {} }), exitApp: () => {} }
  Object.assign(SR, extra)
  return { SR, App, fake, dropbox: fakeDbx }
}
