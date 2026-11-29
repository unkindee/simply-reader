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
  const shot = async name => fs.writeFileSync(path.join(OUT, name + '.png'), (await win.capturePage()).toPNG())
  const key = (keyCode) => { for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode }) }

  await until(`return !!document.querySelector('#lib-open')`)
  // --- import three books
  const files = ['sample.epub', 'sample.pdf', 'sample.cbz'].map(f => path.join(BOOKS, f))
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: files })
  await js(`document.querySelector('#lib-open').click()`)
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
  await restoreFile(firstFile)
  const second = fs.readdirSync(safetyDir)
  log('  safety copies after 2nd restore:', JSON.stringify(second))
  const st2 = await js(`return await window.api.stats.get()`)
  const ms2 = Object.values(st2.days ?? {}).reduce((a, d) => a + (d.ms ?? 0), 0)
  check('restoring the safety copy works and keeps it', second.length === 2 && fs.existsSync(firstFile) && fs.statSync(firstFile).size === sizeBefore && ms2 >= 1800000,
    `files=${second.length} ms=${ms2} toast=${await js(`return [...document.querySelectorAll('.toast')].map(t => t.textContent).join(' | ')`)}`)
  await shot('library')
  check('no renderer errors', errors.length === 0, errors.slice(0, 5).join(' || '))
}
