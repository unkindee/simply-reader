// Small helpers used across the renderer: DOM shortcuts, formatting, toasts. No app state.

export const api = window.api
// What this platform can do. Desktop has everything; Android (mobile/web/api.js) leaves out a
// few desktop features, whose controls are hidden (see applyCapabilities).
// appUpdate: an update can be installed from the app (Android, Windows installed and portable
// copies); the rest offer the release page
export const CAN = { folderImport: true, showInFolder: true, dragDrop: true, pageCapture: true, autoBackup: true, appUpdate: false, ...api.capabilities }
export const $ = s => document.querySelector(s)
export const $$ = s => [...document.querySelectorAll(s)]
export const el = (tag, props = {}, ...children) => {
  const e = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v
    else if (k === 'text') e.textContent = v
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v)
    else if (v != null) e.setAttribute(k, v)
  }
  e.append(...children.filter(c => c != null))
  return e
}
export const icon = id => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('class', 'ic')
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use')
  use.setAttribute('href', '#' + id)
  svg.append(use)
  return svg
}
export const plural = (n, word, pl = word + 's') => `${n} ${n === 1 ? word : pl}`
export const debounce = (fn, ms) => {
  let t
  const d = (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms) }
  d.cancel = () => clearTimeout(t)
  return d
}
// coalesce bursts (e.g. slider drags) into one call per animation frame
export const perFrame = fn => {
  let queued = false
  return () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; fn() }) } }
}

export const SUPPORTED = /\.(epub|mobi|azw3?|kf8|prc|fb2|fbz|cbz|pdf)$/i
export const pct = new Intl.NumberFormat('en', { style: 'percent' })
export const dateFmt = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric' })

export const langMap = x => !x ? '' : typeof x === 'string' ? x : x[Object.keys(x)[0]] ?? ''
export const formatAuthor = a => {
  const one = c => typeof c === 'string' ? c : langMap(c?.name)
  return Array.isArray(a) ? a.map(one).filter(Boolean).join(', ') : one(a)
}
export const baseName = p => p.replace(/^sr-book:/, '').split(/[\\/]/).pop() // Android books are "sr-book:<file name>"
export const stripExt = n => n.replace(/\.[^.]+$/, '')

// ms: Infinity for one the caller takes away
export function toast(msg, type = '', ms = 3500, action) {
  const t = el('div', { class: 'toast ' + type + (action ? ' has-action' : '') }, el('span', { text: msg }))
  if (action) t.append(el('button', { class: 'toast-action', text: action.label, onclick: () => { t.remove(); action.run() } }))
  $('#toasts').append(t)
  if (ms < Infinity) setTimeout(() => t.remove(), ms)
  return t
}
export const showLoading = text => { $('#loading-text').textContent = text; $('#loading').hidden = false }
export const hideLoading = () => { $('#loading').hidden = true }

export const hashStr = s => {
  let h = 2166136261
  for (const c of s ?? '') h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0
  return h
}
export const measureCtx = document.createElement('canvas').getContext('2d')
export const textWidth = (text, font) => { measureCtx.font = font; return measureCtx.measureText(text).width }

export const wait = ms => new Promise(r => setTimeout(r, ms))
