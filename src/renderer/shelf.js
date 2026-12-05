// The bookshelf view: one spine per book, sized by its length, coloured from its cover, with
// generated paper, cloth and leather textures. renderShelf(books) draws the shelf.
import { $, api, el, hashStr, pct, textWidth } from './util.js'
import { FINISHED, bindBookActions, inProgress, spineColorFrom } from './app.js'

// ----- bookshelf textures: generated once, used as small repeating image tiles
function makeShelfTextures() {
  let seed = 20251107
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  const tile = (w, h, draw) => {
    const c = el('canvas', { width: w, height: h })
    draw(c.getContext('2d'), w, h)
    return `url(${c.toDataURL('image/png')})`
  }
  // wood grain: long wavy fibres; wave frequencies are whole cycles so the tile repeats seamlessly
  const grain = vertical => tile(vertical ? 160 : 720, vertical ? 720 : 160, (ctx, W, H) => {
    const L = vertical ? H : W, T = vertical ? W : H
    for (let i = 0; i < 90; i++) {
      const base = rnd() * T, amp = 0.6 + rnd() * 3.2, k1 = 1 + Math.floor(rnd() * 3), k2 = 3 + Math.floor(rnd() * 5)
      const ph = rnd() * 6.28, dark = rnd() < 0.72
      ctx.strokeStyle = dark ? `rgba(0,0,0,${0.05 + rnd() * 0.14})` : `rgba(255,236,200,${0.03 + rnd() * 0.06})`
      ctx.lineWidth = 0.5 + rnd() * (dark ? 2.2 : 1.2)
      ctx.beginPath()
      for (let s = 0; s <= L; s += 6) {
        const off = base + Math.sin(s / L * 6.283 * k1 + ph) * amp + Math.sin(s / L * 6.283 * k2 + ph * 1.7) * amp * 0.35
        vertical ? ctx.lineTo(off, s) : ctx.lineTo(s, off)
      }
      ctx.stroke()
    }
  })
  const noise = (size, alpha) => tile(size, size, (ctx, W, H) => {
    const img = ctx.createImageData(W, H)
    for (let i = 0; i < img.data.length; i += 4) {
      const v = rnd() < 0.5 ? 0 : 255
      img.data[i] = img.data[i + 1] = img.data[i + 2] = v
      img.data[i + 3] = rnd() * alpha
    }
    ctx.putImageData(img, 0, 0)
  })
  const leather = tile(180, 180, ctx => {
    for (let i = 0; i < 2600; i++) {
      const x = rnd() * 180, y = rnd() * 180, r = 0.4 + rnd() * 2.4
      ctx.fillStyle = rnd() < 0.8 ? `rgba(0,0,0,${0.04 + rnd() * 0.1})` : `rgba(255,255,255,${0.02 + rnd() * 0.05})`
      ctx.beginPath(); ctx.ellipse(x, y, r, r * (0.5 + rnd()), rnd() * 3, 0, 6.29); ctx.fill()
    }
  })
  const weave = tile(4, 4, ctx => {
    ctx.fillStyle = 'rgba(255,255,255,.07)'; ctx.fillRect(0, 0, 4, 1); ctx.fillRect(0, 2, 2, 1)
    ctx.fillStyle = 'rgba(0,0,0,.12)'; ctx.fillRect(0, 0, 1, 4); ctx.fillRect(2, 1, 1, 2)
  })
  const root = document.documentElement.style
  root.setProperty('--tex-grain-h', grain(false))
  root.setProperty('--tex-grain-v', grain(true))
  root.setProperty('--tex-noise', noise(96, 40))
  root.setProperty('--tex-leather', leather)
  root.setProperty('--tex-weave', weave)
}
let shelfTexturesMade = false // generated on the first shelf render, not at startup

const BINDINGS = ['leather', 'cloth', 'label', 'paperback']
const EMBLEMS = ['❦', '✦', '◆', '✻', '❧', '✢', '●']
const hslParts = c => (/hsl\(\s*([\d.]+)\s+([\d.]+)%\s+([\d.]+)%/.exec(c) ?? [0, 20, 35, 30]).slice(1).map(Number)
const shelfGeom = new WeakMap() // spine element -> { w, h, hash } used by the shelf layout
const spineColorPending = new Map() // book id -> promise of the color being derived from its cover
const spineColorFailed = new Set() // cover URLs no color could be taken from (this session)
let spineColorRunning = 0
const spineColorQueue = []
// run a derivation when fewer than two are running
function spineColorSlot(fn) {
  return new Promise(resolve => {
    const start = () => {
      spineColorRunning++
      fn().then(resolve, () => resolve(null)).finally(() => { spineColorRunning--; spineColorQueue.shift()?.() })
    }
    if (spineColorRunning < 2) start(); else spineColorQueue.push(start)
  })
}

function spineEl(b) {
  const h = hashStr(b.title + b.path)
  // thickness follows the book's length; height and binding vary per book
  const w = b.length > 0
    ? Math.round(Math.min(66, Math.max(22, 12 + Math.sqrt(b.length / 1000) * 1.4)))
    : 24 + h % 20
  const height = 176 + (h >>> 5) % 50
  const binding = BINDINGS[(h >>> 11) % BINDINGS.length]
  const color = b.spineColor ?? `hsl(${h % 360} 38% 30%)`
  const f = b.fraction ?? 0
  // spines carry the short title (no subtitle) and the author's surname
  const title = (b.title ?? '').split(/\s*(?:[:;]|,\s*or,|\(|\s—\s)/)[0].trim() || b.title
  const author = (b.author ?? '').split(/,|&| and /)[0].trim().split(/\s+/).at(-1) ?? ''

  // vertical space taken by each binding's decorations; the rest is for lettering
  // (padding + bands/rules + emblems + text padding, as laid out in styles.css)
  const reserve = { leather: 92, cloth: 64, label: 72, paperback: 90 }[binding]
  const along = height - reserve
  const titleFont = binding === 'paperback' ? '700 100px "Segoe UI"' : '600 100px Georgia'
  const per100 = textWidth(title, titleFont) / 100 * 1.04
  // the author's name is shown whole or not at all (paperbacks print it in the top band)
  const authorW = author ? textWidth(author.toUpperCase(), '600 9px "Segoe UI Variable Text", "Segoe UI"') + author.length * 1.1 + 4 : 0
  let authorSpace = binding !== 'paperback' && w >= 28 && author && authorW <= along * 0.42 ? authorW : 0
  const titleSpace = () => along - (authorSpace ? authorSpace + 10 : 0)
  const fit = space => Math.min(w * 0.42, 17, space / per100)
  let fs = fit(titleSpace())
  if (fs < 11 && authorSpace) { authorSpace = 0; fs = fit(titleSpace()) }
  let twoLine = false // long titles on thick spines wrap onto two lines, like real books
  if (fs < 12 && w >= 38) {
    const fs2 = Math.min(17, (w - 8) / 2.3, titleSpace() * 2 * 0.82 / per100)
    if (fs2 > fs + 1) { fs = fs2; twoLine = true }
  }
  fs = Math.max(9, fs)
  const bandAuthor = binding === 'paperback' && author && w >= 26 && authorW <= 30 + (w >= 34 ? 6 : 0) ? author : ''
  const foil = binding === 'leather' || (binding === 'cloth' && (h >>> 3) % 3 === 0)
  const emblem = EMBLEMS[(h >>> 17) % EMBLEMS.length]

  const titleEl = el('span', { class: 's-title' + (twoLine ? ' two-line' : '') + (foil ? ' foil' : ''), text: title })
  const authorEl = authorSpace ? el('span', { class: 's-author' + (foil ? ' foil' : ''), text: author }) : null
  const parts = {
    leather: () => [el('i', { class: 'hub' }), el('i', { class: 'hub' }),
      el('div', { class: 's-text' }, titleEl, authorEl), el('i', { class: 'hub' }), el('i', { class: 'hub' })],
    cloth: () => [el('i', { class: 'rule' }), el('div', { class: 's-text' }, titleEl, authorEl),
      el('span', { class: 'emblem' + (foil ? ' foil' : ''), text: emblem }), el('i', { class: 'rule' })],
    label: () => [el('div', { class: 's-label' }, el('div', { class: 's-text' }, titleEl, authorEl)),
      el('span', { class: 'emblem', text: emblem })],
    paperback: () => [el('div', { class: 'pb-band' }, bandAuthor ? el('span', { text: bandAuthor }) : null),
      el('div', { class: 's-text' }, titleEl), el('span', { class: 'pb-logo' })],
  }[binding]()

  const spine = el('div', { class: `spine bind-${binding}` }, ...parts)
  const book = el('div', {
    class: 'book' + (b.missing ? ' missing' : ''), tabindex: '0', role: 'button',
    'aria-label': `${b.title}${b.author ? ' by ' + b.author : ''}`,
  }, spine,
    inProgress(b) ? el('span', { class: 'bookmark' }) : null,
    f >= FINISHED ? el('span', { class: 'done-mark', text: '✦' }) : null)
  book.style.setProperty('--w', w + 'px')
  book.style.setProperty('--h', height + 'px')
  book.style.setProperty('--fs', fs.toFixed(1) + 'px')
  book.style.setProperty('--tilt', ((h >>> 7) % 5 - 2) * 0.6 + 'deg') // bookmarks never sit perfectly straight
  setSpineColor(book, color)
  shelfGeom.set(book, { w, h: height, hash: h })
  bindBookActions(book, b, hideShelfTip)
  book.onmouseenter = book.onfocus = () => showShelfTip(b, book)
  book.onmouseleave = book.onblur = hideShelfTip
  // older library entries: derive the binding color from the cover once and remember it;
  // re-renders while it runs share the same derivation instead of starting another
  // A cover that can't be read is remembered for the session, so it isn't decoded again at
  // every re-render; at most two covers are decoded at once (an old library's first shelf).
  if (!b.spineColor && b.cover && !spineColorFailed.has(b.cover)) {
    let pending = spineColorPending.get(b.id)
    if (!pending) {
      pending = spineColorSlot(() => spineColorFrom(b.cover)).then(c => {
        spineColorPending.delete(b.id)
        if (c) { b.spineColor = c; api.library.upsert(b.path, { spineColor: c }).catch(e => console.warn('spine color', e)) }
        else spineColorFailed.add(b.cover)
        return c
      })
      spineColorPending.set(b.id, pending)
    }
    pending.then(c => { if (c) setSpineColor(book, c) })
  }
  return book
}
function setSpineColor(book, color) {
  const [hue, sat, light] = hslParts(color)
  book.style.setProperty('--c', color)
  book.style.setProperty('--ink', light >= 46 ? '#231a12' : '#f4ead6')
  // paperbacks: a contrasting band in a lighter or darker shade of the same hue
  const l2 = light < 40 ? Math.min(82, light + 38) : Math.max(14, light - 26)
  book.style.setProperty('--c2', `hsl(${(hue + 18) % 360} ${Math.min(70, sat + 10)}% ${l2}%)`)
  book.style.setProperty('--ink2', l2 >= 50 ? '#1f1812' : '#f6eedd')
}

export function renderShelf(books) {
  if (!shelfTexturesMade) { makeShelfTextures(); shelfTexturesMade = true }
  const grid = $('#lib-grid')
  const inner = el('div', { class: 'bc-inner' })
  grid.append(el('div', { class: 'bookcase' },
    el('div', { class: 'bc-crown' }),
    el('div', { class: 'bc-body' }, el('div', { class: 'bc-post' }), inner, el('div', { class: 'bc-post' })),
    el('div', { class: 'bc-plinth' })))
  const avail = inner.clientWidth - 28 - 12
  const GAP = 3
  const geom = b => shelfGeom.get(b)
  const rows = [[]]
  let used = 0
  for (const book of books.map(spineEl)) {
    const w = geom(book).w + GAP
    if (used + w > avail && rows.at(-1).length) { rows.push([]); used = 0 }
    rows.at(-1).push(book)
    used += w
  }
  rows.forEach((row, r) => {
    const isLast = r === rows.length - 1
    let free = avail - row.reduce((s, b) => s + geom(b).w + GAP, 0)
    const items = [...row]
    // the last shelf gets a little pile of books lying flat when there's room
    if (isLast && row.length >= 5 && free > 270) {
      const pile = []
      let thick = 0
      while (pile.length < 3 && items.length > 3 && thick + geom(items.at(-1)).w <= 150) {
        const b = items.pop()
        thick += geom(b).w
        pile.unshift(b)
      }
      if (pile.length >= 2) {
        const len = Math.max(...pile.map(b => geom(b).h))
        for (const b of pile) {
          b.classList.add('flat')
          b.style.setProperty('--shift', ((geom(b).hash >>> 9) % 13 - 6) + 'px')
        }
        free += thick + pile.length * GAP - (len + 18)
        items.push(el('div', { class: 'pile' }, ...pile.reverse()))
      } else items.push(...pile)
    }
    // a book leaning against its neighbours where a shelf isn't full
    const lastBook = items.findLast(x => x.classList.contains('book'))
    if (lastBook && items.length > 2 && free > 70) {
      const deg = 3 + (geom(lastBook).hash >>> 13) % 6
      const gap = Math.ceil(geom(lastBook).h * Math.sin(deg * Math.PI / 180)) + 2
      if (free > gap + 30) {
        lastBook.classList.add('leaning')
        lastBook.style.setProperty('--lean', `-${deg}deg`)
        lastBook.style.setProperty('--lean-gap', gap + 'px')
        free -= gap
      }
    }
    // and a brass bookend holding the last shelf together
    if (isLast && free > 60) items.push(el('div', { class: 'bookend', 'aria-hidden': 'true' }))
    inner.append(el('div', { class: 'shelf' },
      el('div', { class: 'shelf-books' }, ...items),
      el('div', { class: 'board' })))
  })
}

function showShelfTip(b, s) {
  const tip = $('#shelf-tip')
  const img = tip.querySelector('img')
  if (b.cover) img.src = b.cover; else img.removeAttribute('src')
  tip.querySelector('.t-title').textContent = b.title
  tip.querySelector('.t-author').textContent = b.author || b.format || ''
  const f = b.fraction ?? 0
  tip.querySelector('.t-progress').textContent = b.missing ? 'File not found'
    : f >= FINISHED ? 'Finished' : !b.lastOpened ? 'Not started' : `${pct.format(f)} read${b.chapter ? ' · ' + b.chapter : ''}`
  tip.hidden = false
  const r = s.getBoundingClientRect()
  const { width, height } = tip.getBoundingClientRect()
  let top = r.top - height - 16
  if (top < 72) top = r.bottom + 10
  tip.style.left = Math.max(8, Math.min(r.left + r.width / 2 - width / 2, innerWidth - width - 8)) + 'px'
  tip.style.top = top + 'px'
}
export function hideShelfTip() { $('#shelf-tip').hidden = true }
$('#library').addEventListener('scroll', hideShelfTip, { passive: true })
