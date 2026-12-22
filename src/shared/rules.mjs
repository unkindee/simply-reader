// Library rules shared by the desktop main process (src/main.js, through require()) and the
// Android adapter (mobile/web/api.js, through import). Plain ESM: no Node, no DOM.

export const SUPPORTED_EXTS = ['.epub', '.mobi', '.azw3', '.azw', '.kf8', '.prc', '.fb2', '.fbz', '.cbz', '.pdf']

// The extension of a file name, the way Node's path.extname sees it: from the last dot, unless
// that dot starts the name (".epub" has none) or the name is "..".
export const extname = name => {
  const base = String(name).split(/[/\\]/).pop()
  const i = base.lastIndexOf('.')
  if (i <= 0 || base === '..') return ''
  return base.slice(i)
}
export const isSupportedName = name => SUPPORTED_EXTS.includes(extname(name).toLowerCase())

// Every key the window may write to a library entry; anything else is dropped
export const LIBRARY_FIELDS = ['title', 'author', 'custom', 'customCover', 'collections', 'finishedAt', 'cover', 'coverRes',
  'originalPath', 'cfi', 'fraction', 'lastOpened', 'annotations', 'bookmarks', 'chapter', 'format', 'length', 'spineColor',
  'pagination', 'prefs', 'info', 'excerpt']

// reading goals: minutes a day and books a year (null = no goal)
const goalNum = (v, max) => Number.isInteger(v) && v >= 1 && v <= max ? v : null
// A cover the user chose is replaced only by a save that also says whether the cover is custom
// (Edit details). The book's own cover, made in the background, never overwrites it.
export const withoutStaleCover = (prev, data) => {
  if (!prev?.customCover || !('cover' in data) || 'customCover' in data) return data
  const { cover, coverRes, ...rest } = data
  return rest
}

// Lists of notes changed on two sides since `base`: what `mine` added, edited or deleted, put
// onto `theirs` (one edited on both sides keeps mine). key: the field that names a note.
export function mergeLists(base, mine, theirs, key) {
  const list = x => (x ?? []).filter(Boolean), by = x => new Map(list(x).map(n => [n[key], n]))
  const was = by(base), own = by(mine), now = by(theirs)
  // whatever order their fields are in
  const text = n => JSON.stringify(Object.entries(n).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : 1))
  const same = (a, b) => text(a) === text(b)
  return [
    ...list(mine).flatMap(n => !was.has(n[key]) || !same(was.get(n[key]), n) ? [n]
      : now.has(n[key]) ? [now.get(n[key])] : []), // not touched here: as it is there (edited, or gone)
    ...list(theirs).filter(n => !own.has(n[key]) && !was.has(n[key])), // new there
  ]
}
// where a book was left, to compare (one marked as finished keeps its place in the book)
export const placeOf = e => JSON.stringify([e?.cfi ?? null, e?.fraction ?? 0])
// A save from the window for the open book, made over what the window last had from here, though
// sync may have put another device's changes into the entry since (the window hears of them a
// moment later). Only what the reader did goes in:
//  posFrom    the place (placeOf) the window knew the book by: a new layout of the page shown
//             (not a move of the reader's, posAt) doesn't replace one read on another device since
//  notesFrom  the highlights and bookmarks the reader's changes were made to
export function ontoLatest(prev, data) {
  const { posFrom, notesFrom, ...out } = data
  if (posFrom && !data.posAt && placeOf(prev) !== posFrom)
    for (const k of ['cfi', 'fraction', 'chapter', 'excerpt', 'finishedAt']) delete out[k]
  if (notesFrom && out.annotations) {
    const list = mergeLists(notesFrom.annotations, out.annotations, prev.annotations, 'value')
    const has = new Set(out.annotations.map(x => x?.value))
    // in reading order again, if another device's came in
    out.annotations = list.some(x => !has.has(x?.value)) ? list.sort((x, y) => (x.fraction ?? 0) - (y.fraction ?? 0)) : list
  }
  if (notesFrom && out.bookmarks) out.bookmarks = mergeLists(notesFrom.bookmarks, out.bookmarks, prev.bookmarks, 'cfi')
  return out
}

export const cleanGoals = g => ({ dailyMinutes: goalNum(g?.dailyMinutes, 1440), yearBooks: goalNum(g?.yearBooks, 1000) })

// One stats.add call, clamped (at most 6 hours and 10,000 pages); null when there's nothing to add
export function cleanStatsAdd(add) {
  const day = String(add?.day ?? '')
  const ms = Math.max(0, Math.min(Number(add?.ms) || 0, 6 * 3600e3))
  const pages = Math.max(0, Math.min(Math.round(Number(add?.pages) || 0), 10000))
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || (!ms && !pages)) return null
  const bookId = typeof add.bookId === 'string' && /^[0-9a-f]{16}$/.test(add.bookId) ? add.bookId : null
  return { day, ms, pages, bookId }
}
export function applyStatsAdd(stats, add) {
  const a = cleanStatsAdd(add)
  if (!a) return false
  const d = (stats.days[a.day] ??= { ms: 0, pages: 0 })
  d.ms += a.ms
  d.pages += a.pages
  if (a.bookId) stats.books[a.bookId] = (stats.books[a.bookId] ?? 0) + a.ms
  return true
}

// A book's file name inside a backup, chosen so the backup restores on any system: Windows
// forbids <>:"/\|?* and control characters, and device names such as CON or NUL, which
// Linux allows. Names that come from Windows never contain these, so they don't change.
export const portableName = name => {
  const ext = extname(name)
  let stem = name.slice(0, name.length - ext.length).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
  if (!stem || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i.test(stem)) stem = '_' + stem
  return stem + ext
}
export const numbered = (name, n) => { const ext = extname(name); return `${name.slice(0, name.length - ext.length)} (${n})${ext}` }
// Android and Linux allow 255 bytes per file name, and a long Cyrillic or Chinese title is
// more than that well before 255 characters. Shortened by UTF-8 bytes on whole characters,
// keeping the extension, with room for " (2)" and ".part".
export function fitName(name, maxBytes = 200) {
  const enc = new TextEncoder()
  if (enc.encode(name).length <= maxBytes) return name
  const ext = extname(name)
  let budget = maxBytes - enc.encode(ext).length, stem = ''
  for (const ch of name.slice(0, name.length - ext.length)) { // by code point: an emoji stays whole
    budget -= enc.encode(ch).length
    if (budget < 0) break
    stem += ch
  }
  return (stem.trim() || 'Book') + ext
}
// a backup's book entry is one plain file name, never a path
export const isPlainName = n => typeof n === 'string' && n !== '' && n !== '.' && n !== '..' && !/[/\\\x00]/.test(n)

const pad2 = n => String(n).padStart(2, '0')
export const ymd = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
export const ymdhm = (d = new Date()) => `${ymd(d)} ${pad2(d.getHours())}.${pad2(d.getMinutes())}`

// ---------- look-ups and book details (the network calls themselves are platform-specific)
// New versions: the latest release on GitHub, read from its public API (no account, nothing sent
// but the request). Only a release page of this repository is ever offered as the link.
export const RELEASES_URL = 'https://api.github.com/repos/unkindee/simply-reader/releases/latest'
export function latestRelease(j) {
  const version = /^v?(\d+\.\d+\.\d+)$/.exec(String(j?.tag_name ?? ''))?.[1]
  if (!version || j.draft || j.prerelease) return null
  return { version, url: `https://github.com/unkindee/simply-reader/releases/tag/v${version}` }
}

export const lookupTerm = t => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
export const definitionURL = word => `https://en.wiktionary.org/api/rest_v1/page/definition/${encodeURIComponent(word)}?redirect=true`
export const wikipediaURL = (title, lang) => {
  lang = /^[a-z]{2,3}$/.test(lang) ? lang : 'en'
  return `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}?redirect=true`
}
// cover images for the results: only from the two services below
export const coverURLAllowed = url => {
  const u = new URL(String(url))
  return u.protocol === 'https:' && /^(is\d+-ssl\.mzstatic\.com|covers\.openlibrary\.org)$/.test(u.hostname)
}

// Book details search (Edit details → Find online). Apple Books has large, clean covers;
// Open Library adds other editions and older books. fetchJSON(url) returns the parsed JSON,
// or null for a 404, and throws for other failures.
const enc = encodeURIComponent
const appleArt = (url, size) => url?.replace(/\/\d+x\d+bb\.(jpg|png)$/, `/${size}bb.jpg`) ?? null
const fromApple = r => ({
  source: 'Apple Books', title: r.trackName, author: r.artistName, year: r.releaseDate?.slice(0, 4),
  thumb: appleArt(r.artworkUrl100, '300x300'), cover: appleArt(r.artworkUrl100, '1600x1600'),
})
const OL_FIELDS = 'key,title,author_name,cover_i,first_publish_year'
const fromOpenLibrary = d => ({
  source: 'Open Library', title: d.title, author: d.author_name?.slice(0, 2).join(', '), year: d.first_publish_year,
  thumb: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg?default=false` : null,
  cover: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-L.jpg?default=false` : null,
})
const normText = t => String(t ?? '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
export async function searchBookInfo(opts = {}, fetchJSON) {
  const title = lookupTerm(opts.title), author = lookupTerm(opts.author)
  const query = lookupTerm(opts.query) || `${title} ${author}`.trim()
  if (!query) return []
  const tasks = [
    fetchJSON(`https://itunes.apple.com/search?media=ebook&entity=ebook&limit=15&term=${enc(query)}`)
      .then(r => (r?.results ?? []).map(fromApple)),
    fetchJSON(`https://openlibrary.org/search.json?q=${enc(query)}&limit=12&fields=${OL_FIELDS}`)
      .then(r => (r?.docs ?? []).map(fromOpenLibrary)),
  ]
  if (title && author) tasks.push(
    fetchJSON(`https://openlibrary.org/search.json?title=${enc(title)}&author=${enc(author)}&limit=8&fields=${OL_FIELDS}`)
      .then(r => (r?.docs ?? []).map(fromOpenLibrary)))
  const settled = await Promise.allSettled(tasks)
  if (settled.every(s => s.status === 'rejected')) throw new Error('offline')
  // best matches first: how many of the searched words appear in the title and author
  const words = normText(query).split(' ').filter(w => w.length > 1)
  const seen = new Set()
  return settled.flatMap(s => s.status === 'fulfilled' ? s.value : [])
    .filter(r => r.title)
    .map((r, i) => {
      const text = normText(`${r.title} ${r.author ?? ''}`)
      return { ...r, score: words.filter(w => text.includes(w)).length + (r.cover ? 0.5 : 0), order: i }
    })
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .filter(r => {
      const k = `${normText(r.title)}|${normText(r.author)}|${r.cover ?? ''}`
      return !seen.has(k) && seen.add(k)
    })
    .slice(0, 24)
    .map(({ score, order, ...r }) => r)
}
