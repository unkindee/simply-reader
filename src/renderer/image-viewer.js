// The picture viewer for images inside books (hookBookImages attaches it to each section).
import { $, toast } from './util.js'
import { anyOverlayOpen, hidePopovers, suppressClick, view } from './app.js'

// ----- image viewer: click a picture in a book (a map, diagram, illustration) to see it
// full screen. Wheel, +/− or double-click zoom; drag to pan; Esc or a click outside closes.
const iv = { s: 1, fit: 1, cap: 2, min: 1, max: 4, x: 0, y: 0, w: 0, h: 0, url: null, drag: null }
const ivStage = $('#iv-stage'), ivImg = $('#iv-img')

// the picture under a click, or null for small ornaments and pictures that are links
function zoomableImage(target) {
  let el = target?.closest?.('img, image, svg')
  if (!el || el.closest('a[href]')) return null
  if (el.localName === 'svg' && el.querySelectorAll('image').length === 1) el = el.querySelector('image')
  const r = el.getBoundingClientRect()
  return r.width >= 64 || r.height >= 64 ? el : null
}
function imageSource(el, doc) {
  const alt = el.getAttribute('alt') || el.closest('svg')?.getAttribute('aria-label') || ''
  const caption = (el.closest('figure')?.querySelector('figcaption')?.textContent ?? '').trim().replace(/\s+/g, ' ')
  if (el.localName === 'img') return { src: el.currentSrc || el.src, caption: caption || alt }
  if (el.localName === 'image') {
    const href = el.getAttribute('href') ?? el.getAttributeNS('http://www.w3.org/1999/xlink', 'href')
    return href ? { src: new URL(href, doc.baseURI).href, caption: caption || alt } : null
  }
  // an inline drawing: copy it into a standalone SVG file sized as it is on the page
  const r = el.getBoundingClientRect()
  const svg = el.cloneNode(true)
  svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  if (!svg.getAttribute('viewBox')) svg.setAttribute('viewBox', `0 0 ${r.width} ${r.height}`)
  svg.setAttribute('width', r.width); svg.setAttribute('height', r.height)
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' }))
  return { src: url, own: true, caption: caption || alt, w: r.width, h: r.height }
}

async function openImageViewer(el, doc) {
  const src = imageSource(el, doc)
  if (!src) return
  hidePopovers()
  const dlg = $('#img-viewer')
  ivImg.removeAttribute('style')
  ivImg.src = src.src
  iv.url = src.own ? src.src : null
  $('#iv-caption').textContent = src.caption
  dlg.showModal()
  dlg.focus()
  try { await ivImg.decode() } catch {
    if (!$('#img-viewer').open) return // closed before the picture was ready: not an error
    if (!ivImg.naturalWidth) { closeImageViewer(); toast("This picture couldn't be shown", 'error'); return }
  }
  const vector = /svg/.test(src.src) || src.own
  const page = el.getBoundingClientRect()
  iv.w = ivImg.naturalWidth || src.w || page.width
  iv.h = ivImg.naturalHeight || src.h || page.height
  const { width: W, height: H } = ivStage.getBoundingClientRect()
  // fit the screen; small raster pictures are enlarged at most 2×, drawings as much as fits
  iv.cap = vector ? 12 : 2
  iv.fit = Math.min((W - 48) / iv.w, (H - 110) / iv.h, iv.cap)
  iv.min = Math.min(iv.fit, 1)
  iv.max = Math.max(iv.fit * 8, vector ? iv.fit * 8 : 4)
  ivFit(false)
}
export function closeImageViewer() {
  const dlg = $('#img-viewer')
  if (dlg.open) dlg.close()
}
$('#img-viewer').addEventListener('close', () => {
  ivImg.removeAttribute('src')
  if (iv.url) URL.revokeObjectURL(iv.url)
  iv.url = null; iv.drag = null
  view?.renderer.focusView?.()
})

function ivRender(animate) {
  ivImg.classList.toggle('anim', !!animate)
  const { width: W, height: H } = ivStage.getBoundingClientRect()
  const cw = iv.w * iv.s, ch = iv.h * iv.s
  // a picture smaller than the screen stays centred; a bigger one can't be dragged off screen
  iv.x = cw <= W ? (W - cw) / 2 : Math.min(0, Math.max(W - cw, iv.x))
  iv.y = ch <= H ? (H - ch) / 2 : Math.min(0, Math.max(H - ch, iv.y))
  ivImg.style.width = cw + 'px'
  ivImg.style.height = ch + 'px'
  ivImg.style.transform = `translate(${iv.x}px, ${iv.y}px)`
  $('#iv-pct').textContent = Math.round(iv.s * 100) + '%'
  ivStage.classList.toggle('zoomed', iv.s > iv.fit * 1.01)
  $('#iv-out').disabled = iv.s <= iv.min * 1.001
  $('#iv-in').disabled = iv.s >= iv.max * 0.999
}
function ivZoomTo(s, cx, cy, animate) {
  const { width: W, height: H } = ivStage.getBoundingClientRect()
  cx ??= W / 2; cy ??= H / 2
  s = Math.min(iv.max, Math.max(iv.min, s))
  iv.x = cx - (cx - iv.x) * (s / iv.s) // keep the point under the cursor in place
  iv.y = cy - (cy - iv.y) * (s / iv.s)
  iv.s = s
  ivRender(animate)
}
function ivFit(animate = true) { iv.s = iv.fit; ivRender(animate) }
const IV_STEP = 1.4

ivStage.addEventListener('wheel', e => {
  e.preventDefault()
  const r = ivStage.getBoundingClientRect()
  const d = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY
  ivZoomTo(iv.s * Math.exp(-d * 0.0022), e.clientX - r.left, e.clientY - r.top)
}, { passive: false })
ivStage.addEventListener('dblclick', e => {
  const r = ivStage.getBoundingClientRect()
  if (iv.s > iv.fit * 1.01) ivFit()
  else ivZoomTo(Math.max(iv.fit * 2.5, Math.min(1, iv.max)), e.clientX - r.left, e.clientY - r.top, true)
})
ivStage.addEventListener('pointerdown', e => {
  if (e.button !== 0) return
  iv.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, ox: iv.x, oy: iv.y, moved: false }
  ivStage.setPointerCapture(e.pointerId)
})
ivStage.addEventListener('pointermove', e => {
  const d = iv.drag
  if (!d || d.id !== e.pointerId) return
  if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 4) return
  d.moved = true
  ivStage.classList.add('dragging')
  iv.x = d.ox + e.clientX - d.x
  iv.y = d.oy + e.clientY - d.y
  ivRender(false)
})
ivStage.addEventListener('pointerup', e => {
  const d = iv.drag
  if (!d || d.id !== e.pointerId) return
  iv.drag = null
  ivStage.classList.remove('dragging')
  // a plain click beside the picture closes the viewer
  if (!d.moved && e.target !== ivImg && e.detail < 2) setTimeout(() => { if (!iv.drag) closeImageViewer() }, 0)
})
ivStage.addEventListener('pointercancel', () => { iv.drag = null; ivStage.classList.remove('dragging') })
$('#iv-in').onclick = () => ivZoomTo(iv.s * IV_STEP, undefined, undefined, true)
$('#iv-out').onclick = () => ivZoomTo(iv.s / IV_STEP, undefined, undefined, true)
$('#iv-pct').onclick = () => ivFit()
$('#iv-close').onclick = closeImageViewer
$('#img-viewer').addEventListener('keydown', e => {
  e.stopPropagation() // the book underneath shouldn't turn pages
  const k = e.key, pan = 80
  if (k === '+' || k === '=') ivZoomTo(iv.s * IV_STEP, undefined, undefined, true)
  else if (k === '-' || k === '_') ivZoomTo(iv.s / IV_STEP, undefined, undefined, true)
  else if (k === '0') ivFit()
  else if (k === 'ArrowLeft') { iv.x += pan; ivRender(true) }
  else if (k === 'ArrowRight') { iv.x -= pan; ivRender(true) }
  else if (k === 'ArrowUp') { iv.y += pan; ivRender(true) }
  else if (k === 'ArrowDown') { iv.y -= pan; ivRender(true) }
  else return
  e.preventDefault()
})
addEventListener('resize', () => {
  if (!$('#img-viewer').open || !iv.w) return
  const atFit = iv.s <= iv.fit * 1.01
  const { width: W, height: H } = ivStage.getBoundingClientRect()
  iv.fit = Math.min((W - 48) / iv.w, (H - 110) / iv.h, iv.cap)
  iv.min = Math.min(iv.fit, 1)
  if (atFit) iv.s = iv.fit
  ivRender(false)
})

export function hookBookImages(doc) {
  doc.addEventListener('pointerover', e => {
    const el = zoomableImage(e.target)
    if (el && !el.style.cursor) el.style.cursor = 'zoom-in'
  })
  // runs before the page-turn click handler; preventDefault stops the page turning
  doc.addEventListener('click', e => {
    if (e.defaultPrevented || e.button !== 0 || suppressClick || anyOverlayOpen()) return
    const sel = doc.getSelection()
    if (sel && !sel.isCollapsed && sel.toString().trim()) return
    const el = zoomableImage(e.target)
    if (!el) return
    e.preventDefault()
    openImageViewer(el, doc)
  })
}
