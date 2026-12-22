// More of the sync engine (src/shared/sync.mjs): cases that each need devices, and a Dropbox
// folder, of their own. The everyday flows are in sync.test.mjs. Run with: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fakeDropbox } from '../../scripts/fake-dropbox.mjs'
import { mergeLists, ontoLatest, placeOf } from '../../src/shared/rules.mjs'
import { TMP, tick, sha, device, clock } from './sync-device.mjs'

const RETRY = 5 * 60e3 + 1 // a file that failed is tried again after FILE_RETRY (sync.mjs)
const DAY = 86400e3
let groups = 0
// a Dropbox of its own and the devices on it: setup('PC*', 'Tablet') (* a main device)
function setup(...names) {
  const n = ++groups, root = path.join(TMP, `dropbox-${n}`), dropbox = fakeDropbox(root)
  const add = name => device(`${name.replace('*', '')} ${n}`, { primary: name.endsWith('*'), dropbox })
  const inFolder = (what, name) => path.join(root, 'v1', what, name)
  return { dropbox, add, devices: names.map(add),
    folder: path.join(root, 'v1'), bookFile: text => inFolder('books', `${sha(text)}.epub`), deviceFile: d => inFolder('devices', `${d.state.deviceId}.json`) }
}
const arg = req => req.headers['Dropbox-API-Arg'] ?? ''
const isDownload = (req, what) => /files\/download/.test(req.url) && arg(req).includes(`/v1/${what}/`)
const isUpload = (req, what) => /files\/upload/.test(req.url) && arg(req).includes(`/v1/${what}/`)
const refuse = summary => Promise.resolve({ status: 409, headers: {}, body: Buffer.from(JSON.stringify({ error_summary: summary })) })
const timedOut = () => Promise.reject(new Error('The connection to Dropbox timed out'))
// runs fn while Dropbox's answers go through `change(req, handle)`
async function through(dropbox, change, fn) {
  const { handle } = dropbox
  dropbox.handle = req => change(req, handle)
  try { return await fn() } finally { dropbox.handle = handle }
}
// What happens on a device while a sync there waits for Dropbox: `change` during its first
// request, then, in another sync, during the second… until a sync makes no more requests
async function duringEach(dropbox, dev, { before, change, after }) {
  for (let at = 0; at < 50; at++) {
    await before(at)
    let n = 0, done = false
    await through(dropbox, async (req, handle) => {
      const r = await handle(req)
      if (n++ === at) { done = true; change(at) }
      return r
    }, () => dev.sync())
    if (!done) { assert.ok(at > 3); return }
    await after(at)
  }
  assert.fail('a sync that never ends')
}
const note = (n, text, more) => ({ value: `epubcfi(/6/${n}!/4/2,/1:0,/1:5)`, color: 'yellow', text, created: clock, fraction: n / 100, ...more })
const mark = n => ({ cfi: `epubcfi(/6/${n}!/4/2)`, label: `Mark ${n}`, created: clock })
const texts = e => (e?.annotations ?? []).map(a => a.text)
const titles = d => Object.values(d.lib.books).map(b => b.title).sort()
const giveCover = (d, id, text) => {
  fs.writeFileSync(path.join(d.dir, 'covers', id + '.jpg'), text)
  tick(); d.upsert(id, { customCover: true, cover: `cover:${id}:${clock}` })
}
const coverOf = (d, title) => fs.readFileSync(path.join(d.dir, 'covers', d.byTitle(title).id + '.jpg'), 'utf8')

// ---------------------------------------------------------------- changes made while a sync runs
test('a page turned while a sync runs isn’t put back', async () => {
  const { dropbox, devices: [pc, tab] } = setup('PC*', 'Tablet')
  const a = pc.addBook('Alder.epub', 'alder contents')
  pc.read(a.id, 0.2)
  await pc.connect(); await tab.connect()
  const t = tab.byTitle('Alder')
  let page = 0.3
  await duringEach(dropbox, tab, {
    async before(at) {
      tab.read(t.id, page += 0.001) // the page this sync sends
      tick(); pc.upsert(a.id, { collections: [`Shelf ${at}`] }); await pc.sync()
      tab.events.length = 0
    },
    change: () => tab.read(t.id, page += 0.001),
    async after(at) {
      assert.equal(tab.byTitle('Alder').fraction, page, `the last page turned to (request ${at})`)
      assert.deepEqual(tab.events.filter(e => e.moved?.length), [], 'no “Read further on” this same device')
      await tab.sync(); await pc.sync()
      assert.equal(pc.byTitle('Alder').fraction, page)
    },
  })
})

test('notes edited and deleted while a sync runs stay that way', async () => {
  const { dropbox, devices: [pc, tab] } = setup('PC*', 'Tablet')
  pc.addBook('Birch.epub', 'birch contents')
  await pc.connect(); await tab.connect()
  const t = tab.byTitle('Birch')
  const notes = d => d.byTitle('Birch').annotations.map(a => [a.text, a.note])
  await duringEach(dropbox, tab, {
    async before(at) {
      tick(); tab.upsert(t.id, { annotations: [note(2, 'one'), note(4, 'two')], bookmarks: [mark(3)] })
      await tab.sync(); await pc.sync()
      tick(); tab.upsert(t.id, { annotations: [note(2, 'one', { note: `first ${at}` }), note(4, 'two')] })
    },
    change: at => { tick(); tab.upsert(t.id, { annotations: [note(2, 'one', { note: `again ${at}` })], bookmarks: [] }) },
    async after(at) {
      assert.deepEqual([notes(tab), tab.byTitle('Birch').bookmarks], [[['one', `again ${at}`]], []], `request ${at}`)
      await tab.sync(); await pc.sync()
      assert.deepEqual([notes(pc), pc.byTitle('Birch').bookmarks], [[['one', `again ${at}`]], []], `request ${at}, on the PC`)
    },
  })
})

test('goals set while a sync runs stay', async () => {
  const { dropbox, devices: [pc, tab] } = setup('PC*', 'Tablet')
  pc.addBook('Cedar.epub', 'cedar contents')
  pc.setGoals({ dailyMinutes: 20, yearBooks: null })
  await pc.connect()
  let set = false
  // the goal is set on the tablet while its first book downloads
  await through(dropbox, async (req, handle) => {
    if (isDownload(req, 'books') && !set) { set = true; tab.setGoals({ dailyMinutes: 45, yearBooks: null }) }
    return handle(req)
  }, () => tab.connect())
  assert.ok(set)
  assert.equal(tab.goals.dailyMinutes, 45)
  await tab.sync(); await pc.sync()
  assert.equal(pc.goals?.dailyMinutes, 45)
})

test('goals set before sync was travel; a joining device’s give way to the main device’s', async () => {
  const { add, devices: [pc, tab] } = setup('PC*', 'Tablet')
  pc.goals = { dailyMinutes: 20, yearBooks: 12 } // no record of when
  await pc.connect(); await tab.connect()
  assert.deepEqual(tab.goals, { dailyMinutes: 20, yearBooks: 12 })
  const phone = add('Phone')
  phone.goals = { dailyMinutes: 5, yearBooks: null }
  await phone.connect(); await pc.sync()
  assert.deepEqual([phone.goals, pc.goals], [{ dailyMinutes: 20, yearBooks: 12 }, { dailyMinutes: 20, yearBooks: 12 }])
  phone.setGoals({ dailyMinutes: null, yearBooks: null }) // turned off: a change like any other
  await phone.sync(); await pc.sync(); await tab.sync()
  assert.deepEqual([pc.goals, tab.goals], [{ dailyMinutes: null, yearBooks: null }, { dailyMinutes: null, yearBooks: null }])
  // a restore on a device nobody syncs with keeps the backup's
  const { devices: [alone] } = setup('PC*')
  alone.setGoals({ dailyMinutes: 30, yearBooks: null })
  await alone.connect()
  alone.goals = { dailyMinutes: 10, yearBooks: null }
  await alone.sync(); await alone.sync()
  assert.deepEqual(alone.goals, { dailyMinutes: 10, yearBooks: null })
})

test('a cover chosen while another one downloads stays', async () => {
  const { dropbox, devices: [pc, tab] } = setup('PC*', 'Tablet')
  const a = pc.addBook('Alder.epub', 'alder contents')
  await pc.connect(); await tab.connect()
  giveCover(pc, a.id, 'FROMPC')
  await pc.sync()
  let chosen = false
  await through(dropbox, async (req, handle) => {
    const r = await handle(req)
    if (isDownload(req, 'covers') && !chosen) { chosen = true; giveCover(tab, tab.byTitle('Alder').id, 'MINE') }
    return r
  }, () => tab.sync())
  assert.ok(chosen)
  assert.equal(coverOf(tab, 'Alder'), 'MINE')
  assert.deepEqual(fs.readdirSync(path.join(tab.dir, 'tmp')), [], 'the other one’s temp file is gone')
  await tab.sync(); await pc.sync()
  assert.equal(coverOf(pc, 'Alder'), 'MINE', 'the newer choice')
})

test('what the window saves before it has heard of another device’s changes keeps them', async () => {
  const { devices: [pc, tab] } = setup('PC*', 'Tablet')
  const a = pc.addBook('Alder.epub', 'alder contents')
  tick(); pc.upsert(a.id, { annotations: [note(2, 'one'), note(6, 'three')], bookmarks: [mark(2)] })
  pc.read(a.id, 0.2)
  await pc.connect(); await tab.connect()
  const t = tab.byTitle('Alder'), had = structuredClone(t)
  // on the PC: a page read, a highlight added, another one deleted, a bookmark added
  pc.read(a.id, 0.5, 'further on')
  tick(); pc.upsert(a.id, { annotations: [note(2, 'one'), note(4, 'two')], bookmarks: [mark(2), mark(8)] })
  await pc.sync(); await tab.sync()
  // the tablet's window has the book open as it was: a new layout of the old page, a new
  // highlight, and the bookmark taken off
  tab.upsert(t.id, { posFrom: placeOf(had), cfi: had.cfi + '#layout', fraction: 0.199, chapter: 'Old', lastOpened: clock, excerpt: { cfi: had.cfi + '#layout', text: 'old' } })
  assert.deepEqual([t.fraction, t.excerpt.text], [0.5, 'further on'])
  tick(); tab.upsert(t.id, { notesFrom: { annotations: had.annotations, bookmarks: had.bookmarks }, annotations: [...structuredClone(had.annotations), note(8, 'mine')], bookmarks: [] })
  await tab.sync(); await pc.sync()
  for (const d of [tab, pc]) {
    const e = d.byTitle('Alder')
    assert.deepEqual([e.fraction, texts(e), e.bookmarks.map(b => b.label)], [0.5, ['one', 'two', 'mine'], ['Mark 8']], d.name)
  }
  // a page the reader turned to goes over it, wherever it was turned from
  tick(); tab.upsert(t.id, { posFrom: placeOf(had), posAt: true, cfi: 'epubcfi(/6/21!)', fraction: 0.21, lastOpened: clock })
  assert.equal(t.fraction, 0.21)
})

test('mergeLists and ontoLatest', () => {
  const x = (k, v) => ({ k, v })
  assert.deepEqual(mergeLists([x(1), x(2), x(3)], [x(1), x(2, 'mine'), x(4)], [x(1, 'theirs'), x(2, 'theirs'), x(3), x(5)], 'k'),
    [x(1, 'theirs'), x(2, 'mine'), x(4), x(5)], 'edited there, edited on both sides, added here, deleted here, added there')
  assert.deepEqual(mergeLists([x(1)], [x(1)], [], 'k'), [], 'deleted there')
  assert.deepEqual(mergeLists(undefined, [x(1)], undefined, 'k'), [x(1)])
  assert.deepEqual(mergeLists([x(1, 'a')], [{ v: 'a', k: 1, w: undefined }], [x(1, 'theirs')], 'k'), [x(1, 'theirs')], 'the order of the fields isn’t an edit')
  const same = { annotations: [note(8, 'b'), note(2, 'a')] }
  assert.deepEqual(ontoLatest(same, { ...same, notesFrom: same }).annotations.map(a => a.text), ['b', 'a'], 'nothing new there: the window’s order')
  const pos = { cfi: 'c2', fraction: 0.2, lastOpened: 5 }, knew = placeOf({ cfi: 'c1', fraction: 0.1 })
  assert.deepEqual(ontoLatest({ cfi: 'c1', fraction: 0.1 }, { ...pos, posFrom: knew }), pos, 'the place it knew')
  assert.deepEqual(ontoLatest({ cfi: 'c9', fraction: 0.9 }, { ...pos, posFrom: knew }), { lastOpened: 5 })
  assert.deepEqual(ontoLatest({ cfi: 'c1', fraction: 1 }, { ...pos, posFrom: knew }), { lastOpened: 5 }, 'marked as finished there')
  assert.deepEqual(ontoLatest({}, { ...pos, posFrom: placeOf({}) }), pos, 'never read')
  assert.deepEqual(ontoLatest({ cfi: 'c9' }, pos), pos, 'a save that doesn’t say')
})

// ---------------------------------------------------------------- files that fail, and long transfers
test('a book that can’t be downloaded holds back neither this device’s page nor the other books', async () => {
  const { dropbox, devices: [pc, tab] } = setup('PC*', 'Tablet')
  const a = pc.addBook('Alder.epub', 'alder contents')
  pc.read(a.id, 0.2)
  await pc.connect(); await tab.connect()
  pc.addBook('Broken.pdf', 'broken contents')
  pc.addBook('Cedar.epub', 'cedar contents, a little longer')
  await pc.sync()
  tab.read(tab.byTitle('Alder').id, 0.4)
  await through(dropbox, (req, handle) => isDownload(req, 'books') && arg(req).includes(sha('broken contents'))
    ? Promise.reject(Object.assign(new Error('EACCES: permission denied'), { local: true })) : handle(req),
  async () => { tick(); await tab.engine.now() })
  assert.ok(tab.byTitle('Cedar'), 'the book after it came')
  assert.equal(tab.engine.status().errorKind, 'file', 'not a failed sync')
  assert.match(tab.engine.status().error ?? '', /^“Broken” wasn’t downloaded\. It couldn’t be saved on this device\./)
  await pc.sync()
  assert.equal(pc.byTitle('Alder').fraction, 0.4, 'the page read on the tablet went')
})

test('downloads that fail, or a full disk, don’t keep this device’s books from going', async () => {
  const { dropbox, bookFile, devices: [pc, tab] } = setup('PC*', 'Tablet')
  await pc.connect(); await tab.connect()
  pc.addBook('Large.epub', 'large contents')
  await pc.sync()
  tab.addBook('Mine.epub', 'mine contents')
  await through(dropbox, (req, handle) => isDownload(req, 'books') ? timedOut() : handle(req), async () => { tick(); await tab.engine.now() })
  assert.ok(fs.existsSync(bookFile('mine contents')))
  assert.match(tab.engine.status().error, /^“Large” wasn’t downloaded\. The connection to Dropbox timed out\./)
  // the user asks for a sync: it's tried again at once; then the disk is full
  tab.addBook('Second.epub', 'second contents')
  const { placeBook } = tab.host
  tab.host.placeBook = async () => { throw Object.assign(new Error('ENOSPC: no space left on device, rename'), { code: 'ENOSPC' }) }
  try { tick(); await tab.engine.now(0, true) } finally { tab.host.placeBook = placeBook }
  assert.ok(fs.existsSync(bookFile('second contents')))
  assert.match(tab.engine.status().error, /^“Large” wasn’t downloaded\. There isn’t enough free storage on this device\./)
  assert.deepEqual(fs.readdirSync(path.join(tab.dir, 'tmp')), [], 'its temp file is gone')
  tick(RETRY); await tab.sync()
  assert.ok(tab.byTitle('Large'))
})

test('a book that arrived is shown also when the library couldn’t be saved', async () => {
  const { devices: [pc, tab] } = setup('PC*', 'Tablet')
  pc.addBook('Alder.epub', 'alder contents')
  await pc.connect()
  const { saveLibrary } = tab.host
  tab.host.saveLibrary = async () => { if (tab.byTitle('Alder')) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }) }
  try { await tab.connect() } finally { tab.host.saveLibrary = saveLibrary }
  assert.ok(tab.byTitle('Alder'))
  assert.equal(tab.events.find(e => e.added)?.added, 1)
  assert.equal(tab.engine.status().errorKind, 'file')
})

test('a damaged book is downloaded once; one cut short in the folder is sent again', async () => {
  const { dropbox, bookFile, devices: [pc, tab] } = setup('PC*', 'Tablet')
  pc.addBook('Alder.epub', 'alder contents')
  await pc.connect()
  fs.writeFileSync(bookFile('alder contents'), 'ALDER contents')
  let downloads = 0
  const count = (req, handle) => { if (isDownload(req, 'books')) downloads++; return handle(req) }
  await through(dropbox, count, async () => { await tab.connect(); await tab.sync(); tick(RETRY); await tab.sync() })
  assert.deepEqual([downloads, tab.byTitle('Alder')], [1, undefined])
  fs.writeFileSync(bookFile('alder contents'), 'alder contents') // sent again, by whatever has it
  await tab.sync()
  assert.ok(tab.byTitle('Alder'))

  pc.addBook('Birch.epub', 'birch contents')
  await pc.sync()
  fs.writeFileSync(bookFile('birch contents'), 'birch')
  downloads = 0
  await through(dropbox, count, () => tab.sync())
  assert.equal(downloads, 0, 'not even fetched')
  await pc.sync(); await tab.sync()
  assert.equal(fs.readFileSync(tab.byTitle('Birch').path, 'utf8'), 'birch contents')
})

test('a sync asked for while files go up runs between two of them', async () => {
  const { dropbox, bookFile, devices: [pc, tab] } = setup('PC*', 'Tablet')
  const a = pc.addBook('Alder.epub', 'alder contents')
  await pc.connect(); await tab.connect()
  for (const t of ['one', 'two', 'three']) tab.addBook(`${t}.epub`, `book ${t}`)
  const went = []
  let opened = null
  await through(dropbox, async (req, handle) => {
    if (isUpload(req, 'books')) {
      went.push(String(req.body))
      if (went.length === 1) {
        // the PC's page moves, and the tablet opens that book: it waits for the newest page only
        pc.read(a.id, 0.7); await pc.engine.now()
        tab.engine.now(2000).then(() => { opened = [went.length, tab.byTitle('Alder').fraction] })
      }
    }
    return handle(req)
  }, () => tab.sync())
  assert.deepEqual(opened, [1, 0.7], 'it had it before the second book went')
  assert.equal(went.length, 3, 'then the others went, each once')
  for (const t of ['one', 'two', 'three']) assert.ok(fs.existsSync(bookFile(`book ${t}`)))
})

test('a large book goes on where it stopped', async () => {
  const { dropbox, bookFile, devices: [pc, tab] } = setup('PC*', 'Tablet')
  await pc.connect(); await tab.connect()
  const MB = 1024 * 1024
  let steps = []
  const step = req => /upload_session\/(\w+)/.exec(req.url)?.[1]
  const offset = req => (JSON.parse(arg(req)).cursor?.offset ?? 0) / MB
  // what happens to one of its three pieces, then a sync that goes well
  const interruptedAt = async (n, what, then) => {
    const big = Buffer.alloc(20 * MB, 'abc'[n % 3] + n)
    tab.addBook(`Big ${n}.epub`, big)
    steps = []
    const watch = change => (req, handle) => {
      if (!step(req)) return handle(req)
      steps.push(`${step(req).split('_')[0]} ${offset(req)}`)
      return change ? change(req, handle) : handle(req)
    }
    await through(dropbox, watch(what), async () => { tick(); await tab.engine.now() })
    steps.push('|')
    then?.()
    await through(dropbox, watch(), async () => { tick(RETRY); await tab.sync() })
    assert.ok(fs.readFileSync(bookFile(big)).equals(big), 'whole')
    return steps.join(' ')
  }
  assert.equal(await interruptedAt(1, (req, handle) => step(req) === 'append_v2' ? timedOut() : handle(req)),
    'start 0 append 8 | append 8 finish 16')
  assert.equal(await interruptedAt(2, async (req, handle) => { const r = await handle(req); return step(req) === 'append_v2' ? timedOut() : r }),
    'start 0 append 8 | append 8 finish 16', 'the piece had arrived, only the answer got lost: Dropbox says so')
  assert.equal(await interruptedAt(3, (req, handle) => step(req) === 'finish' ? timedOut() : handle(req), () => dropbox.sessions.clear()),
    'start 0 append 8 finish 16 | finish 16 start 0 append 8 finish 16', 'Dropbox no longer has the pieces')
  assert.equal(await interruptedAt(4, (req, handle) => {
    if (step(req) !== 'finish') return handle(req)
    dropbox.sessions.get(JSON.parse(arg(req)).cursor.session_id).push(req.body)
    return refuse('path/insufficient_space/..')
  }), 'start 0 append 8 finish 16 | finish 16 finish 20', 'it has it all, there was only no room for it')
  assert.deepEqual(tab.state.uploads, {})

  // a sync asked for meanwhile runs between two pieces, and the book isn't sent from the start
  const a = pc.addBook('Alder.epub', 'alder contents')
  await pc.sync(); await tab.sync()
  let page = null
  assert.equal(await interruptedAt(5, async (req, handle) => {
    if (step(req) === 'start') {
      pc.read(a.id, 0.7); await pc.engine.now()
      tab.engine.now(2000).then(() => { page = tab.byTitle('Alder').fraction; steps.push('page') })
    }
    return handle(req)
  }), 'start 0 page append 8 finish 16 |')
  assert.equal(page, 0.7)
})

test('a full Dropbox still lets the files of removed books go, which makes room', async () => {
  const { dropbox, bookFile, devices: [pc] } = setup('PC*')
  const a = pc.addBook('Alder.epub', 'alder contents')
  await pc.connect()
  pc.remove(a.id)
  pc.addBook('Birch.epub', 'birch contents')
  await through(dropbox, (req, handle) => /files\/upload/.test(req.url) && fs.existsSync(bookFile('alder contents')) ? refuse('path/insufficient_space/..') : handle(req),
    () => pc.sync())
  assert.deepEqual([fs.existsSync(bookFile('alder contents')), fs.existsSync(bookFile('birch contents'))], [false, true])
})

test('the file of a removed book goes a day later when the device that removed it doesn’t come back', async () => {
  const { dropbox, bookFile, devices: [pc, tab] } = setup('PC*', 'Tablet')
  const a = pc.addBook('Alder.epub', 'alder contents')
  await pc.connect(); await tab.connect()
  pc.remove(a.id)
  await through(dropbox, (req, handle) => /delete_v2/.test(req.url) ? timedOut() : handle(req), async () => { tick(); await pc.engine.now() })
  await tab.sync()
  assert.deepEqual(titles(tab), [])
  assert.ok(fs.existsSync(bookFile('alder contents')), 'left to the PC for now')
  tick(DAY); await tab.sync()
  assert.equal(fs.existsSync(bookFile('alder contents')), false)
})

test('a cover the folder doesn’t have is sent by a device that has it', async () => {
  const { add, folder, devices: [pc, tab] } = setup('PC*', 'Tablet')
  const a = tab.addBook('Alder.epub', 'alder contents')
  await tab.connect()
  giveCover(tab, a.id, 'MINE')
  await tab.sync(); await pc.connect()
  assert.equal(coverOf(pc, 'Alder'), 'MINE')
  const [name] = fs.readdirSync(path.join(folder, 'covers'))
  // another Dropbox account, or its folder emptied by hand: the tablet that chose it doesn't sync again
  fs.rmSync(path.join(folder, 'covers'), { recursive: true })
  await pc.engine.disconnect(); await pc.connect()
  assert.deepEqual(fs.readdirSync(path.join(folder, 'covers')), [name])
  const phone = add('Phone')
  await phone.connect()
  assert.equal(coverOf(phone, 'Alder'), 'MINE')
})

test('leaving the app sends what changed here, without fetching anything', async () => {
  const { dropbox, bookFile, devices: [pc, tab] } = setup('PC*', 'Tablet')
  pc.addBook('Alder.epub', 'alder contents')
  await pc.connect(); await tab.connect()
  tab.read(tab.byTitle('Alder').id, 0.6)
  const requests = []
  await through(dropbox, (req, handle) => { requests.push(new URL(req.url).pathname); return handle(req) }, () => tab.engine.leave())
  assert.deepEqual(requests, ['/2/files/upload'])
  await pc.sync()
  assert.equal(pc.byTitle('Alder').fraction, 0.6)
  tab.addBook('New.epub', 'new contents') // just added: the other devices don't know of it at all
  await tab.engine.leave()
  assert.ok(fs.existsSync(bookFile('new contents')))
})

test('only a change made on another device wakes a device', async () => {
  const { devices: [pc, tab] } = setup('PC*', 'Tablet')
  const a = pc.addBook('Alder.epub', 'alder contents')
  await pc.connect(); await tab.connect()
  tab.read(tab.byTitle('Alder').id, 0.3)
  await tab.sync()
  assert.equal(await tab.engine.waitForChange(1), false, 'its own file, just written')
  pc.read(a.id, 0.5)
  await pc.sync()
  assert.equal(await tab.engine.waitForChange(1), true)
  await tab.sync()
  assert.equal(tab.byTitle('Alder').fraction, 0.5)
})

// ---------------------------------------------------------------- which change wins
test('the window hears of new notes before the books that come with them', async () => {
  const { dropbox, devices: [pc, tab] } = setup('PC*', 'Tablet')
  const a = pc.addBook('Alder.epub', 'alder contents')
  await pc.connect(); await tab.connect()
  tick(); pc.upsert(a.id, { annotations: [note(2, 'from the PC')] })
  pc.addBook('Large.pdf', 'large contents')
  await pc.sync()
  tab.events.length = 0
  let told = null
  await through(dropbox, (req, handle) => {
    if (isDownload(req, 'books')) told = tab.events.some(e => e.type === 'library' && e.changed.includes(tab.byTitle('Alder').id))
    return handle(req)
  }, () => tab.sync())
  assert.equal(told, true)
})

test('a book marked as unread is unread on every device', async () => {
  const { devices: [pc, tab] } = setup('PC*', 'Tablet')
  const a = pc.addBook('Alder.epub', 'alder contents')
  await pc.connect(); await tab.connect()
  tab.read(tab.byTitle('Alder').id, 0.6)
  await tab.sync(); await pc.sync()
  tick(); pc.upsert(a.id, { cfi: null, fraction: 0, lastOpened: null, chapter: null, finishedAt: null, posAt: true })
  await pc.sync(); await tab.sync(); await pc.sync()
  for (const d of [pc, tab]) {
    const e = d.byTitle('Alder')
    assert.deepEqual([e.cfi, e.fraction, e.chapter, e.lastOpened], [null, 0, null, null], d.name)
  }
})

test('what was read further on offline isn’t sent back to the main device’s older page', async () => {
  const { devices: [pc, tab] } = setup('PC*', 'Tablet')
  const a = pc.addBook('Alder.epub', 'alder contents')
  pc.read(a.id, 0.2)
  await pc.connect(); await tab.connect()
  const t = tab.byTitle('Alder'), both = (f, why) => { for (const d of [pc, tab]) assert.equal(d.byTitle('Alder').fraction, f, `${d.name}: ${why}`) }
  pc.read(a.id, 0.25); await pc.sync() // the tablet is off, and misses this page
  tab.read(t.id, 0.6)
  await tab.sync(); await pc.sync(); await tab.sync()
  both(0.6, 'newer and further on')
  pc.read(a.id, 0.3)
  await pc.sync(); await tab.sync()
  both(0.3, 'read on the PC after that, though further back')
  pc.read(a.id, 0.5); await pc.sync()
  tab.read(t.id, 0.4)
  await tab.sync(); await pc.sync()
  both(0.5, 'newer but behind: the main device’s')
  tab.read(t.id, 0.9)
  pc.read(a.id, 0.7); await pc.sync()
  await tab.sync(); await pc.sync()
  both(0.7, 'further on but older: the main device’s')
})

test('a device joining keeps what the main device never set', async () => {
  const { devices: [pc, tab] } = setup('PC*', 'Tablet')
  pc.addBook('Alder.epub', 'alder contents')
  const b = tab.addBook('Alder.epub', 'alder contents')
  fs.writeFileSync(path.join(tab.dir, 'covers', b.id + '.jpg'), 'MYJPEG')
  tick(); tab.upsert(b.id, { collections: ['Trees'], finishedAt: clock, title: 'The Alder', custom: { title: 'The Alder' }, customCover: true, cover: 'x' })
  await pc.connect(); await tab.connect()
  const t = tab.byTitle('The Alder')
  assert.ok(t, 'its title stays')
  assert.deepEqual([t.collections, !!t.finishedAt, t.customCover], [['Trees'], true, true])
  await pc.sync()
  const p = pc.byTitle('The Alder')
  assert.ok(p, 'and goes to the PC')
  assert.deepEqual([p.collections, p.finishedAt, p.customCover], [['Trees'], t.finishedAt, true])
  assert.equal(coverOf(pc, 'The Alder'), 'MYJPEG')
  // what the main device did set still wins over a device that joins
  tick(); pc.upsert(p.id, { collections: [] })
  await pc.sync(); await tab.sync()
  assert.deepEqual(tab.byTitle('The Alder').collections, [], 'an emptied list is a change like any other')
})

test('with no main device left, changes win over what it set before', async () => {
  const { add, folder, devices: [pc, tab] } = setup('PC*', 'Tablet')
  const a = pc.addBook('Alder.epub', 'alder contents')
  tick(); pc.upsert(a.id, { collections: ['PC'] })
  pc.read(a.id, 0.6)
  await pc.connect(); await tab.connect()
  await pc.engine.disconnect({ removeDeviceFile: true })
  assert.equal(fs.readdirSync(path.join(folder, 'devices')).length, 1)
  // a phone joins later: it never sees a main device's file, only what the tablet keeps from it
  const phone = add('Phone')
  await phone.connect()
  const f = phone.byTitle('Alder')
  assert.equal(f.fraction, 0.6)
  phone.read(f.id, 0.5)
  tick(); phone.upsert(f.id, { collections: ['Phone'] })
  await phone.sync(); await tab.sync(); await phone.sync()
  assert.deepEqual([phone, tab].map(d => [d.byTitle('Alder').fraction, d.byTitle('Alder').collections]), [[0.5, ['Phone']], [0.5, ['Phone']]])
})

test('a computer that stops being the main device keeps its own later changes', async () => {
  const { devices: [pc, tab] } = setup('PC*', 'Tablet')
  const a = pc.addBook('Alder.epub', 'alder contents')
  await pc.connect(); await tab.connect()
  tick(); pc.upsert(a.id, { collections: ['Before'] })
  await pc.sync(); await tab.sync()
  pc.state.primary = false
  tick(); pc.upsert(a.id, { collections: ['After'] })
  await pc.sync(); await tab.sync(); await pc.sync()
  assert.deepEqual([pc, tab].map(d => d.byTitle('Alder').collections), [['After'], ['After']])
})

test('a change made after seeing another device’s wins, also with the clock behind', async () => {
  const { devices: [tab, phone] } = setup('Tablet', 'Phone')
  const a = tab.addBook('Alder.epub', 'alder contents')
  await tab.connect(); await phone.connect()
  tab.skew = 10 * 60e3 // ten minutes fast
  tick(); tab.upsert(a.id, { collections: ['Tablet'], annotations: [note(2, 'one')] })
  await tab.sync(); await phone.sync()
  const f = phone.byTitle('Alder')
  assert.deepEqual(f.collections, ['Tablet'])
  tick(); phone.upsert(f.id, { collections: ['Phone'], annotations: [] })
  await phone.sync(); await tab.sync(); await phone.sync()
  assert.deepEqual([phone, tab].map(d => [d.byTitle('Alder').collections, texts(d.byTitle('Alder'))]), [[['Phone'], []], [['Phone'], []]])
})

test('a main device whose clock was once far ahead still wins with what it changes later', async () => {
  const { devices: [pc, tab] } = setup('PC*', 'Tablet')
  const a = pc.addBook('Alder.epub', 'alder contents')
  await pc.connect(); await tab.connect()
  pc.skew = 5 * 365 * DAY
  tick(); pc.upsert(a.id, { collections: ['Later'] })
  await pc.sync(); await tab.sync()
  pc.skew = 0
  tab.read(tab.byTitle('Alder').id, 0.3)
  await tab.sync(); await pc.sync()
  assert.equal(pc.byTitle('Alder').fraction, 0.3)
  pc.read(a.id, 0.5)
  await pc.sync(); await tab.sync(); await pc.sync()
  assert.deepEqual([pc, tab].map(d => d.byTitle('Alder').fraction), [0.5, 0.5])
  // and what it changed then can be changed again
  tick(); tab.upsert(tab.byTitle('Alder').id, { collections: ['Now'] })
  await tab.sync(); await pc.sync()
  assert.deepEqual(pc.byTitle('Alder').collections, ['Now'])
})

// ---------------------------------------------------------------- books removed, added again, restored
test('restoring a backup brings back what was removed on this device since, everywhere', async () => {
  const { devices: [pc, tab] } = setup('PC*', 'Tablet')
  const a = pc.addBook('Alder.epub', 'alder contents'), b = pc.addBook('Birch.epub', 'birch contents')
  tick(); pc.upsert(a.id, { annotations: [note(2, 'one'), note(4, 'two')] })
  tick(); pc.upsert(b.id, { annotations: [note(6, 'three')] })
  await pc.connect(); await tab.connect()
  const backup = structuredClone(pc.lib), files = Object.values(backup.books).map(e => [e.path, fs.readFileSync(e.path)])
  // removed by mistake, on the PC
  pc.remove(b.id); fs.rmSync(b.path)
  tick(); pc.upsert(a.id, { annotations: [note(4, 'two')] })
  await pc.sync(); await tab.sync()
  assert.deepEqual(titles(tab), ['Alder'])
  assert.deepEqual(texts(tab.byTitle('Alder')), ['two'])
  // the backup made before is restored there
  pc.lib = structuredClone(backup)
  for (const [f, data] of files) fs.writeFileSync(f, data)
  await pc.sync(); await tab.sync(); await pc.sync()
  for (const d of [pc, tab]) {
    assert.deepEqual(titles(d), ['Alder', 'Birch'], d.name)
    assert.deepEqual(texts(d.byTitle('Alder')), ['one', 'two'], d.name)
    assert.deepEqual(texts(d.byTitle('Birch')), ['three'], d.name)
  }
})

test('after a restore, what this device did since comes back from the others', async () => {
  const { devices: [pc, tab] } = setup('PC*', 'Tablet')
  const a = pc.addBook('Alder.epub', 'alder contents')
  await pc.connect(); await tab.connect()
  pc.read(a.id, 0.2)
  tick(); pc.upsert(a.id, { annotations: [note(2, 'one')] })
  const backup = structuredClone(pc.lib)
  for (const e of Object.values(backup.books)) delete e.sync // made before sync was set up
  pc.read(a.id, 0.6)
  tick(); pc.upsert(a.id, { annotations: [note(2, 'one', { note: 'thought' }), note(4, 'two')], collections: ['Trees'] })
  pc.addBook('Birch.epub', 'birch contents')
  pc.setGoals({ dailyMinutes: 30, yearBooks: 12 })
  await pc.sync(); await tab.sync()
  pc.lib = backup; pc.goals = { dailyMinutes: 10, yearBooks: null }
  fs.rmSync(path.join(pc.dir, 'books', 'Birch.epub'))
  await pc.sync(); await tab.sync()
  for (const d of [pc, tab]) {
    const e = d.byTitle('Alder')
    assert.deepEqual([e.fraction, e.annotations.map(n => [n.text, n.note]), e.collections], [0.6, [['one', 'thought'], ['two', undefined]], ['Trees']], d.name)
    assert.deepEqual(titles(d), ['Alder', 'Birch'], d.name)
    assert.deepEqual(d.goals, { dailyMinutes: 30, yearBooks: 12 }, d.name)
  }
})

test('a book added again on a device before its first sync isn’t taken by an older removal', async () => {
  const { devices: [pc, tab] } = setup('PC*', 'Tablet')
  const a = pc.addBook('Alder.epub', 'alder contents')
  pc.addBook('Birch.epub', 'birch contents')
  await pc.connect()
  pc.remove(a.id)
  await pc.sync()
  tick(DAY) // a day later, on a tablet that never synced
  tab.addBook('Alder.epub', 'alder contents')
  await tab.connect()
  assert.deepEqual(titles(tab), ['Alder', 'Birch'])
  await pc.sync()
  assert.deepEqual(titles(pc), ['Alder', 'Birch'])
})

test('a removed book added again stays, also with this device’s clock behind', async () => {
  for (const other of ['PC*', 'Phone']) {
    const { devices: [first, tab] } = setup(other, 'Tablet')
    const a = first.addBook('Alder.epub', 'alder contents')
    await first.connect(); await tab.connect()
    first.remove(a.id)
    await first.sync(); await tab.sync()
    assert.deepEqual(titles(tab), [])
    tab.skew = -10 * 60e3
    tick(); tab.addBook('Alder.epub', 'alder contents')
    await tab.sync(); await first.sync(); await tab.sync()
    assert.deepEqual([titles(tab), titles(first)], [['Alder'], ['Alder']], `removed on ${first.name}`)
  }
})

test('a 401 after a server error renews the sign-in instead of ending it', async () => {
  const { dropbox, devices: [pc] } = setup('PC*')
  pc.addBook('Alder.epub', 'alder contents')
  await pc.connect()
  const { setTimeout: real } = globalThis
  globalThis.setTimeout = (fn, ms, ...a) => real(fn, Math.min(ms, 5), ...a) // the wait after a server error
  let n = 0
  try {
    await through(dropbox, (req, handle) => {
      if (/list_folder/.test(req.url) && n < 2) return Promise.resolve({ status: ++n === 1 ? 503 : 401, headers: {}, body: Buffer.from('{}') })
      return handle(req)
    }, async () => { tick(); await pc.engine.now() })
  } finally { globalThis.setTimeout = real }
  assert.equal(n, 2)
  assert.equal(pc.engine.status().connected, true)
  assert.equal(pc.engine.status().error, null)
})
