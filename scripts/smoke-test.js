// Desktop smoke test, run inside the dev app against a sandbox (never the real library):
//
//   SB=<empty folder>   # Git Bash; pass Windows paths (cygpath -w) on Windows
//   SIMPLY_READER_APPDATA="$SB" SIMPLY_READER_TEST_SCRIPT="$PWD/scripts/smoke-test.js" //     timeout 300 npx electron . 2>&1 | grep '^TEST'
//
// It makes synthetic books (mobile/test/make-fixtures.mjs) and checks: importing, the list
// selection bar in shelf view, two opens or closes at once, closing during a page turn, backup,
// stats after a restore, and that restoring a safety copy never overwrites it. Screenshots go
// to $SB/screenshots. Each check prints "TEST PASS …" or "TEST FAIL …". Not part of the app.
const path = require('path')
const fs = require('fs')
const { execFileSync } = require('child_process')
const { dialog } = require('electron')

const SB = process.env.SIMPLY_READER_APPDATA
const log = (...a) => console.log('TEST', ...a)
const sleep = ms => new Promise(r => setTimeout(r, ms))

module.exports = async (win, app) => {
  if (!SB) throw new Error('Set SIMPLY_READER_APPDATA to a sandbox folder: this test imports books and restores backups')
  const BOOKS = path.join(SB, 'test-books')
  const OUT = path.join(SB, 'screenshots')
  fs.mkdirSync(OUT, { recursive: true })
  execFileSync(process.execPath, [path.join(__dirname, '..', 'mobile', 'test', 'make-fixtures.mjs'), BOOKS],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'ignore' })
  const js = code => win.webContents.executeJavaScript(`(async () => { ${code} })()`)
  const until = async (code, ms = 15000) => {
    const t = Date.now()
    while (Date.now() - t < ms) { try { if (await js(code)) return true } catch {} await sleep(100) }
    return false
  }
  const errors = []
  win.webContents.on('console-message', e => { if ((e.level === 'error' || /Uncaught|TypeError/.test(e.message)) && !/Content Security Policy/.test(e.message)) errors.push(e.message) })
  const check = (name, ok, extra = '') => log(ok ? 'PASS' : 'FAIL', name, extra)
  // capturePage fails while the window is hidden (UnknownVizError): a missing screenshot isn't a failure
  const shot = async name => {
    try { fs.writeFileSync(path.join(OUT, name + '.png'), (await win.capturePage()).toPNG()) }
    catch (e) { log('  (no screenshot of', name + ':', e.message + ')') }
  }
  const key = (keyCode) => { for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode }) }

  // Page turns wait for animation frames, which Chromium stops while the window is covered:
  // keep it in front for the run
  win.show(); win.moveTop(); win.setAlwaysOnTop(true)
  await until(`return !!document.querySelector('#lib-open')`)
  // --- import three books
  const files = ['sample.epub', 'sample.pdf', 'sample.cbz'].map(f => path.join(BOOKS, f))
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: files })
  await js(`document.querySelector('#lib-open').click(); document.querySelector('#add-menu [data-add=files]').click()`)
  check('import 3 books', await until(`return document.querySelectorAll('#lib-grid .card').length === 3`, 30000))

  // --- 6: the bulk bar goes away in shelf view
  await js(`document.querySelector('#lib-mode [data-mode=list]').click()`)
  await until(`return document.querySelectorAll('.bl-check').length === 3`)
  await js(`document.querySelector('.bl-check').click()`)
  const barList = await js(`return !document.querySelector('#bulk-bar').hidden`)
  await js(`document.querySelector('#lib-mode [data-mode=shelf]').click()`)
  await sleep(300)
  const barShelf = await js(`return !document.querySelector('#bulk-bar').hidden`)
  check('bulk bar shown in list, hidden in shelf', barList && !barShelf, `list=${barList} shelf=${barShelf}`)
  await js(`document.querySelector('#lib-mode [data-mode=covers]').click()`)
  await until(`return document.querySelectorAll('#lib-grid .card').length === 3`)

  // --- 4: two opens at once (Enter twice on one card; then two different cards)
  await js(`const c = document.querySelector('#lib-grid .card'); for (let i = 0; i < 2; i++) c.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`)
  await until(`return document.body.dataset.view === 'reader' && document.querySelector('#loading').hidden`, 20000)
  await sleep(1500)
  check('Enter twice: one view', (await js(`return document.querySelectorAll('foliate-view').length`)) === 1,
    `views=${await js(`return document.querySelectorAll('foliate-view').length`)}`)
  await js(`document.querySelector('#btn-library').click()`)
  await until(`return document.body.dataset.view === 'library' && document.querySelectorAll('#lib-grid .card').length === 3`)
  const titles = await js(`return [...document.querySelectorAll('#lib-grid .card')].map(c => c.querySelector('.title, .card-title')?.textContent ?? c.title)`)
  await js(`const cs = [...document.querySelectorAll('#lib-grid .card')]; cs[0].click(); cs[1].click()`)
  await sleep(500)
  await until(`return document.body.dataset.view === 'reader' && document.querySelector('#loading').hidden`, 20000)
  await sleep(2000)
  const nViews = await js(`return document.querySelectorAll('foliate-view').length`)
  check('two cards clicked: one view', nViews === 1, `views=${nViews} title=${await js(`return document.querySelector('#book-title').textContent`)} cards=${JSON.stringify(titles)}`)

  // --- 5: close twice at once
  await js(`document.querySelector('#btn-library').click(); document.querySelector('#btn-library').click()`)
  await until(`return document.body.dataset.view === 'library'`)
  await sleep(1000)
  check('close twice: back in library, no view left', (await js(`return document.querySelectorAll('foliate-view').length`)) === 0)

  // --- 3: close while a page turn (flip) is running, then turning must still work
  const openEpub = async () => {
    await js(`[...document.querySelectorAll('#lib-grid .card')].find(c => /sample\\.epub/i.test(c.title)).click()`)
    await until(`return document.body.dataset.view === 'reader' && document.querySelector('#loading').hidden`, 20000)
    await sleep(2500)
  }
  await until(`return document.querySelectorAll('#lib-grid .card').length === 3`)
  await openEpub()
  let stuck = 0
  for (let i = 0; i < 6; i++) {
    // turn and close in the same task: the close lands at a different point of the turn each time
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); await new Promise(r => setTimeout(r, ${i * 15})); document.querySelector('#btn-library').click()`)
    await until(`return document.body.dataset.view === 'library'`)
    await sleep(800)
    if (await js(`return document.querySelectorAll('.pt-overlay').length`)) stuck++
    await openEpub()
    const before = await js(`return document.querySelector('#progress').value`)
    key('Right')
    await sleep(1500)
    const after = await js(`return document.querySelector('#progress').value`)
    if (after === before) { stuck++; log('  no turn after round', i, before, after) }
  }
  check('page turns still work after closing mid-turn (6 rounds)', stuck === 0, `stuck=${stuck}`)
  await shot('reader')
  await js(`document.querySelector('#btn-library').click()`)
  await until(`return document.body.dataset.view === 'library'`)

  // --- 2 and 1: stats after a restore, and safety copies never overwritten
  const id = await js(`return await window.api.bookId(${JSON.stringify(path.join(SB, 'Simply Reader', 'books', 'sample.epub'))})`)
  const day = await js(`const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')`)
  await js(`await window.api.stats.add({ day: '${day}', bookId: '${id}', ms: 600000, pages: 5 })`)
  const b1 = path.join(SB, 'b1.zip')
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: b1 })
  await js(`document.querySelector('[data-action=backup], #lib-backup, #btn-backup')?.click()`)
  const opened = await until(`return document.querySelector('#backup-dialog').open`, 3000)
  if (!opened) log('  (backup dialog button not found, calling the api)')
  const created = await js(`return await window.api.backup.create({})`)
  check('backup created', fs.existsSync(b1), JSON.stringify(created))
  await js(`await window.api.stats.add({ day: '${day}', bookId: '${id}', ms: 1200000, pages: 5 })`)
  const restoreFile = async file => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
    const reloaded = new Promise(r => win.webContents.once('did-finish-load', r))
    await js(`window.confirm = () => true; if (!document.querySelector('#backup-dialog').open) document.querySelector('#backup-dialog').showModal(); document.querySelector('#bk-restore').click()`)
    await Promise.race([reloaded, sleep(30000)])
    await until(`return !!document.querySelector('#lib-open') && document.querySelectorAll('#lib-grid .card').length === 3`, 20000)
    await sleep(500)
  }
  await restoreFile(b1)
  const st = await js(`return await window.api.stats.get()`)
  const ms = Object.values(st.days ?? {}).reduce((a, d) => a + (d.ms ?? 0), 0)
  check('stats after restore are the backup’s (10 min + reading ticks)', ms >= 600000 && ms < 1200000, `ms=${ms}`)
  const safetyDir = path.join(SB, 'Simply Reader', 'backups')
  const first = fs.readdirSync(safetyDir)
  log('  safety copies after 1st restore:', JSON.stringify(first))
  // restore the safety copy itself, within the same minute: it must not be overwritten
  const firstFile = path.join(safetyDir, first[0])
  const sizeBefore = fs.statSync(firstFile).size
  // five older safety copies: after this restore only the 5 newest copies stay
  for (let i = 1; i <= 5; i++) {
    const old = path.join(safetyDir, `Before restore 2020-01-0${i} 10.00.zip`)
    fs.writeFileSync(old, 'old')
    fs.utimesSync(old, new Date(2020, 0, i), new Date(2020, 0, i))
  }
  await restoreFile(firstFile)
  const second = fs.readdirSync(safetyDir)
  log('  safety copies after 2nd restore:', JSON.stringify(second))
  const real = second.filter(n => !n.startsWith('Before restore 2020'))
  const st2 = await js(`return await window.api.stats.get()`)
  const ms2 = Object.values(st2.days ?? {}).reduce((a, d) => a + (d.ms ?? 0), 0)
  check('restoring the safety copy works and keeps it', real.length === 2 && fs.existsSync(firstFile) && fs.statSync(firstFile).size === sizeBefore && ms2 >= 1800000,
    `files=${real.length} ms=${ms2} toast=${await js(`return [...document.querySelectorAll('.toast')].map(t => t.textContent).join(' | ')`)}`)
  check('only the 5 newest safety copies are kept', second.length === 5 && !second.includes('Before restore 2020-01-01 10.00.zip'), `files=${second.length}`)

  // --- the backup dialog stays open while it works (Esc is ignored until it's done)
  let releaseSave
  dialog.showSaveDialog = () => new Promise(r => { releaseSave = () => r({ canceled: false, filePath: path.join(SB, 'b2.zip') }) })
  await js(`document.querySelector('#lib-backup').click()`)
  await until(`return document.querySelector('#backup-dialog').open && !document.querySelector('#bk-create').disabled`)
  await js(`document.querySelector('#bk-create').click()`)
  await until(`return document.querySelector('#backup-dialog').classList.contains('busy')`)
  key('Escape')
  await js(`document.querySelector('#backup-dialog').click()`) // a click on the backdrop
  await sleep(300)
  const stillOpen = await js(`return document.querySelector('#backup-dialog').open`)
  releaseSave()
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: path.join(SB, 'b3.zip') })
  await until(`return !document.querySelector('#backup-dialog').classList.contains('busy')`)
  key('Escape')
  await sleep(300)
  check('backup dialog stays open while busy, closes after', stillOpen && !(await js(`return document.querySelector('#backup-dialog').open`)) && fs.existsSync(path.join(SB, 'b2.zip')),
    `open while busy=${stillOpen}`)
  await shot('library')

  // --- no backup or restore while an unfinished restore waits for a restart
  const journal = path.join(SB, 'Simply Reader', 'restore-journal.json')
  fs.writeFileSync(journal, JSON.stringify({ started: Date.now(), keep: [] }))
  const refused = await js(`try { await window.api.backup.create({}); return 'created' } catch (e) { return e.message }`)
  fs.rmSync(journal)
  check('backup refused while a restore is unfinished', /Restart Simply Reader/.test(refused), refused)

  // --- books opened from two more launches at once (Explorer, several files) are all added
  const extra = ['two-a.epub', 'two-b.epub'].map((n, i) => {
    const f = path.join(BOOKS, n)
    fs.writeFileSync(f, Buffer.concat([fs.readFileSync(path.join(BOOKS, 'sample.epub')), Buffer.from([i])])) // different bytes
    return f
  })
  const { spawn } = require('child_process')
  const env = { ...process.env, SIMPLY_READER_TEST_SCRIPT: '' }
  const launches = extra.map(f => new Promise(r => spawn(process.execPath, [app.getAppPath(), f], { env, stdio: 'ignore' }).on('exit', r)))
  await Promise.all(launches)
  check('two launches at once: both books added', await until(`return document.querySelectorAll('#lib-grid .card').length === 5`, 20000),
    `cards=${await js(`return document.querySelectorAll('#lib-grid .card').length`)}`)

  // --- a fixed-layout EPUB: highlights are drawn, the selection pop-up sits at the text, and
  // quick turns add up
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path.join(BOOKS, 'fixed.epub')] })
  await js(`document.querySelector('#lib-open').click(); document.querySelector('#add-menu [data-add=files]').click()`)
  await until(`return document.body.dataset.view === 'reader' && document.querySelector('#loading').hidden`, 20000)
  await sleep(2000)
  const sel = await js(`
    const v = document.querySelector('foliate-view')
    const { doc } = v.renderer.getContents().find(c => c.doc?.getElementById('t')) // not the blank page beside the first
    const p = doc.getElementById('t'), range = doc.createRange()
    range.setStart(p.firstChild, 0); range.setEnd(p.firstChild, 12)
    doc.getSelection().removeAllRanges(); doc.getSelection().addRange(range)
    doc.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
    await new Promise(r => setTimeout(r, 300))
    const f = doc.defaultView.frameElement.getBoundingClientRect(), k = f.width / doc.defaultView.frameElement.offsetWidth
    const rr = range.getBoundingClientRect(), pop = document.querySelector('#sel-pop')
    const pr = pop.getBoundingClientRect()
    const want = f.left + (rr.left + rr.width / 2) * k
    document.querySelector('#sel-pop .hl-color[data-color="yellow"]').click()
    await new Promise(r => setTimeout(r, 500))
    const svg = [...doc.documentElement.children].find(e => e.localName === 'svg')
    return { k, shown: !pop.hidden || pr.width > 0, off: Math.round(pr.left + pr.width / 2 - want), drawn: svg?.childElementCount ?? 0 }`)
  check('fixed-layout page is scaled (test is meaningful)', sel.k < 0.9, `k=${sel.k.toFixed(2)}`)
  check('selection pop-up centred on the text', Math.abs(sel.off) < 30, `off by ${sel.off}px`)
  check('fixed-layout highlight drawn', sel.drawn > 0, `svg children=${sel.drawn}`)
  await shot('fixed-layout')
  const idx = () => js(`return document.querySelector('foliate-view').renderer.index`)
  const start = await idx()
  await js(`const v = document.querySelector('foliate-view'); v.next(); v.prev()`)
  await sleep(1500)
  const back = await idx()
  await js(`const v = document.querySelector('foliate-view'); v.next(); v.next()`)
  await sleep(1500)
  const twoOn = await idx()
  check('quick next+prev stays, next+next moves two spreads', back === start && twoOn > start + 2, `start=${start} back=${back} twoOn=${twoOn}`)

  await js(`document.querySelector('#btn-library').click()`)
  await until(`return document.body.dataset.view === 'library'`)

  // --- a PDF: Go to page, then Back returns; quick resizes leave one text layer per page
  await js(`[...document.querySelectorAll('#lib-grid .card')].find(c => /sample\\.pdf/i.test(c.title)).click()`)
  await until(`return document.body.dataset.view === 'reader' && document.querySelector('#loading').hidden`, 20000)
  await sleep(2000)
  const pdfIndex = () => js(`return document.querySelector('foliate-view').renderer.index`)
  const pdfStart = await pdfIndex()
  await js(`document.querySelector('#loc-left').click()`)
  await until(`return !document.querySelector('#goto-pop').hidden`)
  await js(`document.querySelector('#goto-input').value = '3'; document.querySelector('#goto-pop').requestSubmit()`)
  await sleep(1500)
  const jumped = await pdfIndex()
  await js(`document.querySelector('#history-back').click()`)
  await sleep(1500)
  const returned = await pdfIndex()
  check('Go to page, then Back returns', jumped === 2 && returned === pdfStart, `start=${pdfStart} jumped=${jumped} back=${returned}`)
  const [w, h] = win.getSize()
  for (const d of [-120, 60, -40, 100, 0]) { win.setSize(w + d, h); await sleep(40) }
  await sleep(2500)
  const layers = await js(`
    return document.querySelector('foliate-view').renderer.getContents().filter(({ doc }) => doc?.querySelector('.textLayer')).map(({ doc }) => {
      const t = doc.querySelector('.textLayer') // (a blank page beside the first has none)
      return t.textContent.split('of the test PDF').length - 1
    })`)
  check('PDF text layer once per page after quick resizes', layers.length && layers.every(n => n === 1), JSON.stringify(layers))
  const pdfHl = await js(`
    const { doc } = document.querySelector('foliate-view').renderer.getContents().find(({ doc }) => doc?.querySelector('.textLayer span'))
    const span = doc.querySelector('.textLayer span'), range = doc.createRange()
    range.selectNodeContents(span)
    doc.getSelection().removeAllRanges(); doc.getSelection().addRange(range)
    doc.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
    await new Promise(r => setTimeout(r, 300))
    document.querySelector('#sel-pop .hl-color[data-color="green"]').click()
    await new Promise(r => setTimeout(r, 600))
    return [...doc.querySelectorAll('svg')].reduce((n, s) => n + s.childElementCount, 0)`)
  check('PDF highlight drawn', pdfHl > 0, `svg children=${pdfHl}`)

  // --- a highlight a few pages into a chapter keeps that page's place in the book (the
  // highlights list and sync sort by it), not the chapter's start
  await js(`document.querySelector('#btn-library').click()`)
  await until(`return document.body.dataset.view === 'library'`)
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path.join(BOOKS, 'sample.epub')] }) // one book: it opens
  await js(`document.querySelector('#lib-open').click(); document.querySelector('#add-menu [data-add=files]').click()`)
  await until(`return document.body.dataset.view === 'reader' && document.querySelector('#loading').hidden`, 20000)
  await sleep(1500)
  const hlWhere = await js(`
    const v = document.querySelector('foliate-view'), fr = () => v.getSectionFractions()
    for (let i = 0; i < 40; i++) {
      const l = v.lastLocation, start = fr()[l.section.current], next = fr()[l.section.current + 1] ?? 1
      if (l.fraction > start + (next - start) * 0.3) break
      await v.next(); await new Promise(r => setTimeout(r, 400))
    }
    const l = v.lastLocation
    const r = l.range, doc = r.startContainer.ownerDocument, w = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
    w.currentNode = r.startContainer
    let t = r.startContainer.nodeType === 3 ? r.startContainer : w.nextNode()
    while (t && t.textContent.trim().length < 20) t = w.nextNode()
    const range = doc.createRange(); range.setStart(t, 0); range.setEnd(t, 12)
    doc.getSelection().removeAllRanges(); doc.getSelection().addRange(range)
    doc.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
    await new Promise(r => setTimeout(r, 400))
    document.querySelector('#sel-pop .hl-color[data-color="yellow"]').click()
    return { fraction: l.fraction, start: fr()[l.section.current] }`)
  await js(`document.querySelector('#btn-library').click()`) // saves the notes
  await until(`return document.body.dataset.view === 'library'`)
  await sleep(1000)
  const hlSaved = await js(`
    const b = Object.values((await window.api.library.get()).books).find(b => /sample\.epub$/i.test(b.path))
    return (b?.annotations ?? []).map(a => a.fraction)`)
  const hlF = hlSaved.at(-1)
  check('highlight keeps its page’s place', hlSaved.length && Math.abs(hlF - hlWhere.fraction) < 0.02 && hlF > hlWhere.start + 0.001,
    JSON.stringify({ ...hlWhere, saved: hlSaved }))

  // --- which moves are the reader's (sync passes only those on as the newest place). Scrolling
  // through chapters that fit on one screen, foliate first reports the next one as laid out again
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path.join(BOOKS, 'short.epub')] })
  await js(`document.querySelector('#lib-open').click(); document.querySelector('#add-menu [data-add=files]').click()`)
  await until(`return document.body.dataset.view === 'reader' && document.querySelector('#loading').hidden`, 20000)
  await js(`document.querySelector('#set-layout [data-val="scroll"]').click()`)
  await sleep(1500)
  const placeAt = () => js(`return Object.values((await window.api.library.get()).books).find(b => /short\\.epub$/i.test(b.path)).sync?.pos?.at ?? 0`)
  const marks = [await placeAt()]
  for (let i = 0; i < 2; i++) { key('Right'); await sleep(1500); marks.push(await placeAt()) }
  check('scrolling into the next chapter is a page read', marks[1] > marks[0] && marks[2] > marks[1], JSON.stringify(marks))
  await js(`document.querySelector('foliate-view').renderer.getContents()[0].doc.body.style.fontSize = '130%'`)
  await sleep(1500)
  check('a font that comes late isn’t', await placeAt() === marks[2])
  await js(`document.querySelector('#btn-library').click()`)
  await until(`return document.body.dataset.view === 'library'`)

  check('no renderer errors', errors.length === 0, errors.slice(0, 5).join(' || '))
}
