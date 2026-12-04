// Preload for test/ui-check.cjs: stands in for Capacitor's native bridge in a plain browser window.
// The fake plugin (test/fake-plugin.mjs) runs here, with Node, so the Android adapter
// (mobile/web/api.js) works on ordinary folders. contextIsolation is off, so the page sees
// window.Capacitor exactly as a WebView would.
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { ipcRenderer } = require('electron')

const dir = process.argv.find(a => a.startsWith('--sr-ui-dir='))?.slice('--sr-ui-dir='.length)
const ready = import(pathToFileURL(path.join(__dirname, 'fake-plugin.mjs')).href).then(m => m.fakePlugin(
  { FILES: path.join(dir, 'files'), CACHE: path.join(dir, 'cache'), OUT: path.join(dir, 'saved'), TMP: dir },
  {
    // the page picture for page turns: the window's own capture, as PixelCopy gives on Android
    capture: o => ipcRenderer.invoke('ui-capture', o),
    setKeepAwake: async () => {},
    ready: async () => {},
  }))
window.__fake = ready.then(p => p.fake)

// the plugin is loaded asynchronously, the adapter asks for it at once: hand it an object whose
// methods wait for the real one
const lazy = pick => new Proxy({}, { get: (_, k) => k === 'then' ? undefined : (...args) => ready.then(p => pick(p)[k](...args)) })
window.Capacitor = {
  registerPlugin: name => lazy(p => name === 'App' ? p.App : p.SR),
  convertFileSrc: p => 'https://localhost/_capacitor_file_' + p,
  isNativePlatform: () => true,
  getPlatform: () => 'android',
}
