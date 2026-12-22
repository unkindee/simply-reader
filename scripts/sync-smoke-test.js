// Desktop sync test: two sandbox libraries (a "PC" and a "tablet", the second one not the main
// device) sharing a fake Dropbox folder (scripts/fake-dropbox.mjs), driven through the real app.
// Run the steps in order, each one a separate start of the app (Git Bash, Windows paths):
//
//   SB=<empty folder>
//   for step in pc tab pc2 tab2 open; do
//     SYNC_STEP=$step SIMPLY_READER_APPDATA="$SB/$step" SIMPLY_READER_SYNC_FAKE="$SB/dropbox" \
//       SIMPLY_READER_TEST_SCRIPT="$PWD/scripts/sync-smoke-test.js" timeout 180 npx electron . 2>&1 | grep '^TEST'
//   done
//
// (pc2, tab2 and open use the pc and tab folders again: SIMPLY_READER_APPDATA must be "$SB/pc" for
// pc, pc2 and open, and "$SB/tab" for tab and tab2.) Every line should be "TEST PASS". Not part of
// the app.
const path = require('path')
const fs = require('fs')
const { execFileSync } = require('child_process')
const { dialog } = require('electron')

const SB = process.env.SIMPLY_READER_APPDATA
const STEP = process.env.SYNC_STEP
const log = (...a) => console.log('TEST', ...a)
const sleep = ms => new Promise(r => setTimeout(r, ms))

module.exports = async win => {
  if (!SB || !process.env.SIMPLY_READER_SYNC_FAKE) throw new Error('Set SIMPLY_READER_APPDATA and SIMPLY_READER_SYNC_FAKE (see the top of this file)')
  const DBX = process.env.SIMPLY_READER_SYNC_FAKE
  const OUT = path.join(path.dirname(DBX), 'screenshots')
  fs.mkdirSync(OUT, { recursive: true })
  const js = code => win.webContents.executeJavaScript(`(async () => { ${code} })()`)
  const until = async (code, ms = 15000) => {
    const t = Date.now()
    while (Date.now() - t < ms) { try { if (await js(code)) return true } catch {} await sleep(150) }
    return false
  }
  const check = (name, ok, extra = '') => log(ok ? 'PASS' : 'FAIL', `[${STEP}]`, name, extra)
  const shot = async name => { try { fs.writeFileSync(path.join(OUT, name + '.png'), (await win.capturePage()).toPNG()) } catch {} }
  const key = keyCode => { for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode }) }
  const errors = []
  win.webContents.on('console-message', e => { if (e.level === 'error' && !/Content Security Policy/.test(e.message)) errors.push(e.message) })
  const books = () => js(`return Object.values((await api.library.get()).books).map(b => ({ title: b.title, fraction: b.fraction ?? 0, id: b.id, path: b.path }))`)
  const bookNamed = async t => (await books()).find(b => b.title === t)
  const syncNow = () => js(`return api.sync.now()`)
  const openAndTurn = async (title, turns) => {
    await js(`[...document.querySelectorAll('#lib-grid .card')].find(c => c.querySelector('.title')?.textContent === ${JSON.stringify(title)}).click()`)
    await until(`return document.body.dataset.view === 'reader' && document.querySelector('#loading').hidden`, 20000)
    await sleep(1500)
    for (let i = 0; i < turns; i++) { key('Right'); await sleep(700) }
    await sleep(1200)
    const f = await js(`return +document.querySelector('#progress').value`)
    await js(`document.querySelector('#btn-library').click()`)
    await until(`return document.body.dataset.view === 'library'`)
    return f
  }
  win.show(); win.moveTop(); win.setAlwaysOnTop(true)
  await until(`return !!document.querySelector('#lib-open')`)
  const stateFile = path.join(SB, 'Simply Reader', 'sync.json')
  const shared = path.join(path.dirname(DBX), 'shared.json') // what one step tells the next
  const remember = o => fs.writeFileSync(shared, JSON.stringify({ ...(fs.existsSync(shared) ? JSON.parse(fs.readFileSync(shared, 'utf8')) : {}), ...o }))
  const recall = () => JSON.parse(fs.readFileSync(shared, 'utf8'))

  if (STEP === 'pc') {
    const BOOKS = path.join(path.dirname(DBX), 'test-books')
    execFileSync(process.execPath, [path.join(__dirname, '..', 'mobile', 'test', 'make-fixtures.mjs'), BOOKS], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'ignore' })
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: ['sample.epub', 'sample.pdf'].map(f => path.join(BOOKS, f)) })
    await js(`document.querySelector('#lib-open').click(); document.querySelector('#add-menu [data-add=files]').click()`)
    check('import 2 books', await until(`return document.querySelectorAll('#lib-grid .card').length === 2`, 30000))
    const title = (await books()).find(b => /epub$/i.test(b.path)).title
    const f = await openAndTurn(title, 4)
    check('read some pages', f > 0, `fraction=${f}`)
    // the dialog before connecting
    await js(`document.querySelector('#lib-sync').click()`)
    await until(`return document.querySelector('#sync-dialog').open`)
    await sleep(300); await shot('sync-dialog-off')
    await js(`document.querySelector('#sy-connect').click()`)
    check('connected', await until(`return !document.querySelector('#sy-on').hidden`, 20000))
    await until(`return /Synced/.test(document.querySelector('#sy-last').textContent)`, 30000)
    await sleep(500); await shot('sync-dialog-on')
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    check('device file in Dropbox', fs.existsSync(path.join(DBX, 'v1', 'devices', st.deviceId + '.json')))
    check('both books uploaded', fs.readdirSync(path.join(DBX, 'v1', 'books')).length === 2)
    check('token kept encrypted', !!st.token?.enc || !!st.token?.plain, JSON.stringify(Object.keys(st.token ?? {})))
    await js(`document.querySelector('#sy-close').click()`)
    remember({ title, pcFraction: (await bookNamed(title)).fraction })
  }

  if (STEP === 'tab') {
    await js(`return api.sync.set({ primary: false, name: 'Tablet' })`)
    await js(`return api.sync.connect()`)
    check('books arrived', await until(`return document.querySelectorAll('#lib-grid .card').length === 2`, 30000))
    const { title, pcFraction } = recall()
    const b = await bookNamed(title)
    check('position from the PC', Math.abs(b.fraction - pcFraction) < 1e-9, `${b.fraction} vs ${pcFraction}`)
    check('their covers are looked for here', await until(`return Object.values((await api.library.get()).books).every(b => b.coverRes)`, 20000))
    await shot('tablet-library')
    const f = await openAndTurn(title, 6)
    check('read further on the tablet', f > pcFraction, `${f} > ${pcFraction}`)
    await syncNow()
    remember({ tabFraction: (await bookNamed(title)).fraction })
  }

  if (STEP === 'pc2') {
    const { title, tabFraction } = recall()
    check('PC follows the tablet', await until(`return Object.values((await api.library.get()).books).some(b => b.title === ${JSON.stringify(title)} && Math.abs((b.fraction ?? 0) - ${tabFraction}) < 1e-9)`, 30000),
      `${(await bookNamed(title))?.fraction} vs ${tabFraction}`)
    // opening shows the tablet's page
    await js(`[...document.querySelectorAll('#lib-grid .card')].find(c => c.querySelector('.title')?.textContent === ${JSON.stringify(title)}).click()`)
    await until(`return document.body.dataset.view === 'reader' && document.querySelector('#loading').hidden`, 20000)
    await sleep(1500)
    const shown = await js(`return +document.querySelector('#progress').value`)
    check('the book opens at the tablet’s page', Math.abs(shown - tabFraction) < 0.02, `${shown} vs ${tabFraction}`)
    await js(`document.querySelector('#btn-library').click()`)
    await until(`return document.body.dataset.view === 'library'`)
    // remove the PDF: every device removes it
    const pdf = (await books()).find(b => /pdf$/i.test(b.path))
    await js(`return api.library.remove(${JSON.stringify(pdf.id)})`)
    await syncNow()
    check('removed from Dropbox', fs.readdirSync(path.join(DBX, 'v1', 'books')).length === 1)
  }

  if (STEP === 'tab2') {
    check('removal reached the tablet', await until(`return document.querySelectorAll('#lib-grid .card').length === 1`, 30000))
    await shot('tablet-after-removal')
  }

  // the PC has the book open while the tablet, played here by its device file, changes it
  if (STEP === 'open') {
    const { title } = recall()
    const saved = () => Object.values(JSON.parse(fs.readFileSync(path.join(SB, 'Simply Reader', 'library.json'), 'utf8')).books).find(b => b.title === title)
    const devices = path.join(DBX, 'v1', 'devices'), me = JSON.parse(fs.readFileSync(stateFile, 'utf8')).deviceId
    const tablet = path.join(devices, fs.readdirSync(devices).find(n => n !== me + '.json'))
    const asTablet = change => {
      const f = JSON.parse(fs.readFileSync(tablet, 'utf8')), now = Date.now()
      change(f.books[saved().hash], extra => ({ at: now, by: f.device.id, base: now, ...extra }))
      fs.writeFileSync(tablet, JSON.stringify({ ...f, writtenAt: now }))
    }
    await until(`return document.querySelectorAll('#lib-grid .card').length === 1`)
    await js(`document.querySelector('#lib-grid .card').click()`)
    await until(`return document.body.dataset.view === 'reader' && document.querySelector('#loading').hidden`, 20000)
    await sleep(1500)
    key('Left'); await sleep(2000)

    // a font or picture that comes late lays the page out again: not a page read here, which would
    // be the newest place on every device
    const before = saved()
    await js(`document.querySelector('foliate-view').renderer.getContents()[0].doc.body.style.fontSize = '130%'`)
    await sleep(2000)
    check('a late font isn’t a page turned', saved().cfi !== before.cfi && JSON.stringify(saved().sync.pos) === JSON.stringify(before.sync.pos),
      `cfi ${saved().cfi === before.cfi ? 'same' : 'new'}, pos ${before.sync.pos?.at} → ${saved().sync.pos?.at}`)

    // the tablet reads on and highlights a passage; a highlight is made here meanwhile
    const p = await js(`
      const v = document.querySelector('foliate-view'), { doc, index } = v.renderer.getContents()[0]
      const cfiOf = i => { const r = doc.createRange(); r.selectNodeContents(doc.querySelectorAll('p')[i]); return v.getCFI(index, r) }
      return { theirs: cfiOf(6), fraction: +document.querySelector('#progress').value, last: v.getSectionFractions()[3] }`)
    asTablet((b, rec) => {
      b.a[p.theirs] = rec({ v: { value: p.theirs, color: 'green', text: 'From the tablet', chapter: '', fraction: p.fraction, created: Date.now() } })
      b.pos = rec({ v: { cfi: 'epubcfi(/6/8!/4/2)', fraction: p.last, chapter: 'Chapter 4' } })
    })
    await js(`
      const { doc } = document.querySelector('foliate-view').renderer.getContents()[0]
      const words = [...doc.querySelectorAll('p')].map(p => p.firstChild).find(n => { const r = doc.createRange(); r.selectNodeContents(n); const b = r.getBoundingClientRect(), f = doc.defaultView.frameElement.getBoundingClientRect(); return n.length > 40 && f.left + b.left > 0 && f.left + b.right < innerWidth && b.width })
      const r = doc.createRange(); r.setStart(words, 2); r.setEnd(words, 30)
      doc.getSelection().removeAllRanges(); doc.getSelection().addRange(r)
      doc.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
      await new Promise(res => setTimeout(res, 100))
      document.querySelector('#sel-pop .hl-color[data-color="yellow"]').click()`)
    const listed = () => js(`return [...document.querySelectorAll('#tab-highlights .n-text')].map(e => e.textContent)`)
    check('the tablet’s highlight comes into the open book', await until(`return /From the tablet/.test(document.querySelector('#tab-highlights').textContent)`, 20000))
    await sleep(1000)
    check('beside the one made here', (await listed()).length === 2 && saved().annotations.length === 2, JSON.stringify(await listed()))
    const offer = await js(`return document.querySelector('#toasts').textContent`)
    check('the tablet’s page is offered', /^Read further on Tablet: Chapter 4/.test(offer), offer)
    check('and the page here stays', Math.abs(await js(`return +document.querySelector('#progress').value`) - p.fraction) < 0.02)
    await shot('pc-read-further')
    await js(`document.querySelector('#toasts .toast-action').click()`)
    check('“Go there” goes there', await until(`return +document.querySelector('#progress').value >= ${p.last}`), `${await js(`return +document.querySelector('#progress').value`)} vs ${p.last}`)

    // deleted on the tablet: it goes here too, and the next save here doesn't bring it back
    await syncNow()
    asTablet((b, rec) => { b.a[p.theirs] = rec({ del: 1 }) })
    check('deleted on the tablet, and here', await until(`return document.querySelectorAll('#tab-highlights .n-text').length === 1`, 20000), JSON.stringify(await listed()))
    await js(`document.querySelector('#btn-bookmark').click()`)
    await sleep(1000)
    check('a save here keeps it deleted', saved().bookmarks.length === 1 && saved().annotations.length === 1 && saved().sync.a[p.theirs]?.del === 1,
      JSON.stringify(saved().annotations.map(a => a.text)))
    await js(`document.querySelector('#btn-library').click()`)
    await until(`return document.body.dataset.view === 'library'`)
  }
  check('no errors in the window', !errors.length, errors.slice(0, 3).join(' | '))
}
