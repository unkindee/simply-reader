// Runs the Android build (mobile/www) in phone- and tablet-sized windows and fails on what the
// desktop smoke test can't see: script errors in Android-only code, and a library or reader
// that doesn't fit the screen. Capacitor's bridge is replaced by test/ui-preload.cjs; pages are
// served from https://localhost, as in the app. Synthetic books only (test/make-fixtures.mjs).
//
// From the repository root, after npm ci in mobile (it rebuilds mobile/www first):
//   npx electron mobile/test/ui-check.cjs [screenshot folder]
// On Linux without a display: xvfb-run -a npx electron --no-sandbox mobile/test/ui-check.cjs out
// Prints "UI PASS …" / "UI FAIL …" lines; exits with 1 if anything failed.
const { app, BrowserWindow, ipcMain } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const MOBILE = path.resolve(__dirname, '..')
const WWW = path.join(MOBILE, 'www')
const SHOTS = path.resolve(process.argv.slice(2).find(a => !a.startsWith('-') && !a.endsWith('.cjs')) ?? path.join(os.tmpdir(), 'sr-ui-check'))
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-ui-'))
const SIZES = [
  { name: 'phone', width: 360, height: 740 },
  { name: 'tablet-portrait', width: 800, height: 1232 },
  { name: 'tablet-landscape', width: 1232, height: 800 },
]

app.commandLine.appendSwitch('force-device-scale-factor', '1')
app.on('window-all-closed', () => {}) // one window per size, one after the other: don't quit in between
app.setPath('userData', path.join(DIR, 'electron'))

let failed = 0
const pass = msg => console.log('UI PASS', msg)
const fail = msg => { failed++; console.log('UI FAIL', msg) }
const wait = ms => new Promise(r => setTimeout(r, ms))

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm' }
function serve(req) {
  const u = new URL(req.url)
  if (u.hostname !== 'localhost') return new Response('', { status: 404 })
  let p = decodeURIComponent(u.pathname)
  // Capacitor's own runtime would look for the native bridge: the preload is the bridge here
  if (p === '/src/android/capacitor.js') return new Response('', { headers: { 'content-type': 'text/javascript' } })
  const file = p.startsWith('/_capacitor_file_')
    ? path.resolve(p.slice('/_capacitor_file_'.length).replace(/^\/([A-Za-z]:)/, '$1'))
    : path.join(WWW, p)
  const root = p.startsWith('/_capacitor_file_') ? DIR : WWW
  if (path.relative(root, file).startsWith('..') || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return new Response('', { status: 404 })
  return new Response(fs.readFileSync(file), { headers: { 'content-type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream' } })
}

async function until(win, expr, ms = 15000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await win.webContents.executeJavaScript(`!!(${expr})`).catch(() => false)) return true
    await wait(150)
  }
  return false
}
const js = (win, code) => win.webContents.executeJavaScript(`(async () => { ${code} })()`)
// screenshots are for looking at, not part of the verdict
async function shot(win, name) {
  fs.mkdirSync(SHOTS, { recursive: true })
  for (let i = 0; i < 3; i++) {
    try { return fs.writeFileSync(path.join(SHOTS, name + '.png'), (await win.webContents.capturePage()).toPNG()) } catch (e) { await wait(500) }
  }
  console.log('UI NOTE no screenshot', name)
}

// what must hold on every screen: nothing wider than the window, nothing in the toolbars on top
// of something else, every control inside the window
const LAYOUT = `
  const out = []
  const vis = e => { const r = e.getBoundingClientRect(); return e.checkVisibility?.() !== false && r.width > 0 && r.height > 0 }
  // can the page be pushed sideways? (panels waiting off-screen are clipped, and fine)
  for (const el of [document.scrollingElement, document.body, document.querySelector('#library'), document.querySelector('#lib-main')]) {
    if (!el || /hidden|clip/.test(getComputedStyle(el).overflowX)) continue
    const x = el.scrollLeft
    el.scrollLeft = x + 50
    if (el.scrollLeft !== x) out.push((el.id || el.tagName) + ' scrolls sideways (' + el.scrollWidth + ' wide)')
    el.scrollLeft = x
  }
  for (const bar of document.querySelectorAll(BARS)) {
    if (!vis(bar)) continue
    const kids = [...bar.children].filter(vis)
    for (const k of kids) {
      const r = k.getBoundingClientRect()
      if (r.left < -1 || r.right > innerWidth + 1) out.push((k.id || k.className) + ' outside the window')
    }
    for (let i = 0; i < kids.length; i++) for (let j = i + 1; j < kids.length; j++) {
      const a = kids[i].getBoundingClientRect(), b = kids[j].getBoundingClientRect()
      const w = Math.min(a.right, b.right) - Math.max(a.left, b.left), h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
      if (w > 2 && h > 2) out.push((kids[i].id || kids[i].className) + ' overlaps ' + (kids[j].id || kids[j].className))
    }
  }
  return out`

async function checkSize(size, first) {
  const errors = []
  const win = new BrowserWindow({
    width: size.width, height: size.height, useContentSize: true, show: true,
    webPreferences: { preload: path.join(__dirname, 'ui-preload.cjs'), contextIsolation: false, sandbox: false, additionalArguments: ['--sr-ui-dir=' + DIR] },
  })
  // in front: a covered window gets no animation frames, and page turns wait for them
  win.setAlwaysOnTop(true)
  win.focus()
  // the browser blocking the sample book's script is the security working, not an error
  win.webContents.on('console-message', e => { if (e.level === 'error' && !/Content Security Policy/.test(e.message)) errors.push(e.message) })
  win.webContents.on('render-process-gone', (_e, d) => errors.push('page engine gone: ' + d.reason))
  const step = async (what, fn) => {
    const before = errors.length
    try { await fn() } catch (e) { errors.push(`${what}: ${e.message}`) }
    if (errors.length > before) fail(`${size.name}: ${what}: ${errors.slice(before).join(' | ').slice(0, 1500)}`)
    else pass(`${size.name}: ${what}`)
  }
  const layout = async (what, bars) => {
    const problems = await js(win, `const BARS = ${JSON.stringify(bars)};` + LAYOUT)
    if (problems.length) fail(`${size.name}: ${what} layout: ${problems.join('; ')}`)
    else pass(`${size.name}: ${what} layout`)
  }

  await step('library loads', async () => {
    await win.loadURL('https://localhost/src/renderer/index.html')
    if (!await until(win, `document.body.dataset.view === 'library' && document.documentElement.classList.contains('android')`)) throw new Error('no library')
    await wait(600)
  })
  if (first) await step('books are imported', async () => {
    await js(win, `(await window.__fake).picks = ['sr-book:sample.epub', 'sr-book:fixed.epub']; document.querySelector('#lib-open').click()`)
    if (!await until(win, `document.querySelectorAll('#lib-grid .card').length === 2`)) throw new Error('the books did not appear')
    await wait(800)
  })
  await layout('library', '.rail, .lib-bar, #continue .go')
  await shot(win, `${size.name}-library`)
  if (first) await step('the bookshelf view', async () => {
    await js(win, `document.querySelector('#lib-mode [data-mode=shelf]').click()`)
    if (!await until(win, `document.querySelectorAll('.bookcase .book').length === 2`)) throw new Error('no spines')
    await shot(win, `${size.name}-shelf`)
    await js(win, `document.querySelector('#lib-mode [data-mode=covers]').click()`)
    await wait(400)
  })

  await step('a book opens', async () => {
    // the reflowable sample (chapters, pictures, notes), not the fixed-layout one
    await js(win, `[...document.querySelectorAll('#lib-grid .card')].find(c => c.querySelector('.title')?.textContent.includes('Miller')).click()`)
    if (!await until(win, `document.body.dataset.view === 'reader' && document.querySelector('foliate-view')`)) throw new Error('the reader did not open')
    await wait(2500)
  })
  await layout('reader', '#topbar, #bottombar')
  await shot(win, `${size.name}-reader`)
  if (first) await step('a picture opens in the viewer', async () => {
    await js(win, `document.querySelector('foliate-view').renderer.getContents()[0].doc.querySelector('img').click()`)
    if (!await until(win, `document.querySelector('#img-viewer').open`)) throw new Error('the viewer did not open')
    await wait(400)
    await js(win, `document.querySelector('#iv-close').click()`)
    if (!await until(win, `!document.querySelector('#img-viewer').open`)) throw new Error('the viewer did not close')
  })
  if (first) await step('look-up opens', async () => {
    // the selection pop-up's Look up calls this; the fake network has no answer
    await js(win, `const m = await import('./lookup.js'); await m.openLookup('mill', new DOMRect(100, 200, 40, 18), document)`)
    if (!await until(win, `!document.querySelector('#lookup-pop').hidden && /mill/.test(document.querySelector('#lookup-body').textContent)`)) throw new Error('no look-up pop-up')
    await js(win, `(await import('./lookup.js')).hideLookup()`)
  })
  await step('pages turn', async () => {
    const before = await js(win, `return document.querySelector('foliate-view').lastLocation?.cfi`)
    for (let i = 0; i < 3; i++) { await js(win, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`); await wait(900) }
    const after = await js(win, `return document.querySelector('foliate-view').lastLocation?.cfi`)
    if (before === after) throw new Error('still on the same page')
  })
  await step('settings open over the page', async () => {
    await js(win, `document.querySelector('#btn-settings').click()`)
    if (!await until(win, `!document.querySelector('#settings').hidden`)) throw new Error('no settings panel')
    await wait(500)
    const r = await js(win, `const r = document.querySelector('#settings').getBoundingClientRect(); return [r.left, r.right, innerWidth]`)
    if (r[0] < -1 || r[1] > r[2] + 1) throw new Error('the panel is outside the window: ' + r.join())
  })
  await shot(win, `${size.name}-settings`)
  await step('back to the library', async () => {
    await js(win, `document.querySelector('#btn-settings').click()`)
    await wait(400)
    await js(win, `document.querySelector('#btn-library').click()`)
    if (!await until(win, `document.body.dataset.view === 'library' && document.querySelector('#continue .btn')`)) throw new Error('no library with Continue reading')
    await wait(500)
  })
  await layout('library with a book in progress', '.rail, .lib-bar, #continue .go')
  await shot(win, `${size.name}-library-continue`)
  if (first) await step('a newer version is offered and installs from the app; “Not now” hides it', async () => {
    // as if the daily check had just found one (the fake network has none)
    await js(win, `localStorage.setItem('updateCheckedAt', String(Date.now())); localStorage.removeItem('updateDismissed')
      localStorage.setItem('updateLatest', JSON.stringify({ version: '99.0.0', url: 'https://github.com/unkindee/simply-reader/releases/tag/v99.0.0' }))`)
    win.webContents.reload()
    if (!await until(win, `!document.querySelector('#update-note').hidden`, 20000)) throw new Error('no notice')
    await shot(win, `${size.name}-update`)
    const problems = await js(win, `const BARS = '#update-note';` + LAYOUT)
    if (problems.length) throw new Error(problems.join('; '))
    // Android offers to install it: the download shows its progress, then the installer opens
    if (await js(win, `return document.querySelector('#update-link').textContent`) !== 'Update') throw new Error('no Update button')
    await js(win, `document.querySelector('#update-link').click()`)
    if (!await until(win, `/Downloading Simply Reader 99\.0\.0… 40%/.test(document.querySelector('#update-text').textContent)`, 3000)) throw new Error('no download progress')
    if (!await until(win, `document.querySelector('#update-link').textContent === 'Install' && !document.querySelector('#update-link').hidden`, 3000)) throw new Error('no Install after the download')
    if (JSON.stringify((await win.webContents.executeJavaScript('window.__fake')).updates) !== '["99.0.0"]') throw new Error('the plugin wasn’t asked for 99.0.0')
    // coming back to the app (the installer was cancelled) still offers to install the download
    await until(win, `performance.now() > 10500`, 15000)
    await js(win, `document.dispatchEvent(new Event('visibilitychange'))`)
    await wait(300)
    if (await js(win, `return document.querySelector('#update-link').textContent`) !== 'Install') throw new Error('Install was lost on coming back')
    await js(win, `document.querySelector('#update-later').click()`)
    if (!await until(win, `document.querySelector('#update-note').hidden`)) throw new Error('still shown')
  })
  if (first) await step('switching “Tell me when there’s a new version” on asks GitHub now', async () => {
    const asked = async () => (await win.webContents.executeJavaScript('window.__fake')).http.filter(u => /api\.github\.com\/repos\/[^/]+\/[^/]+\/releases\/latest/.test(u)).length
    const before = await asked()
    await js(win, `const sw = document.querySelector('#set-checkUpdates')
      sw.click(); sw.click()
      return sw.checked`)
    for (let i = 0; i < 30 && await asked() === before; i++) await wait(100)
    await wait(300)
    if (await asked() !== before + 1) throw new Error(`GitHub was asked ${await asked() - before} times, not once`)
    if (!await js(win, `return document.querySelector('#set-checkUpdates').checked`)) throw new Error('the switch is off')
  })
  // the sample book carries a script, an event handler and a javascript: link that must never run
  if (await js(win, `return document.body.dataset.pwned ?? null`)) fail(`${size.name}: content inside a book ran`)
  win.destroy()
}

app.whenReady().then(async () => {
  try {
    // Electron's own binary runs the scripts as Node: www from the current sources, and the books
    const node = (...args) => execFileSync(process.execPath, args, { stdio: 'ignore', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
    node(path.join(MOBILE, 'scripts/prepare-web.mjs'))
    node(path.join(MOBILE, 'test/make-fixtures.mjs'), path.join(DIR, 'files/books'))
    for (const d of ['cache', 'saved']) fs.mkdirSync(path.join(DIR, d), { recursive: true })
    if (!fs.existsSync(path.join(WWW, 'src/android/api.js'))) throw new Error('mobile/www wasn’t built: run npm ci in mobile first')
    const { session } = require('electron')
    session.defaultSession.protocol.handle('https', req => { try { return serve(req) } catch (e) { console.log('UI NOTE serve', req.url, e.message); return new Response('', { status: 500 }) } })
    ipcMain.handle('ui-capture', async (e, o) => {
      const img = await e.sender.capturePage({ x: Math.round(o.x), y: Math.round(o.y), width: Math.round(o.width), height: Math.round(o.height) })
      return { data: img.toPNG().toString('base64') }
    })
    for (const [i, size] of SIZES.entries()) await checkSize(size, i === 0)
  } catch (e) { fail(e.stack ?? String(e)) }
  console.log(failed ? `UI ${failed} failed; screenshots in ${SHOTS}` : `UI all passed; screenshots in ${SHOTS}`)
  try { fs.rmSync(DIR, { recursive: true, force: true }) } catch {} // Windows may still hold a file
  app.exit(failed ? 1 : 0)
})
