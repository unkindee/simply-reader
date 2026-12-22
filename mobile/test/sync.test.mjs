// The sync engine (src/shared/sync.mjs) with simulated devices that share a fake Dropbox
// (scripts/fake-dropbox.mjs): each device has its own library, files and state, kept the way
// desktop main keeps them. Run with: npm test
import { test, before, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { addedAgain, furtherOn, pickRec, totalStats } from '../../src/shared/sync.mjs'
import { fakeDropbox } from '../../scripts/fake-dropbox.mjs'
import { TMP, tick, sha, device, clock } from './sync-device.mjs'
const RETRY = 5 * 60e3 + 1 // a book that failed is sent again after FILE_RETRY (sync.mjs)
// waits until fn() is true, in real time and without timers (some tests mock them)
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise(r => setImmediate(r))
  }
}
const deviceFile = d => path.join(TMP, 'dropbox', 'v1', 'devices', `${d.state.deviceId}.json`)
let dropbox, pc, tab
before(() => {
  dropbox = fakeDropbox(path.join(TMP, 'dropbox'))
  pc = device('PC', { primary: true, dropbox })
  tab = device('Tablet', { primary: false, dropbox })
})

test('pickRec: newest wins; the main device wins a conflict; a change made after seeing it wins', () => {
  const P = { at: 100, by: 'pc', pri: 1 }
  assert.equal(pickRec([P, { at: 200, by: 't', base: 50 }]), P, 'tablet had not seen the PC change: PC wins')
  const T = { at: 200, by: 't', base: 150 }
  assert.equal(pickRec([P, T]), T, 'tablet had seen it: newest wins')
  const skewed = { at: 90, by: 't', base: 120 } // tablet clock behind, but it saw the PC change
  assert.equal(pickRec([P, skewed]), skewed)
  assert.equal(pickRec([{ at: 0, by: 'pc', pri: 1 }, { at: 0, by: 't', base: 0 }]).by, 'pc', 'legacy tie: main device')
  assert.equal(pickRec([{ at: 5, by: 'a', base: 0 }, { at: 7, by: 'b', base: 0 }]).by, 'b', 'no main device: newest')
  const PC = { at: 100, by: 'pc', pri: 1, v: { fraction: 0.2 } }
  for (const base of [0, 50]) { // its first sync, or one that missed the PC's last page
    assert.equal(pickRec([PC, { at: 150, by: 'p', base, v: { fraction: 0.7 } }], furtherOn).by, 'p', 'newer and further on: kept')
    assert.equal(pickRec([PC, { at: 150, by: 'p', base, v: { fraction: 0.1 } }], furtherOn).by, 'pc', 'newer, but behind: PC')
    assert.equal(pickRec([PC, { at: 50, by: 'p', base, v: { fraction: 0.7 } }], furtherOn).by, 'pc', 'further on, but older: PC')
  }
  const gone = { at: 100, by: 'pc', pri: 1, del: 1 }
  assert.equal(pickRec([gone, { at: 150, by: 't', base: 50 }], addedAgain).by, 't', 'added after a removal it hadn’t heard of: kept')
  assert.equal(pickRec([gone, { at: 90, by: 't', base: 50 }], addedAgain).by, 'pc', 'added before it: removed')
})

test('books and positions go from the PC to the tablet', async () => {
  const a = pc.addBook('Alpha.epub', 'alpha book contents')
  pc.addBook('Beta.epub', 'beta book contents, longer')
  pc.read(a.id, 0.25)
  pc.stats.days['2026-12-01'] = { ms: 600000, pages: 20 }
  pc.stats.books[a.id] = 600000
  await pc.connect()
  assert.ok(fs.existsSync(path.join(TMP, 'dropbox', 'v1', 'books', sha('alpha book contents') + '.epub')), 'book uploaded')
  await tab.connect()
  const ta = tab.byTitle('Alpha')
  assert.ok(ta && tab.byTitle('Beta'), 'both books on the tablet')
  assert.equal(fs.readFileSync(ta.path, 'utf8'), 'alpha book contents')
  assert.equal(ta.fraction, 0.25)
  assert.equal(path.basename(ta.path), 'Alpha.epub')
  const total = totalStats(tab.stats, tab.state.others, new Map(Object.values(tab.lib.books).map(b => [b.hash, b.id])))
  assert.equal(total.days['2026-12-01'].ms, 600000, 'PC reading time shows on the tablet')
  assert.equal(total.books[ta.id], 600000)
})

test('reading on the tablet moves the PC to the newer page; the open book is told', async () => {
  const ta = tab.byTitle('Alpha'), pa = pc.byTitle('Alpha')
  tab.read(ta.id, 0.5)
  await tab.sync()
  pc.open = pa.id
  await pc.sync()
  assert.equal(pc.byTitle('Alpha').fraction, 0.5)
  const ev = pc.events.filter(e => e.type === 'library').pop()
  assert.equal(ev.moved?.[0]?.id, pa.id)
  assert.equal(ev.moved[0].device, 'Tablet')
  pc.open = null
  // and back: the PC reads further, the tablet follows
  pc.read(pa.id, 0.6)
  await pc.sync(); await tab.sync()
  assert.equal(tab.byTitle('Alpha').fraction, 0.6)
})

test('the first words of the page travel with the position, and only with it', async () => {
  const ta = tab.byTitle('Alpha')
  tab.read(ta.id, 0.65, 'It was a dark and stormy night')
  await tab.sync(); await pc.sync()
  assert.deepEqual(pc.byTitle('Alpha').excerpt, { cfi: 'epubcfi(/6/65!)', text: 'It was a dark and stormy night' })
  // a page from a version that sends no words: the old words aren't shown for it
  pc.read(pc.byTitle('Alpha').id, 0.66)
  await pc.sync(); await tab.sync()
  const t = tab.byTitle('Alpha')
  assert.equal(t.fraction, 0.66)
  assert.notEqual(t.excerpt?.cfi, t.cfi)
})

test('a conflict (both changed the same book before syncing) goes to the PC', async () => {
  const pb = pc.byTitle('Beta'), tb = tab.byTitle('Beta')
  pc.read(pb.id, 0.3); pc.upsert(pb.id, { collections: ['PC'] })
  tab.read(tb.id, 0.2); tab.upsert(tb.id, { collections: ['Tablet'] }) // later, but the tablet hasn't seen the PC's
  await tab.sync(); await pc.sync(); await tab.sync()
  for (const d of [pc, tab]) assert.deepEqual([d.byTitle('Beta').fraction, d.byTitle('Beta').collections], [0.3, ['PC']], d.name)
  // (a page read further on is kept: sync-cases.test.mjs)
})

test('highlights and bookmarks merge; a deletion stays deleted', async () => {
  const pa = pc.byTitle('Alpha'), ta = tab.byTitle('Alpha')
  tick(); pc.upsert(pa.id, { annotations: [{ value: 'epubcfi(/6/2!/4/2,/1:0,/1:5)', color: 'yellow', text: 'one', created: clock, fraction: 0.1 }] })
  tick(); tab.upsert(ta.id, { annotations: [{ value: 'epubcfi(/6/4!/4/2,/1:0,/1:5)', color: 'green', text: 'two', created: clock, fraction: 0.2 }], bookmarks: [{ cfi: 'epubcfi(/6/4!/4)', created: clock }] })
  await pc.sync(); await tab.sync(); await pc.sync()
  assert.deepEqual(pc.byTitle('Alpha').annotations.map(a => a.text).sort(), ['one', 'two'])
  assert.deepEqual(tab.byTitle('Alpha').annotations.map(a => a.text).sort(), ['one', 'two'])
  assert.equal(pc.byTitle('Alpha').bookmarks.length, 1)
  // the tablet deletes "one" (made on the PC) and edits "two"'s note
  const list = tab.byTitle('Alpha').annotations.filter(a => a.text !== 'one').map(a => ({ ...a, note: 'a note' }))
  tick(); tab.upsert(ta.id, { annotations: list })
  await tab.sync(); await pc.sync(); await tab.sync()
  assert.deepEqual(pc.byTitle('Alpha').annotations.map(a => [a.text, a.note]), [['two', 'a note']])
  assert.deepEqual(tab.byTitle('Alpha').annotations.map(a => a.text), ['two'])
})

test('collections, edited details and finished dates follow', async () => {
  const pb = pc.byTitle('Beta')
  tick(); pc.upsert(pb.id, { collections: ['Fiction'], custom: { title: 'Beta, revised' }, title: 'Beta, revised' })
  await pc.sync(); await tab.sync()
  const tb = tab.byTitle('Beta, revised')
  assert.ok(tb, 'title edit arrived')
  assert.deepEqual(tb.collections, ['Fiction'])
})

test('a removal on the tablet removes the book on the PC and from Dropbox', async () => {
  const tb = tab.byTitle('Beta, revised')
  const file = pc.byTitle('Beta, revised').path
  tab.remove(tb.id)
  await tab.sync(); await pc.sync()
  assert.equal(pc.byTitle('Beta, revised'), undefined)
  assert.ok(!fs.existsSync(file), 'stored copy deleted')
  assert.ok(!fs.existsSync(path.join(TMP, 'dropbox', 'v1', 'books', sha('beta book contents, longer') + '.epub')))
  // the open book waits until it's closed
  const pa = pc.byTitle('Alpha')
  pc.open = pa.id
  tab.remove(tab.byTitle('Alpha').id)
  await tab.sync(); await pc.sync()
  assert.ok(pc.byTitle('Alpha'), 'kept while open')
  pc.open = null
  await pc.sync()
  assert.equal(pc.byTitle('Alpha'), undefined)
})

test('adding the same book again brings it back everywhere', async () => {
  tick()
  pc.addBook('Alpha.epub', 'alpha book contents')
  await pc.sync(); await tab.sync()
  assert.ok(tab.byTitle('Alpha'), 're-added on the tablet')
})

test('many removals at once wait for the user', async () => {
  for (let i = 0; i < 7; i++) pc.addBook(`Book ${i}.epub`, `contents ${i}`)
  await pc.sync(); await tab.sync()
  assert.ok(tab.byTitle('Book 6'))
  for (let i = 0; i < 7; i++) pc.remove(pc.byTitle(`Book ${i}`).id)
  await pc.sync()
  tab.events.length = 0
  await tab.sync()
  assert.ok(tab.byTitle('Book 0'), 'not removed yet')
  const ask = tab.events.find(e => e.type === 'confirm-removal')
  assert.equal(ask?.books.length, 7)
  assert.deepEqual(ask.devices, ['PC'])
  await tab.engine.answerRemoval(false) // keep them: they come back on the PC
  await pc.sync()
  assert.ok(pc.byTitle('Book 3'), 'kept books came back on the PC')
  for (let i = 0; i < 7; i++) pc.remove(pc.byTitle(`Book ${i}`).id)
  await pc.sync(); await tab.sync()
  await tab.engine.answerRemoval(true)
  assert.equal(tab.byTitle('Book 0'), undefined)
})

test('a removal question is asked once; a repeated or late answer changes nothing', async () => {
  for (let i = 0; i < 6; i++) pc.addBook(`Gone ${i}.epub`, `gone ${i}`)
  await pc.sync(); await tab.sync()
  for (let i = 0; i < 6; i++) pc.remove(pc.byTitle(`Gone ${i}`).id)
  await pc.sync()
  tab.events.length = 0
  await tab.sync()
  await tab.sync() // still unanswered (on desktop the dialog holds the window meanwhile)
  const asks = tab.events.filter(e => e.type === 'confirm-removal')
  assert.equal(asks.length, 1, 'asked once')
  assert.equal(tab.engine.status().waiting, 6)
  assert.deepEqual(tab.engine.status().removalQuestion?.books, asks[0].books, 'the question can be asked again from the status')
  // the same answer twice at once (the question shown twice): removed once, and sync goes on
  await Promise.all([tab.engine.answerRemoval(true, asks[0].id), tab.engine.answerRemoval(true, asks[0].id)])
  await tab.sync()
  assert.equal(tab.byTitle('Gone 0'), undefined)
  assert.equal(tab.events.find(e => e.type === 'library' && e.removed)?.removed, 6)
  assert.equal(tab.engine.status().waiting, 0)
  assert.equal(tab.engine.status().removalQuestion, null)

  // a question replaced by a newer one (one more book removed meanwhile): its answer changes nothing
  for (let i = 0; i < 7; i++) pc.addBook(`Next ${i}.epub`, `next ${i}`)
  await pc.sync(); await tab.sync()
  for (let i = 0; i < 6; i++) pc.remove(pc.byTitle(`Next ${i}`).id)
  await pc.sync()
  tab.events.length = 0
  await tab.sync()
  const first = tab.events.find(e => e.type === 'confirm-removal')
  pc.remove(pc.byTitle('Next 6').id)
  await pc.sync(); await tab.sync()
  const second = tab.events.filter(e => e.type === 'confirm-removal').at(-1)
  assert.notEqual(second.id, first.id)
  assert.equal(second.books.length, 7)
  await tab.engine.answerRemoval(false, first.id)
  await tab.engine.answerRemoval(true, first.id)
  assert.ok(tab.byTitle('Next 0'), 'answers to the older question change nothing')
  await tab.engine.answerRemoval(true, second.id)
  assert.equal(tab.byTitle('Next 6'), undefined)
  await tab.sync()

  // books added back before the answer: the question goes away, and a late OK removes nothing
  for (let i = 0; i < 6; i++) pc.addBook(`Back ${i}.epub`, `back ${i}`)
  await pc.sync(); await tab.sync()
  for (let i = 0; i < 6; i++) pc.remove(pc.byTitle(`Back ${i}`).id)
  await pc.sync()
  tab.events.length = 0
  await tab.sync()
  const stale = tab.events.find(e => e.type === 'confirm-removal')
  assert.equal(stale?.books.length, 6)
  tick()
  for (let i = 0; i < 6; i++) pc.addBook(`Back ${i}.epub`, `back ${i}`)
  await pc.sync(); await tab.sync()
  assert.equal(tab.engine.status().removalQuestion, null, 'nothing to ask about any more')
  await tab.engine.answerRemoval(true, stale.id)
  await tab.sync()
  assert.ok(tab.byTitle('Back 0'), 'a late answer removes nothing')
})

test('an open removal question holds its books until it’s answered, also while a sync runs', async () => {
  for (let i = 0; i < 30; i++) pc.addBook(`Shelf ${i}.epub`, `shelf ${i}`)
  await pc.sync(); await tab.sync()
  // one of six comes back before the answer: the other five (too few to ask about on their own)
  // still wait for it
  for (let i = 0; i < 6; i++) pc.remove(pc.byTitle(`Shelf ${i}`).id)
  await pc.sync()
  tab.events.length = 0
  await tab.sync()
  const q = tab.events.find(e => e.type === 'confirm-removal')
  assert.equal(q?.books.length, 6)
  tick()
  pc.addBook('Shelf 0.epub', 'shelf 0')
  await pc.sync(); await tab.sync()
  assert.ok(tab.byTitle('Shelf 1'), 'not removed before the answer')
  assert.equal(tab.engine.status().removalQuestion?.id, q.id, 'the same question still open')
  await tab.engine.answerRemoval(false, q.id)
  await tab.sync(); await pc.sync()
  assert.ok(tab.byTitle('Shelf 1') && pc.byTitle('Shelf 1'), 'kept, on both devices')

  // "keep them" while a sync goes on after its merge: kept, and not asked again
  for (let i = 1; i < 7; i++) pc.remove(pc.byTitle(`Shelf ${i}`).id)
  await pc.sync()
  tab.events.length = 0
  await tab.sync()
  const q2 = tab.events.find(e => e.type === 'confirm-removal')
  assert.equal(q2?.books.length, 6)
  const handle = dropbox.handle
  let release, reached
  const gate = new Promise(r => (release = r)), merged = new Promise(r => (reached = r))
  dropbox.handle = async req => { // the listing of /v1/books comes after the merge and the removals
    if (/list_folder$/.test(req.url) && String(req.body).includes('/v1/books')) { dropbox.handle = handle; reached(); await gate }
    return handle(req)
  }
  tick()
  const running = tab.engine.now()
  await merged
  const answer = tab.engine.answerRemoval(false, q2.id)
  release()
  await answer; await running
  assert.deepEqual(tab.events.filter(e => e.type === 'confirm-removal').map(e => e.id), [q2.id], 'asked once')
  assert.equal(tab.engine.status().removalQuestion, null)
  await pc.sync()
  assert.ok(tab.byTitle('Shelf 6') && pc.byTitle('Shelf 6'), 'kept, on both devices')
})

test('a tablet joining with its own library: the PC wins shared books, its own books are added', async () => {
  const phone = device('Phone', { primary: false, dropbox })
  const p = phone.addBook('Alpha.epub', 'alpha book contents') // the same book, read elsewhere before sync
  phone.upsert(p.id, { cfi: 'epubcfi(/6/90!)', fraction: 0.9, lastOpened: tick() })
  phone.addBook('Gamma.epub', 'gamma only on the phone')
  const pcAlpha = pc.byTitle('Alpha')
  pc.read(pcAlpha.id, 0.4)
  await pc.sync()
  await phone.connect()
  assert.equal(phone.byTitle('Alpha').fraction, 0.4, 'PC position wins on joining')
  await pc.sync()
  assert.ok(pc.byTitle('Gamma'), 'phone-only book added to the PC')
  assert.equal(pc.byTitle('Alpha').fraction, 0.4)
})

test('a device joining further on in a book it read more recently keeps its page; the PC follows', async () => {
  const pcBeta = pc.addBook('Epsilon.epub', 'epsilon book contents')
  pc.read(pcBeta.id, 0.2)
  await pc.sync()
  const reader = device('Reader', { primary: false, dropbox })
  const r = reader.addBook('Epsilon.epub', 'epsilon book contents') // read here, after the PC, before connecting
  reader.upsert(r.id, { cfi: 'epubcfi(/6/70!)', fraction: 0.7, lastOpened: tick() })
  await reader.connect()
  assert.equal(reader.byTitle('Epsilon').fraction, 0.7, 'its own further page stays')
  await pc.sync()
  assert.equal(pc.byTitle('Epsilon').fraction, 0.7, 'the PC moves to it')
  // after that the PC's own later move wins, even going back
  pc.read(pcBeta.id, 0.1)
  await pc.sync(); await reader.sync()
  assert.equal(reader.byTitle('Epsilon').fraction, 0.1)
  assert.equal(pc.byTitle('Epsilon').fraction, 0.1)
})

test('stats are never counted twice; goals follow', async () => {
  const day = '2026-12-02'
  tab.stats.days[day] = { ms: 300000, pages: 5 }
  pc.stats.days[day] = { ms: 120000, pages: 2 }
  for (let i = 0; i < 3; i++) { await tab.sync(); await pc.sync() }
  const total = totalStats(pc.stats, pc.state.others, new Map())
  assert.equal(total.days[day].ms, 420000)
  assert.equal(total.days[day].pages, 7)
  pc.setGoals({ dailyMinutes: 30, yearBooks: 12 })
  await pc.sync(); await tab.sync()
  assert.deepEqual(tab.goals, { dailyMinutes: 30, yearBooks: 12 })
})

test('a custom cover travels; turning it off goes back to the book’s own', async () => {
  const pa = pc.byTitle('Alpha')
  fs.writeFileSync(path.join(pc.dir, 'covers', pa.id + '.jpg'), 'JPEGDATA')
  tick(); pc.upsert(pa.id, { customCover: true, cover: `app://reader/__covers/${pa.id}.jpg?v=${clock}` })
  await pc.sync(); await tab.sync()
  const ta = tab.byTitle('Alpha')
  assert.equal(ta.customCover, true)
  assert.equal(fs.readFileSync(path.join(tab.dir, 'covers', ta.id + '.jpg'), 'utf8'), 'JPEGDATA')
  tick(); pc.upsert(pa.id, { customCover: false })
  await pc.sync(); await tab.sync()
  assert.equal(tab.byTitle('Alpha').customCover, false)
})

test('a custom cover chosen before sync was set up travels; a missing one is tried again', async () => {
  const dbx2 = fakeDropbox(path.join(TMP, 'dropbox-covers'))
  const laptop = device('Laptop2', { primary: true, dropbox: dbx2 })
  const b = laptop.addBook('Gamma.epub', 'gamma contents')
  fs.writeFileSync(path.join(laptop.dir, 'covers', b.id + '.jpg'), 'OLDJPEG')
  b.customCover = true // chosen before sync existed: no record of its own
  b.cover = `app://reader/__covers/${b.id}.jpg`
  delete b.sync.cover
  await laptop.connect()
  const phone = device('Phone2', { primary: false, dropbox: dbx2 })
  await phone.connect()
  const g = phone.byTitle('Gamma')
  assert.equal(g.customCover, true, 'the cover arrived')
  assert.equal(fs.readFileSync(path.join(phone.dir, 'covers', g.id + '.jpg'), 'utf8'), 'OLDJPEG')
  // a cover file missing from Dropbox: no cover yet, and tried again on the next sync
  const h = laptop.addBook('Delta2.epub', 'delta2 contents')
  await laptop.sync()
  await phone.sync()
  fs.writeFileSync(path.join(laptop.dir, 'covers', h.id + '.jpg'), 'NEWJPEG')
  tick(); laptop.upsert(h.id, { customCover: true, cover: 'x' })
  await laptop.sync()
  const dir = path.join(TMP, 'dropbox-covers', 'v1', 'covers')
  const coverFile = fs.readdirSync(dir).find(f => f.startsWith(laptop.byTitle('Delta2').hash))
  fs.renameSync(path.join(dir, coverFile), path.join(TMP, 'hidden-cover'))
  await phone.sync()
  assert.notEqual(phone.byTitle('Delta2').customCover, true)
  fs.renameSync(path.join(TMP, 'hidden-cover'), path.join(dir, coverFile))
  await phone.sync()
  assert.equal(phone.byTitle('Delta2').customCover, true, 'tried again')
  // a device that kept the record of a cover it never got (an older version) gets it too
  const d2 = phone.byTitle('Delta2')
  d2.customCover = false
  await phone.sync()
  assert.equal(phone.byTitle('Delta2').customCover, true, 'repaired')
  assert.equal(fs.readFileSync(path.join(phone.dir, 'covers', phone.byTitle('Delta2').id + '.jpg'), 'utf8'), 'NEWJPEG')
})

test('large books go up in pieces', async () => {
  const big = crypto.randomBytes(8 * 1024 * 1024 + 12345)
  const p = path.join(pc.dir, 'books', 'Big.pdf')
  fs.writeFileSync(p, big)
  pc.upsert('b1b1b1b1b1b1b1b1', { path: p, title: 'Big', format: 'PDF' })
  await pc.sync(); await tab.sync()
  assert.ok(tab.byTitle('Big'))
  assert.equal(sha(fs.readFileSync(tab.byTitle('Big').path)), sha(big))
})

test('an unchanged library sends nothing; a revoked token asks to reconnect', async () => {
  await pc.sync()
  const before = dropbox.stats.uploads
  await pc.sync()
  assert.equal(dropbox.stats.uploads, before, 'nothing uploaded')
  pc.refresh = 'revoked'
  pc.engine.client.forget()
  tick(); await pc.engine.now()
  assert.equal(pc.engine.status().errorKind, 'auth')
  assert.equal(pc.state.connected, false)
})

test('a damaged book file in Dropbox is not added', async () => {
  pc.refresh = 'fake-refresh'; pc.state.connected = true // connected again after the last test
  pc.addBook('Delta.epub', 'delta contents')
  await pc.sync()
  fs.writeFileSync(path.join(TMP, 'dropbox', 'v1', 'books', sha('delta contents') + '.epub'), 'tampered')
  const other = device('Laptop', { primary: false, dropbox })
  await other.connect()
  assert.equal(other.byTitle('Delta'), undefined)
  assert.ok(other.byTitle('Alpha'), 'the others arrived')
  assert.equal(other.engine.status().error, null)
})

test('a book that couldn’t be sent doesn’t hold back positions; it goes at the next sync', async () => {
  await tab.sync(); await pc.sync()
  // a slow connection: every book upload times out, everything else goes through
  const handle = dropbox.handle
  dropbox.handle = req => /files\/upload/.test(req.url) && (req.headers['Dropbox-API-Arg'] ?? '').includes('/v1/books/')
    ? Promise.reject(new Error('Dropbox took too long to answer')) : handle(req)
  try {
    tab.addBook('Lambda.epub', 'lambda contents')
    tab.read(tab.byTitle('Alpha').id, 0.66)
    tick(); await tab.engine.now()
    assert.match(tab.engine.status().error ?? '', /too long/, 'the failure is still reported')
  } finally { dropbox.handle = handle }
  await pc.sync()
  assert.equal(pc.byTitle('Alpha').fraction, 0.66, 'the position arrived anyway')
  assert.equal(pc.byTitle('Lambda'), undefined, 'the book waits until it’s in the folder')
  tick(RETRY); await tab.sync(); await pc.sync()
  assert.equal(fs.readFileSync(pc.byTitle('Lambda').path, 'utf8'), 'lambda contents', 'sent a few minutes later')
})

test('one book that always fails doesn’t stop the books after it', async () => {
  await tab.sync(); await pc.sync()
  const handle = dropbox.handle
  tab.addBook('Nu.epub', 'nu contents')
  tab.addBook('Xi.epub', 'xi contents')
  // the file can't be read (hosts mark that error local): only that book waits
  let tries = 0
  dropbox.handle = req => /files\/upload/.test(req.url) && String(req.body ?? '').includes('nu contents') && ++tries
    ? Promise.reject(Object.assign(new Error('EBUSY: resource busy or locked, open C:\\x\\Nu.epub'), { local: true })) : handle(req)
  try {
    tick(); await tab.engine.now()
    const st = tab.engine.status()
    assert.equal(st.errorKind, 'file', 'not a failed sync: the rest went')
    assert.match(st.error ?? '', /^“Nu” wasn’t sent\. Its file couldn’t be read\. It’s tried again/, 'named, without the raw path')
    await pc.sync()
    assert.equal(fs.readFileSync(pc.byTitle('Xi').path, 'utf8'), 'xi contents', 'the next book went anyway')
    assert.equal(pc.byTitle('Nu'), undefined, 'the failing one waits')
    tick(); await tab.engine.now()
    assert.equal(tries, 1, 'not sent again at once')
    assert.equal(tab.engine.status().errorKind, 'file', 'still reported meanwhile')
  } finally { dropbox.handle = handle }
  tick(RETRY); await tab.sync(); await pc.sync()
  assert.equal(fs.readFileSync(pc.byTitle('Nu').path, 'utf8'), 'nu contents', 'sent once it can be')
})

test('a connection failure stops the uploads at the first book; a change meanwhile goes without sending it again', async () => {
  await tab.sync(); await pc.sync()
  const handle = dropbox.handle
  let tries = 0, runs = 0
  dropbox.handle = async req => {
    if (/list_folder$/.test(req.url) && String(req.body).includes('/v1/books')) runs++ // once per run
    if (/files\/upload/.test(req.url) && (req.headers['Dropbox-API-Arg'] ?? '').includes('/v1/books/')) {
      if (!tries++) {
        // during the sync another run is asked for (a change, an answered removal question;
        // on desktop this device's own file write wakes the long-poll)
        tab.read(tab.byTitle('Alpha').id, 0.81)
        tab.engine.now()
      }
      throw new Error('net::ERR_INTERNET_DISCONNECTED')
    }
    return handle(req)
  }
  try {
    tab.addBook('Omicron.epub', 'omicron contents')
    tab.addBook('Pi.epub', 'pi contents')
    tick(); await tab.engine.now()
    assert.equal(tries, 1, 'one try, not one per book or per run')
    assert.equal(runs, 2, 'the run asked for meanwhile ran at once')
    assert.match(tab.engine.status().error ?? '', /^“Pi” wasn’t sent\. net::ERR_INTERNET_DISCONNECTED\. It’s tried again/)
    assert.equal(tab.engine.status().errorKind, 'file', 'the device file went: not a failed sync')
  } finally { dropbox.handle = handle }
  await pc.sync()
  assert.equal(pc.byTitle('Alpha').fraction, 0.81, 'the run asked for meanwhile went')
  tick(RETRY); await tab.sync(); await pc.sync()
  assert.ok(pc.byTitle('Omicron') && pc.byTitle('Pi'), 'both go once it’s back')
})

test('the device file is written again once a new book is in the folder', async () => {
  await tab.sync(); await pc.sync()
  const handle = dropbox.handle, order = []
  dropbox.handle = req => {
    const arg = req.headers['Dropbox-API-Arg'] ?? ''
    if (/files\/upload/.test(req.url)) order.push(arg.includes('/v1/books/') ? 'book' : arg.includes('/v1/devices/') ? 'device' : 'other')
    return handle(req)
  }
  try {
    tab.addBook('Rho.epub', 'rho contents')
    tick(); await tab.engine.now()
  } finally { dropbox.handle = handle }
  assert.deepEqual(order, ['device', 'book', 'device'], 'positions first; then a write that wakes the others for the book')
  await pc.sync()
  assert.equal(fs.readFileSync(pc.byTitle('Rho').path, 'utf8'), 'rho contents')
})

test('a book marked finished where it was never opened keeps the place another device has', async () => {
  const pm = pc.addBook('Mu.epub', 'mu contents')
  await pc.sync(); await tab.sync()
  tab.read(tab.byTitle('Mu').id, 0.4) // read on the tablet, not synced yet
  const place = tab.byTitle('Mu').cfi
  tick()
  const at = clock
  pc.upsert(pm.id, { fraction: 1, finishedAt: at, posAt: true }) // Mark as finished on the PC
  await pc.sync(); await tab.sync()
  let tm = tab.byTitle('Mu')
  assert.equal(tm.fraction, 1, 'finished there too')
  assert.equal(tm.finishedAt, at)
  assert.equal(tm.cfi, place, 'the tablet’s place stays')
  tick()
  pc.upsert(pm.id, { cfi: null, fraction: 0, lastOpened: null, chapter: null, finishedAt: null, posAt: true }) // Mark as unread
  await pc.sync(); await tab.sync()
  tm = tab.byTitle('Mu')
  assert.equal(tm.cfi, null, 'a reset still clears it')
  assert.equal(tm.fraction, 0)
  assert.equal(tm.finishedAt, undefined)
})

test('a large book that times out goes after the small ones', async () => {
  await tab.sync(); await pc.sync()
  const handle = dropbox.handle
  tab.addBook('Sigma.epub', 'sigma '.repeat(2000)) // the large one
  tab.addBook('Tau.epub', 'tau contents')
  const sent = []
  dropbox.handle = req => {
    if (!/files\/upload/.test(req.url) || !(req.headers['Dropbox-API-Arg'] ?? '').includes('/v1/books/')) return handle(req)
    const big = String(req.body ?? '').startsWith('sigma')
    sent.push(big ? 'Sigma' : 'Tau')
    return big ? Promise.reject(new Error('The connection to Dropbox timed out')) : handle(req)
  }
  try {
    tick(); await tab.engine.now()
  } finally { dropbox.handle = handle }
  assert.deepEqual(sent, ['Tau', 'Sigma'], 'smallest first')
  await pc.sync()
  assert.ok(pc.byTitle('Tau'), 'the small one arrived')
  tick(RETRY); await tab.sync(); await pc.sync()
  assert.ok(pc.byTitle('Sigma'), 'the large one once the link allows')
})

test('a book that keeps timing out doesn’t keep a larger one from going', async () => {
  await tab.sync(); await pc.sync()
  const handle = dropbox.handle
  tab.addBook('Phi.epub', 'phi contents') // small, but always times out
  tab.addBook('Chi.epub', 'chi '.repeat(500))
  const sent = []
  dropbox.handle = req => {
    if (!/files\/upload/.test(req.url) || !(req.headers['Dropbox-API-Arg'] ?? '').includes('/v1/books/')) return handle(req)
    const phi = String(req.body ?? '').startsWith('phi')
    sent.push(phi ? 'Phi' : 'Chi')
    return phi ? Promise.reject(new Error('The connection to Dropbox timed out')) : handle(req)
  }
  try {
    tick(); await tab.engine.now()
    assert.deepEqual(sent, ['Phi'], 'stopped at the timeout')
    tick(RETRY); await tab.engine.now()
    assert.deepEqual(sent, ['Phi', 'Chi', 'Phi'], 'then the one that hadn’t failed goes first')
  } finally { dropbox.handle = handle }
  await pc.sync()
  assert.ok(pc.byTitle('Chi'), 'the larger one arrived')
  tick(RETRY); await tab.sync(); await pc.sync()
  assert.ok(pc.byTitle('Phi'))
})

test('a removal that fails says so', async () => {
  const b = tab.addBook('Psi.epub', 'psi contents')
  await tab.sync(); await pc.sync()
  const handle = dropbox.handle
  dropbox.handle = req => /delete_v2/.test(req.url) && String(req.body).includes('/v1/books/')
    ? Promise.resolve({ status: 409, headers: {}, body: Buffer.from(JSON.stringify({ error_summary: 'path_lookup/malformed_path/' })) }) : handle(req)
  try {
    tab.remove(b.id)
    tick(); await tab.engine.now()
    assert.equal(tab.engine.status().errorKind, 'file')
    assert.match(tab.engine.status().error ?? '', /^“Psi\.epub” wasn’t removed from Dropbox\. Dropbox refused it\./)
  } finally { dropbox.handle = handle }
  tick(RETRY); await tab.sync()
})

test('a page read while a book uploads goes before the upload ends', async () => {
  await tab.sync(); await pc.sync()
  const handle = dropbox.handle
  let release, started
  const hold = new Promise(r => { release = r }), uploading = new Promise(r => { started = r })
  dropbox.handle = async req => {
    if (/files\/upload/.test(req.url) && String(req.body ?? '').includes('theta contents')) { started(); await hold }
    return handle(req)
  }
  let run
  try {
    tab.addBook('Theta.epub', 'theta contents')
    tick(); run = tab.engine.now()
    await uploading
    tab.read(tab.byTitle('Alpha').id, 0.47)
    tab.engine.now() // the window hidden, or the app closing
    await until(() => fs.readFileSync(deviceFile(tab), 'utf8').includes('"fraction":0.47'))
    await pc.sync()
    assert.equal(pc.byTitle('Alpha').fraction, 0.47, 'the page went while the book was still uploading')
    assert.equal(pc.byTitle('Theta'), undefined, 'the book hadn’t gone yet')
  } finally { release(); dropbox.handle = handle }
  await run
  await pc.sync()
  assert.ok(pc.byTitle('Theta'), 'then the book')
})

test('a book that failed goes again as soon as its wait ends, not at the poll after', async () => {
  await tab.sync(); await pc.sync()
  const handle = dropbox.handle
  let tries = 0
  dropbox.handle = req => /files\/upload/.test(req.url) && String(req.body ?? '').includes('iota contents') && !tries++
    ? Promise.reject(new Error('The connection to Dropbox timed out')) : handle(req)
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    tab.addBook('Iota.epub', 'iota contents')
    tick(); await tab.engine.now()
    assert.equal(tries, 1)
    tick(RETRY); mock.timers.tick(RETRY + 1000) // five minutes later, nothing else happened
    await until(() => tries === 2 && !tab.engine.status().syncing)
  } finally { mock.timers.reset(); dropbox.handle = handle }
  assert.equal(tab.engine.status().error, null, 'sent')
  await pc.sync()
  assert.ok(pc.byTitle('Iota'))
})

test('a cover whose download failed comes when its wait ends, also over a cover the book had', async () => {
  await tab.sync(); await pc.sync()
  const pb = pc.addBook('Hazel.epub', 'hazel contents')
  const choose = text => {
    fs.writeFileSync(path.join(pc.dir, 'covers', pb.id + '.jpg'), text)
    tick(); pc.upsert(pb.id, { customCover: true, cover: `app://reader/__covers/${pb.id}.jpg?v=${clock}` })
  }
  choose('FIRSTJPEG')
  await pc.sync(); await tab.sync()
  const shown = () => fs.readFileSync(path.join(tab.dir, 'covers', tab.byTitle('Hazel').id + '.jpg'), 'utf8')
  assert.equal(shown(), 'FIRSTJPEG')
  choose('SECONDJPEG')
  await pc.sync()
  const handle = dropbox.handle
  dropbox.handle = req => /files\/download/.test(req.url) && (req.headers['Dropbox-API-Arg'] ?? '').includes('/v1/covers/')
    ? Promise.reject(new Error('net::ERR_CONNECTION_RESET')) : handle(req)
  try { tick(); await tab.engine.now() } finally { dropbox.handle = handle }
  assert.match(tab.engine.status().error ?? '', /ERR_CONNECTION_RESET/)
  assert.equal(shown(), 'FIRSTJPEG')
  tick(RETRY); await tab.sync()
  assert.equal(shown(), 'SECONDJPEG')
})

test('the window is told what a sync brought also when a download after it fails', async () => {
  await tab.sync(); await pc.sync()
  const pi = pc.addBook('Ivy.epub', 'ivy contents')
  await pc.sync(); await tab.sync()
  tick(); pc.upsert(pi.id, { annotations: [{ value: 'epubcfi(/6/2!/4/2,/1:0,/1:3)', color: 'yellow', text: 'ivy note', created: clock, fraction: 0.1 }] })
  pc.addBook('Juniper.epub', 'juniper contents')
  await pc.sync()
  const handle = dropbox.handle
  dropbox.handle = req => /files\/download/.test(req.url) && (req.headers['Dropbox-API-Arg'] ?? '').includes('/v1/books/')
    ? Promise.reject(new Error('net::ERR_CONNECTION_RESET')) : handle(req)
  tab.events.length = 0
  try { tick(); await tab.engine.now() } finally { dropbox.handle = handle }
  assert.match(tab.engine.status().error ?? '', /ERR_CONNECTION_RESET/)
  const ti = tab.byTitle('Ivy')
  assert.deepEqual(ti.annotations.map(a => a.text), ['ivy note'])
  // told, the window takes the open book's notes again, so its next save of them keeps this one
  assert.ok(tab.events.some(e => e.type === 'library' && e.changed.includes(ti.id)), 'the window is told')
  tick(RETRY); await tab.sync()
  assert.ok(tab.byTitle('Juniper'))
})

test('a cover that went up stays noted when the device file can’t be written after it', async () => {
  await tab.sync(); await pc.sync()
  const tl = tab.addBook('Laurel.epub', 'laurel contents')
  await tab.sync()
  fs.writeFileSync(path.join(tab.dir, 'covers', tl.id + '.jpg'), 'LAURELJPEG')
  tick(); tab.upsert(tl.id, { customCover: true, cover: `app://reader/__covers/${tl.id}.jpg?v=${clock}` })
  const handle = dropbox.handle, { saveState } = tab.host
  let writes = 0, saved = null
  dropbox.handle = req => /files\/upload/.test(req.url) && (req.headers['Dropbox-API-Arg'] ?? '').includes('/v1/devices/') && ++writes === 2
    ? Promise.reject(new Error('net::ERR_INTERNET_DISCONNECTED')) : handle(req)
  tab.host.saveState = async () => { saved = structuredClone(tab.state) }
  try { tick(); await tab.engine.now() } finally { Object.assign(tab.host, { saveState }); dropbox.handle = handle }
  assert.equal(writes, 2, 'the device file went before the cover; writing it again after failed')
  assert.match(tab.engine.status().error ?? '', /ERR_INTERNET_DISCONNECTED/)
  assert.ok(saved?.covers?.[tl.hash], 'what went up is saved: not sent again after a restart')
  await tab.sync()
})

test('a book that couldn’t be sent and was then removed starts no sync of its own', async () => {
  await tab.sync()
  const { bookRef, library } = tab.host
  tab.host.bookRef = async e => { if (e.title === 'Maple') throw new Error('EBUSY: resource busy or locked'); return bookRef(e) }
  let syncs = 0
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const b = tab.addBook('Maple.epub', 'maple contents')
    tick(); await tab.engine.now()
    assert.equal(tab.engine.status().errorKind, 'file')
    tab.remove(b.id)
    tick(); await tab.engine.now()
    assert.equal(tab.engine.status().error, null)
    tab.host.library = async () => { syncs++; return library() }
    tick(RETRY); mock.timers.tick(RETRY + 1000) // five minutes later
    await until(() => !tab.engine.status().syncing)
  } finally { mock.timers.reset(); Object.assign(tab.host, { bookRef, library }) }
  assert.equal(syncs, 0, 'its failure was forgotten with it')
})

// last: they disconnect the tablet
test('disconnecting while a book uploads: the removed device file stays removed', async () => {
  await tab.sync(); await pc.sync()
  const handle = dropbox.handle
  const devFile = path.join(TMP, 'dropbox', 'v1', 'devices', `${tab.state.deviceId}.json`)
  assert.ok(fs.existsSync(devFile))
  let off
  dropbox.handle = async req => {
    if (/files\/upload/.test(req.url) && (req.headers['Dropbox-API-Arg'] ?? '').includes('/v1/books/') && !off) {
      off = tab.engine.disconnect({ removeDeviceFile: true }) // the user clicks Disconnect meanwhile
      await new Promise(r => setTimeout(r, 50))
    }
    return handle(req)
  }
  try {
    tab.addBook('Upsilon.epub', 'upsilon contents')
    tick(); await tab.engine.now(); await off
  } finally { dropbox.handle = handle }
  assert.ok(off, 'the upload ran')
  assert.equal(fs.existsSync(devFile), false, 'not written again after it was removed')
  assert.equal(tab.engine.status().connected, false)
  assert.equal(tab.engine.status().error, null, 'a sync stopped by disconnecting isn’t an error')
})

test('disconnecting during a long upload doesn’t end in “sign in again”', async () => {
  await tab.connect()
  await tab.sync(); await pc.sync()
  const handle = dropbox.handle
  let off
  dropbox.handle = async req => {
    if (/files\/upload/.test(req.url) && (req.headers['Dropbox-API-Arg'] ?? '').includes('/v1/books/')) {
      off ??= tab.engine.disconnect() // after its wait, disconnect signs out: the upload is refused
      return { status: 401, headers: {}, body: Buffer.from('{}') }
    }
    return handle(req)
  }
  try {
    tab.addBook('Omega.epub', 'omega contents')
    tick(); await tab.engine.now(); await off
  } finally { dropbox.handle = handle }
  const st = tab.engine.status()
  assert.equal(st.connected, false)
  assert.equal(st.errorKind, null, 'turned off, not signed out')
  assert.equal(st.error, null)
})

test('a book that finishes downloading as sync is turned off isn’t added; its temp file goes', async () => {
  await tab.connect()
  await pc.sync()
  pc.addBook('Kappa.epub', 'kappa contents')
  await pc.sync()
  const tmpDir = path.join(tab.dir, 'tmp'), was = fs.readdirSync(tmpDir)
  const handle = dropbox.handle
  let off
  dropbox.handle = async req => {
    if (/files\/download/.test(req.url) && (req.headers['Dropbox-API-Arg'] ?? '').includes('/v1/books/') && !off) {
      off = tab.engine.disconnect() // the user clicks Disconnect meanwhile
      await new Promise(r => setTimeout(r, 50))
    }
    return handle(req)
  }
  try { tick(); await tab.engine.now(); await off } finally { dropbox.handle = handle }
  assert.ok(off, 'the download ran')
  assert.equal(tab.byTitle('Kappa'), undefined, 'not added')
  assert.deepEqual(fs.readdirSync(tmpDir), was, 'its temp file is gone')
  assert.equal(tab.engine.status().error, null)
})

test('connecting again while a sync from before still waits on Dropbox: it starts over on the new connection', async () => {
  await tab.connect()
  await tab.sync(); await pc.sync()
  const handle = dropbox.handle
  let release, started, held = 0
  const hold = new Promise(r => { release = r }), uploading = new Promise(r => { started = r })
  dropbox.handle = async req => {
    if (/files\/upload/.test(req.url) && String(req.body ?? '').includes('zeta contents') && !held++) {
      started(); await hold
      throw new Error('net::ERR_CONNECTION_RESET')
    }
    return handle(req)
  }
  let run
  try {
    tab.addBook('Zeta.epub', 'zeta contents')
    tick(); run = tab.engine.now()
    await uploading
    // Disconnect stops waiting for that sync after 10 s, and the user connects again at once
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      let done = false
      const off = tab.engine.disconnect({ removeDeviceFile: true }).then(() => { done = true })
      for (let i = 0; i < 50 && !done; i++) { await new Promise(r => setImmediate(r)); mock.timers.tick(10e3) }
      await off
    } finally { mock.timers.reset() }
    assert.equal(fs.existsSync(deviceFile(tab)), false)
    await tab.engine.connect({ code: 'x', verifier: 'v' })
  } finally { release(); dropbox.handle = handle }
  await run // its request fails now, under the new connection
  const st = tab.engine.status()
  assert.equal(st.connected, true)
  assert.equal(st.error, null, 'the old sync’s failure isn’t held against the new connection')
  assert.ok(fs.existsSync(deviceFile(tab)), 'it started over: its device file is back')
  await pc.sync()
  assert.equal(fs.readFileSync(pc.byTitle('Zeta').path, 'utf8'), 'zeta contents', 'and the book went at once')
})

test('a disconnect that can’t be saved keeps sync on; one that fails after that is still saved as off', async () => {
  await tab.sync()
  const { saveState, setRefresh } = tab.host
  tab.host.saveState = async () => { throw new Error('ENOSPC: no space left on device') }
  try { await assert.rejects(tab.engine.disconnect(), /ENOSPC/) } finally { tab.host.saveState = saveState }
  assert.equal(tab.engine.status().connected, true, 'nothing changed: still on, as saved')
  await tab.sync()
  let saved = null
  tab.host.saveState = async () => { saved = structuredClone(tab.state) }
  tab.host.setRefresh = async () => { throw new Error('The key store is locked') }
  tab.events.length = 0
  try { await assert.rejects(tab.engine.disconnect(), /key store/) } finally { Object.assign(tab.host, { saveState, setRefresh }) }
  assert.equal(saved?.connected, false, 'off was saved first: still off at the next start')
  assert.equal(tab.engine.status().connected, false)
  assert.equal(tab.events.filter(e => e.type === 'status').pop()?.status.connected, false, 'the window is told')
})

test('disconnecting while the device file is written beside an upload: it stays removed', async () => {
  await tab.connect()
  await tab.sync(); await pc.sync()
  const handle = dropbox.handle
  let releaseBook, releaseWrite, bookStarted, writeStarted, inUpload = false
  const bookHold = new Promise(r => { releaseBook = r }), writeHold = new Promise(r => { releaseWrite = r })
  const uploading = new Promise(r => { bookStarted = r }), writing = new Promise(r => { writeStarted = r })
  dropbox.handle = async req => {
    if (/files\/upload/.test(req.url) && String(req.body ?? '').includes('olive contents')) {
      inUpload = true; bookStarted(); await bookHold
      throw new Error('net::ERR_CONNECTION_RESET') // the sync ends with it, before the page's write
    }
    if (/files\/upload/.test(req.url) && (req.headers['Dropbox-API-Arg'] ?? '').includes('/v1/devices/') && inUpload) { writeStarted(); await writeHold }
    return handle(req)
  }
  let run, off
  try {
    tab.addBook('Olive.epub', 'olive contents')
    tick(); run = tab.engine.now()
    await uploading
    tab.read(tab.byTitle('Olive').id, 0.3)
    tab.engine.now() // the window hidden: the page goes at once, beside the upload
    await writing
    off = tab.engine.disconnect({ removeDeviceFile: true })
    releaseBook()
    await Promise.race([off, new Promise(r => setTimeout(r, 300))]) // the sync has stopped by now
    releaseWrite()
    await off
  } finally { releaseBook(); releaseWrite(); dropbox.handle = handle }
  await run
  assert.equal(fs.existsSync(deviceFile(tab)), false, 'not written again after it was removed')
  assert.equal(tab.state.lastPushed, undefined)
  assert.equal(tab.state.lastSync, undefined)
  assert.equal(tab.engine.status().error, null)
})

test('covers a disconnect kept from being fetched come after connecting again', async () => {
  await tab.connect()
  await tab.sync(); await pc.sync()
  const books = [pc.addBook('Rowan.epub', 'rowan contents'), pc.addBook('Willow.epub', 'willow contents')]
  const choose = text => {
    tick()
    for (const b of books) {
      fs.writeFileSync(path.join(pc.dir, 'covers', b.id + '.jpg'), text)
      pc.upsert(b.id, { customCover: true, cover: `app://reader/__covers/${b.id}.jpg?v=${clock}` })
    }
  }
  choose('OLDJPEG')
  await pc.sync(); await tab.sync()
  choose('NEWJPEG')
  await pc.sync()
  const handle = dropbox.handle
  let off
  dropbox.handle = async req => {
    if (/files\/download/.test(req.url) && (req.headers['Dropbox-API-Arg'] ?? '').includes('/v1/covers/') && !off) {
      off = tab.engine.disconnect() // the user clicks Disconnect meanwhile
      await new Promise(r => setTimeout(r, 50))
    }
    return handle(req)
  }
  try { tick(); await tab.engine.now(); await off } finally { dropbox.handle = handle }
  assert.ok(off, 'a cover was downloading')
  await tab.connect()
  const shown = t => fs.readFileSync(path.join(tab.dir, 'covers', tab.byTitle(t).id + '.jpg'), 'utf8')
  assert.deepEqual([shown('Rowan'), shown('Willow')], ['NEWJPEG', 'NEWJPEG'])
})

test('a device file written while a cover downloads doesn’t take the cover off elsewhere', async () => {
  await tab.sync(); await pc.sync()
  const pb = pc.addBook('Yew.epub', 'yew contents')
  await pc.sync(); await tab.sync()
  fs.writeFileSync(path.join(pc.dir, 'covers', pb.id + '.jpg'), 'YEWJPEG')
  tick(); pc.upsert(pb.id, { customCover: true, cover: `app://reader/__covers/${pb.id}.jpg?v=${clock}` })
  await pc.sync()
  const handle = dropbox.handle
  let release, held = false
  dropbox.handle = async req => {
    if (/files\/download/.test(req.url) && (req.headers['Dropbox-API-Arg'] ?? '').includes('/v1/covers/') && !held) {
      held = true
      await new Promise(r => { release = r })
    }
    return handle(req)
  }
  try {
    tick()
    const run = tab.engine.now()
    await until(() => held)
    tab.read(tab.byTitle('Yew').id, 0.35)
    tab.engine.now().catch(() => {}) // the window hidden: the page goes beside it (now() returns the run held here)
    await until(() => fs.readFileSync(deviceFile(tab), 'utf8').includes('"fraction":0.35'))
    await pc.sync()
    assert.equal(pc.byTitle('Yew').fraction, 0.35)
    assert.equal(pc.byTitle('Yew').customCover, true, 'the cover the tablet doesn’t have yet isn’t taken off')
    release()
    await run
  } finally { release?.(); dropbox.handle = handle }
  assert.equal(tab.engine.status().error, null)
  assert.equal(fs.readFileSync(path.join(tab.dir, 'covers', tab.byTitle('Yew').id + '.jpg'), 'utf8'), 'YEWJPEG')
})
