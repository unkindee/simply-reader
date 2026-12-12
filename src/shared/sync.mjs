// Sync between devices through the user's Dropbox (an app folder). Shared by the desktop main
// process (src/main.js, through require()) and the Android adapter (mobile/web/api.js). Plain
// ESM: no Node, no DOM; the platform passes in its HTTP call and its library (the "host").
//
// Dropbox holds, under /v1:
//   devices/<deviceId>.json  each device's whole view of the library; only that device writes it
//   books/<sha256><ext>      the book files, named by content
//   covers/<sha256>-<t>.jpg  covers the user chose (a book's own cover is made from the book)
// Books are matched across devices by the SHA-256 of their file (ids come from local paths).
//
// Every synced value carries a change record: when it changed (at), on which device (by), and
// either pri (made on a main device) or base (the newest main-device file the device that made
// it had merged). The newest change wins, except that a main device wins a conflict: a change
// made on another device that hadn't seen the main device's change loses to it (see pickRec).

export const SYNC_FORMAT = 1
export const DROPBOX_APP_KEY = '' // not in the code: each device keeps the key the user pasted (sync.json appKey)
const ROOT = '/v1'
const DEVICES = `${ROOT}/devices`, BOOKS = `${ROOT}/books`, COVERS = `${ROOT}/covers`
const CHUNK = 8 * 1024 * 1024 // upload piece: one request each, so no request body is bigger
const PUSH_DELAY = 30e3 // a local change is sent this long after the last one
const PULL_EVERY = 5 * 60e3
// A book or cover that failed waits this long before it's sent again (a file that can't be read,
// a slow link): the syncs meanwhile still send positions and notes, and don't spend the
// connection on it each time. A failure that stops every upload (no connection, a full Dropbox,
// "wait") holds back all of them as long.
const FILE_RETRY = PULL_EVERY

// ---------------------------------------------------------------- change records
export const rec = (ctx, extra) => ({ at: ctx.now, by: ctx.me, ...(ctx.primary ? { pri: 1 } : { base: ctx.base || 0 }), ...extra })
// a value from before sync: it loses to any real change on a main device
const legacyRec = (ctx, at) => ({ at: at || 0, by: ctx.me, ...(ctx.primary ? { pri: 1 } : { base: 0 }) })
const sameRec = (a, b) => !!a && !!b && a.at === b.at && a.by === b.by && !!a.del === !!b.del
const json = v => JSON.stringify(v ?? null)
// a promise or the time limit, whichever comes first (the timer doesn't outlive it)
const settle = (p, ms) => { let t; return Promise.race([p, new Promise(r => { t = setTimeout(r, ms) })]).finally(() => clearTimeout(t)) }
// a short fingerprint of a text (FNV-1a, two lanes): was this exact file already sent?
const textHash = t => { let a = 0x811c9dc5, b = 0x01000193; for (let i = 0; i < t.length; i++) { const c = t.charCodeAt(i); a = Math.imul(a ^ c, 16777619); b = Math.imul(b ^ c, 2246822519) } return (a >>> 0).toString(16) + (b >>> 0).toString(16) + t.length }

// The winning record of one value. Main devices win conflicts: a record made elsewhere beats
// the newest main-device record only if it was made after that device had merged it.
// ahead(x, y), for reading positions: a device's first sync (base 0, it never saw a main-device
// file) keeps a position that's newer than the main device's and further on, so reading done on
// a phone before it was connected isn't sent back. Once the main device took it, its later
// moves are newer and win again.
export function pickRec(cands, ahead) {
  cands = cands.filter(r => r && typeof r.at === 'number')
  if (!cands.length) return null
  const newer = (x, y) => x.at !== y.at ? x.at > y.at
    : !!x.pri !== !!y.pri ? !!x.pri
    : x.by !== y.by ? String(x.by) > String(y.by)
    : json(x.v ?? x.del) > json(y.v ?? y.del)
  const newest = list => list.reduce((a, b) => newer(b, a) ? b : a)
  const mains = cands.filter(r => r.pri)
  if (!mains.length) return newest(cands)
  const P = newest(mains)
  const after = cands.filter(r => !r.pri && r.base > 0 && r.base >= P.at)
  if (after.length) return newest(after)
  const first = ahead ? cands.filter(r => !r.pri && !r.base && r.at > P.at && ahead(r, P)) : []
  return first.length ? newest(first) : P
}
const furtherOn = (x, y) => (x.v?.fraction ?? 0) > (y.v?.fraction ?? 0)

// A position as synced: with the first words of that page (the library's "You stopped in…"),
// only while they belong to it. Older versions ignore the extra field.
const posValue = e => ({ cfi: e.cfi ?? null, fraction: e.fraction ?? 0, chapter: e.chapter ?? null,
  ...(e.excerpt?.text && e.excerpt.cfi === e.cfi ? { excerpt: String(e.excerpt.text).slice(0, 200) } : {}) })

// ---------------------------------------------------------------- local changes
// Called for every library write (desktop library-upsert, the Android adapter's upsert), with
// the entry before and after the write. Records what the user changed; a write that changes
// nothing synced records nothing. data.posAt marks a position the reader moved to (a page
// turn, a jump), not one a new layout or the first display reported.
const noteKey = { a: 'value', b: 'cfi' }
export function stampChanges(prev, next, data, ctx) {
  const s = next.sync = { ...(prev?.sync ?? {}) }
  if (!prev) s.life = rec(ctx)
  const changed = (k, f) => !prev ? f(next) != null && json(f(next)) !== json(f({})) : json(f(prev)) !== json(f(next))
  if (data.posAt) s.pos = rec(ctx, { v: posValue(next) })
  if (changed('custom', e => e.custom)) s.custom = rec(ctx)
  if (changed('coll', e => e.collections ?? [])) s.coll = rec(ctx)
  if (changed('fin', e => e.finishedAt ?? null)) s.fin = rec(ctx)
  if (changed('cover', e => e.customCover ? e.cover ?? null : null)) s.cover = rec(ctx)
  for (const [k, field] of [['a', 'annotations'], ['b', 'bookmarks']]) {
    if (!(field in data)) continue
    const key = noteKey[k]
    const was = new Map((prev?.[field] ?? []).map(x => [x?.[key], x]))
    const now = new Map((next[field] ?? []).map(x => [x?.[key], x]))
    let recs = null
    const put = (id, r) => { (recs ??= { ...(s[k] ?? {}) })[id] = r }
    for (const [id, x] of now) if (typeof id === 'string' && (!was.has(id) || json(was.get(id)) !== json(x))) put(id, rec(ctx))
    for (const id of was.keys()) if (typeof id === 'string' && !now.has(id)) put(id, rec(ctx, { del: 1 }))
    if (recs) s[k] = recs
  }
  return next
}

// ---------------------------------------------------------------- this device's view
const extOf = name => /\.[^./\\]+$/.exec(String(name ?? ''))?.[0]?.toLowerCase() ?? ''
const coverName = (hash, r) => `${hash}-${r.at}.jpg`

// The device file: everything this device knows, with the records that decide merges.
// own.coming: covers chosen elsewhere that are downloading (hash → their record): the entry has
// their record already but no cover yet, and announcing it without the cover would read as
// the cover being taken off
export function deviceView(lib, state, ctx, own) {
  const books = {}
  for (const e of Object.values(lib.books ?? {})) {
    if (!e?.hash || books[e.hash]) continue
    const s = e.sync ?? {}
    const r = (k, at) => s[k] ?? legacyRec(ctx, at)
    const pos = s.pos ?? (e.cfi || e.fraction ? { ...legacyRec(ctx, e.lastOpened), v: posValue(e) } : null)
    const cover = r('cover')
    const coming = own.coming?.get(e.hash)
    const notes = (k, list) => {
      const out = {}
      for (const [id, x] of Object.entries(s[k] ?? {})) if (x?.del) out[id] = x
      for (const x of list ?? []) {
        const id = x?.[noteKey[k]]
        if (typeof id === 'string') out[id] = { ...(s[k]?.[id] && !s[k][id].del ? s[k][id] : legacyRec(ctx, x.created)), v: x }
      }
      return out
    }
    books[e.hash] = {
      name: e.storedName, ext: extOf(e.storedName), size: e.size ?? null,
      meta: { title: e.title ?? null, author: e.author ?? null, format: e.format ?? null, length: e.length ?? null, spineColor: e.spineColor ?? null, added: e.added ?? null },
      life: r('life', e.added),
      pos,
      custom: { ...r('custom'), v: e.custom ?? null },
      coll: { ...r('coll'), v: e.collections ?? [] },
      fin: { ...r('fin'), v: e.finishedAt ?? null },
      cover: { ...cover, v: e.customCover && e.cover ? coverName(e.hash, cover) : sameRec(coming, cover) ? coming.v : null },
      a: notes('a', e.annotations),
      b: notes('b', e.bookmarks),
      lastOpened: e.lastOpened ?? null,
    }
  }
  for (const [hash, x] of Object.entries(state.removed ?? {}))
    if (!books[hash] && x?.life) books[hash] = { name: x.name ?? null, ext: x.ext ?? '', life: x.life }
  const stats = structuredClone(state.others ?? {})
  stats[ctx.me] = own.stats
  return {
    app: 'Simply Reader', format: SYNC_FORMAT, writtenAt: ctx.now,
    device: { id: ctx.me, name: state.deviceName ?? null, platform: ctx.platform, primary: !!ctx.primary },
    books, stats, goals: state.goals ?? null,
  }
}

// ---------------------------------------------------------------- merging device files
const maxStats = (into, s) => {
  for (const [day, d] of Object.entries(s?.days ?? {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !d) continue
    const t = (into.days[day] ??= { ms: 0, pages: 0 })
    t.ms = Math.max(t.ms, Number(d.ms) || 0)
    t.pages = Math.max(t.pages, Number(d.pages) || 0)
  }
  for (const [h, ms] of Object.entries(s?.books ?? {})) if (Number.isFinite(ms)) into.books[h] = Math.max(into.books[h] ?? 0, ms)
  return into
}
export function mergeViews(views) {
  const books = {}, stats = {}, devices = {}
  const goals = []
  for (const v of views) {
    if (!v || v.format !== SYNC_FORMAT) continue
    if (v.device?.id) devices[v.device.id] = { ...v.device, writtenAt: v.writtenAt }
    for (const [dev, s] of Object.entries(v.stats ?? {})) maxStats(stats[dev] ??= { days: {}, books: {} }, s)
    goals.push(v.goals)
    for (const [hash, b] of Object.entries(v.books ?? {})) {
      if (!/^[0-9a-f]{64}$/.test(hash) || !b?.life) continue
      ;(books[hash] ??= []).push({ ...b, dev: v.device?.id })
    }
  }
  const out = {}
  for (const [hash, list] of Object.entries(books)) {
    const life = pickRec(list.map(b => b.life))
    const alive = list.filter(b => b.meta)
    const first = alive[0] ?? list[0]
    const m = { life, name: first.name, ext: first.ext, size: first.size ?? null, del: !!life?.del }
    if (!m.del && alive.length) {
      m.meta = first.meta
      // the same record in several files: the device that made it decides its value (another one
      // may repeat the record without the value, e.g. a cover whose download failed there)
      const authored = (r, get) => { const own = r && alive.find(b => b.dev === r.by); return own && sameRec(get(own), r) ? get(own) : r }
      for (const k of ['pos', 'custom', 'coll', 'fin', 'cover']) m[k] = authored(pickRec(alive.map(b => b[k]), k === 'pos' ? furtherOn : null), b => b[k])
      for (const k of ['a', 'b']) {
        const ids = new Set(alive.flatMap(b => Object.keys(b[k] ?? {})))
        m[k] = {}
        for (const id of ids) m[k][id] = authored(pickRec(alive.map(b => b[k]?.[id])), b => b[k]?.[id])
      }
      m.lastOpened = Math.max(0, ...alive.map(b => b.lastOpened ?? 0)) || null
    }
    out[hash] = m
  }
  return { books: out, stats, devices, goals: pickRec(goals) }
}

// ---------------------------------------------------------------- Dropbox
// http(req) is the platform's request: { url, headers, body (string or bytes), bodyFile
// ({ ref, offset, length }: a piece of a local file), saveTo (a local file ref for the
// response body), timeout } → { status, headers (lower-case names), text }
export const DROPBOX_HOSTS = ['api.dropboxapi.com', 'content.dropboxapi.com', 'notify.dropboxapi.com']
// Dropbox-API-Arg is an HTTP header: JSON with every non-ASCII character escaped
export const headerJSON = o => JSON.stringify(o).replace(/[\u007f-￿]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
export async function pkcePair() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)))
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
  return { verifier, challenge, state: b64url(crypto.getRandomValues(new Uint8Array(16))) }
}
export const validAppKey = k => typeof k === 'string' && /^[a-z0-9]{8,32}$/.test(k.trim())
export const authorizeURL = ({ appKey, challenge, state, redirectUri }) => 'https://www.dropbox.com/oauth2/authorize?' + new URLSearchParams({
  client_id: appKey, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', token_access_type: 'offline',
  ...(redirectUri ? { redirect_uri: redirectUri } : {}), ...(state ? { state } : {}),
})

export class SyncError extends Error {
  constructor(message, { kind = 'error', retryAfter = 0, cause } = {}) { super(message, { cause }); this.kind = kind; this.retryAfter = retryAfter }
}
const friendly = (status, body) => {
  let summary = ''
  try { summary = JSON.parse(body)?.error_summary ?? '' } catch {}
  if (/insufficient_space/.test(summary)) return new SyncError('Your Dropbox is full', { kind: 'full' })
  return new SyncError(`Dropbox: ${summary || `HTTP ${status}`}`, { kind: status === 409 ? 'path' : 'error' })
}

export function dropboxClient({ http, appKey: key, getRefresh, setRefresh }) {
  const appKey = () => typeof key === 'function' ? key() : key // pasted by the user, so it can change
  let access = null, accessUntil = 0
  const token = async force => {
    if (!force && access && Date.now() < accessUntil) return access
    const refresh = await getRefresh()
    if (!refresh) throw new SyncError('Connect Dropbox first', { kind: 'auth' })
    const r = await http({
      url: 'https://api.dropboxapi.com/oauth2/token',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh, client_id: appKey() }).toString(),
    })
    if (r.status === 400 || r.status === 401) throw new SyncError('Dropbox access was turned off. Connect again.', { kind: 'auth' })
    if (r.status !== 200) throw friendly(r.status, r.text)
    const t = JSON.parse(r.text)
    access = t.access_token
    accessUntil = Date.now() + Math.max(60, (t.expires_in ?? 14400) - 300) * 1000
    return access
  }
  // one call, with a fresh token after a 401 and a wait after "too many requests"
  const call = async (req, { auth = true } = {}) => {
    for (let attempt = 0; ; attempt++) {
      const headers = { ...req.headers }
      if (auth) headers.Authorization = 'Bearer ' + await token(attempt > 0 && req._expired)
      const r = await http({ ...req, headers })
      if (r.status === 401 && auth && attempt === 0) { req._expired = true; continue }
      if (r.status === 401) throw new SyncError('Dropbox access was turned off. Connect again.', { kind: 'auth' })
      if ((r.status === 429 || r.status >= 500) && attempt < 2) {
        const wait = Math.min(60, Number(r.headers?.['retry-after']) || 2 ** attempt * 2)
        if (r.status === 429 && wait > 10) throw new SyncError('Dropbox asked to wait', { kind: 'later', retryAfter: wait })
        await new Promise(res => setTimeout(res, wait * 1000))
        continue
      }
      return r
    }
  }
  const rpc = async (route, arg, opts) => {
    const r = await call({ url: `https://api.dropboxapi.com/2/${route}`, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(arg ?? null) }, opts)
    if (r.status !== 200) throw friendly(r.status, r.text)
    return r.text ? JSON.parse(r.text) : null
  }
  const content = (route, arg, extra = {}) => call({ url: `https://content.dropboxapi.com/2/${route}`,
    headers: { 'Dropbox-API-Arg': headerJSON(arg), ...(extra.body != null || extra.bodyFile ? { 'Content-Type': 'application/octet-stream' } : {}) }, ...extra })
  const notFound = r => r.status === 409 && /not_found/.test(r.text ?? '')
  const api = {
    // the code from Dropbox's page (or its redirect) → the refresh token, stored by setRefresh
    async exchange({ code, verifier, redirectUri }) {
      const r = await http({
        url: 'https://api.dropboxapi.com/oauth2/token',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: String(code).trim(), client_id: appKey(), code_verifier: verifier, ...(redirectUri ? { redirect_uri: redirectUri } : {}) }).toString(),
      })
      if (r.status !== 200) {
        let msg = ''
        try { msg = JSON.parse(r.text).error_description ?? '' } catch {}
        throw new SyncError(/code/i.test(msg) || r.status === 400 ? 'That code didn’t work. Get a new one and try again.' : `Dropbox: ${msg || `HTTP ${r.status}`}`)
      }
      const t = JSON.parse(r.text)
      if (!t.refresh_token) throw new SyncError('Dropbox didn’t allow offline access')
      await setRefresh(t.refresh_token)
      access = t.access_token
      accessUntil = Date.now() + Math.max(60, (t.expires_in ?? 14400) - 300) * 1000
      return { accountId: t.account_id ?? null }
    },
    async revoke() { try { await rpc('auth/token/revoke', null) } catch {} access = null },
    forget() { access = null; accessUntil = 0 },
    // every file in a folder (none when it doesn't exist yet), and a cursor for changes
    async list(path) {
      let r = await call({ url: 'https://api.dropboxapi.com/2/files/list_folder', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path, recursive: false, limit: 2000 }) })
      if (notFound(r)) return { entries: [], cursor: null }
      if (r.status !== 200) throw friendly(r.status, r.text)
      let page = JSON.parse(r.text)
      const entries = [...page.entries]
      while (page.has_more) {
        page = await rpc('files/list_folder/continue', { cursor: page.cursor })
        entries.push(...page.entries)
      }
      return { entries, cursor: page.cursor }
    },
    // what changed since a cursor; null when the cursor is no longer valid (list again)
    async changes(cursor) {
      const entries = []
      let page = { cursor, has_more: true }
      while (page.has_more) {
        const r = await call({ url: 'https://api.dropboxapi.com/2/files/list_folder/continue', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cursor: page.cursor }) })
        if (r.status === 409) return null // reset, or the folder was deleted
        if (r.status !== 200) throw friendly(r.status, r.text)
        page = JSON.parse(r.text)
        entries.push(...page.entries)
      }
      return { entries, cursor: page.cursor }
    },
    // waits up to `timeout` s for a change after the cursor (no token needed)
    async longpoll(cursor, timeout = 120) {
      const r = await http({ url: 'https://notify.dropboxapi.com/2/files/list_folder/longpoll', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cursor, timeout }), timeout: (timeout + 90) * 1000 })
      if (r.status !== 200) throw friendly(r.status, r.text)
      return JSON.parse(r.text)
    },
    async readText(path) {
      const r = await content('files/download', { path })
      if (notFound(r)) return null
      if (r.status !== 200) throw friendly(r.status, r.text)
      return r.text
    },
    async download(path, saveTo) {
      const r = await content('files/download', { path }, { saveTo })
      if (notFound(r)) return false
      if (r.status !== 200) throw friendly(r.status, r.text)
      return true
    },
    async writeText(path, text) {
      const r = await content('files/upload', { path, mode: 'overwrite', mute: true, autorename: false }, { body: text })
      if (r.status !== 200) throw friendly(r.status, r.text)
    },
    // a local file, in pieces when it's large (Dropbox takes at most 150 MB in one request);
    // progress is called after each piece (throwing stops the upload)
    async upload(path, ref, size, progress) {
      const commit = { path, mode: 'overwrite', mute: true, autorename: false }
      if (size <= CHUNK) {
        const r = await content('files/upload', commit, { bodyFile: { ref, offset: 0, length: size } })
        if (r.status !== 200) throw friendly(r.status, r.text)
        return
      }
      let r = await content('files/upload_session/start', { close: false }, { bodyFile: { ref, offset: 0, length: CHUNK } })
      if (r.status !== 200) throw friendly(r.status, r.text)
      const session = JSON.parse(r.text).session_id
      let offset = CHUNK
      progress?.(offset / size)
      while (size - offset > CHUNK) {
        r = await content('files/upload_session/append_v2', { cursor: { session_id: session, offset }, close: false }, { bodyFile: { ref, offset, length: CHUNK } })
        if (r.status !== 200) throw friendly(r.status, r.text)
        offset += CHUNK
        progress?.(offset / size)
      }
      r = await content('files/upload_session/finish', { cursor: { session_id: session, offset }, commit }, { bodyFile: { ref, offset, length: size - offset } })
      if (r.status !== 200) throw friendly(r.status, r.text)
    },
    async remove(path) {
      const r = await call({ url: 'https://api.dropboxapi.com/2/files/delete_v2', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }) })
      if (r.status !== 200 && !notFound(r)) throw friendly(r.status, r.text)
    },
    async space() {
      const s = await rpc('users/get_space_usage', null)
      return { used: s.used ?? 0, allocated: s.allocation?.allocated ?? null }
    },
  }
  return api
}

// ---------------------------------------------------------------- the engine
// host: the platform's library and files. See main.js (desktop) and mobile/web/api.js.
//  me(), primary(), platform, now()
//  state() / saveState()                  sync.json: device id and name, token, tombstones…
//  cache() / saveCache()                  the other devices' files, as last downloaded
//  library() / saveLibrary()              the live library ({ books }); entries get hash,
//                                         storedName and size from host.describe
//  describe(entry) → true if it set or changed entry.hash/storedName/size (hash kept on the entry)
//  ownStats()                             this device's stats.json, books keyed by hash
//  bookRef(entry), coverRef(entry)        local file refs for uploads (coverRef: null if none)
//  tempRef(name), dropTemp(tempRef)       a temporary file to download into; deleting one (never throws)
//  placeBook(tempRef, name, hash)         checks the hash, stores the book, returns its path
//  addEntry(path, fields) / removeEntry(entry) / writeCover(entry, tempRef)
//  isOpen(entry), setGoals(goals), emit(event), http
export function createSync(host) {
  const appKey = () => (typeof host.appKey === 'function' ? host.appKey() : host.appKey) || ''
  const client = dropboxClient({ http: host.http, appKey,
    getRefresh: () => host.getRefresh(), setRefresh: t => host.setRefresh(t) })
  let running = null, again = false, pushTimer = null, pullTimer = null, stopped = false
  let busy = '', lastError = null, lastErrorKind = null
  // uploads that failed: key → { at, error, count }; filesPaused holds back all of them
  const failedFiles = new Map()
  let filesPaused = null // { at, until, error }
  let retryTimer = null // a sync when the first of those waits ends
  // The user turned sync off while a sync ran: it stops before writing anything more. Connect
  // and Disconnect each start a new session, so a sync from before (still in a long request when
  // Disconnect stopped waiting for it) never goes on under the next connection: it starts over.
  let session = 0, runSession = 0
  const turnedOff = () => !host.state().connected || runSession !== session
  const stillOn = () => { if (turnedOff()) throw new SyncError('Sync was turned off', { kind: 'off' }) }
  // removals waiting for the user: { id, key, list (hashes), books, devices, approved }
  let held = null, questions = 0
  const asking = () => (held && !held.approved ? held : null)
  const status = () => {
    const st = host.state(), q = asking()
    return {
      connected: !!st.connected, syncing: !!running, busy, error: lastError, errorKind: lastErrorKind,
      lastSync: st.lastSync ?? null, deviceName: st.deviceName ?? null, primary: !!host.primary(), me: host.me(),
      devices: Object.values(st.devices ?? {}).map(d => ({ ...d, me: d.id === host.me() })),
      space: st.space ?? null, appKey: !!appKey(),
      // the question still open, so a window that missed it (reloading) can ask it
      waiting: q ? q.list.length : 0, removalQuestion: q ? { id: q.id, books: q.books, devices: q.devices } : null,
    }
  }
  const emitStatus = () => host.emit({ type: 'status', status: status() })
  const ctx = () => ({ now: host.now(), me: host.me(), primary: !!host.primary(), base: host.state().primarySeen ?? 0, platform: host.platform })

  // This device's file in Dropbox, written when its content changed (force: also when it didn't,
  // to wake the other devices). One write at a time, each built when it starts, so the last one
  // to land is the newest. One that lands after sync was turned off notes nothing: Disconnect
  // cleared these, or a new connection writes its own.
  let viewWrite = Promise.resolve()
  // covers chosen on another device that apply is fetching (hash → record), for deviceView
  const coming = new Map()
  const pushView = force => (viewWrite = viewWrite.catch(() => {}).then(async () => {
    stillOn()
    const st = host.state()
    const view = deviceView(await host.library(), st, ctx(), { stats: host.ownStats(), coming })
    stillOn()
    const body = textHash(JSON.stringify({ ...view, writtenAt: 0 }))
    if (force || body !== st.lastPushed) {
      await client.writeText(`${DEVICES}/${host.me()}.json`, JSON.stringify(view))
      stillOn()
      st.lastPushed = body
    }
    st.lastSync = host.now()
    st.devices = { ...st.devices, [host.me()]: { ...view.device, writtenAt: view.writtenAt } }
  }))

  async function syncOnce() {
    const st = host.state()
    if (!st.connected) return
    const lib = await host.library()
    // every book gets its content hash once (the first sync reads every file)
    busy = 'Checking books…'
    let described = false
    for (const e of Object.values(lib.books)) {
      try { described = await host.describe(e) || described } catch (err) { console.warn('sync: could not read', e.path, err) }
    }
    if (described) await host.saveLibrary()
    busy = ''
    // ----- pull the other devices' files that changed
    const cache = await host.cache()
    let changes = st.cursor ? await client.changes(st.cursor) : null
    if (!changes) {
      changes = await client.list(DEVICES)
      // anything not listed is gone (a device file removed by hand, or with Disconnect)
      const listed = new Set(changes.entries.map(e => e.name))
      for (const id of Object.keys(cache.files)) if (!listed.has(id + '.json')) delete cache.files[id]
    }
    for (const ent of changes.entries) {
      const m = /^([0-9a-f]{16,32})\.json$/.exec(ent.name ?? '')
      if (!m || m[1] === host.me()) continue
      if (ent['.tag'] === 'deleted') { delete cache.files[m[1]]; continue }
      if (ent['.tag'] !== 'file' || cache.revs[m[1]] === ent.rev) continue
      const text = await client.readText(`${DEVICES}/${ent.name}`)
      stillOn()
      try {
        const file = text && JSON.parse(text)
        if (file?.format > SYNC_FORMAT) throw new SyncError('Another device uses a newer Simply Reader. Update Simply Reader on this device.', { kind: 'update' })
        if (file?.app === 'Simply Reader' && file.device?.id === m[1]) { cache.files[m[1]] = file; cache.revs[m[1]] = ent.rev }
      } catch (e) { if (e instanceof SyncError) throw e; console.warn('sync: skipped a damaged device file', ent.name) }
    }
    stillOn()
    st.cursor = changes.cursor
    await host.saveCache()

    // ----- merge, then bring this device up to date
    const own = { stats: host.ownStats() }
    // each book's record as merged: a book kept meanwhile isn't removed (applyRemovals)
    const merging = new Map(Object.values(lib.books).map(e => [e, e.sync?.life]))
    const local = deviceView(lib, st, ctx(), own)
    const others = Object.values(cache.files)
    const merged = mergeViews([local, ...others])
    st.primarySeen = Math.max(st.primarySeen ?? 0, ...others.filter(f => f.device?.primary).map(f => f.writtenAt ?? 0))
    st.devices = merged.devices
    const listing = new Set((await client.list(BOOKS)).entries.map(e => e.name))
    stillOn()
    await apply(merged, lib, listing, merging)
    stillOn()
    const statsOthers = {}
    for (const [dev, s] of Object.entries(merged.stats)) if (dev !== host.me()) statsOthers[dev] = s
    if (json(statsOthers) !== json(st.others)) { st.others = statsOthers; host.emit({ type: 'stats' }) }
    if (merged.goals && !sameRec(merged.goals, st.goals)) {
      st.goals = merged.goals
      if (merged.goals.by !== host.me()) { await host.setGoals(merged.goals.v); host.emit({ type: 'goals' }) }
    }

    // ----- send what this device has. The device file goes first, so positions and notes don't
    // wait behind a long book upload (a slow connection): the other devices download a book only
    // once it's in the folder. What changes during the uploads goes beside them (run()). A device
    // woken by that file may sync before a new book or cover is there, so once one has gone up
    // the file is written again, which wakes them again. A book or cover that couldn't be sent is
    // returned, for run() to report.
    await pushView(false)
    await host.saveState()
    const sent = await uploadFiles(await host.library(), listing)
    // a cover or removal sent stays noted even if what follows fails (the connection lost)
    if (sent.dirty) await host.saveState()
    await pushView(sent.uploaded > 0)
    if (!st.space || host.now() - (st.spaceAt ?? 0) > 3600e3) {
      const space = await client.space().catch(() => st.space ?? null)
      stillOn() // Disconnect cleared it meanwhile, or another account is connected now
      st.space = space
      st.spaceAt = host.now()
    }
    stillOn()
    await host.saveState()
    return sent.error
  }

  // what the merge decided, applied to this device's library
  async function apply(merged, lib, listing, merging) {
    const byHash = new Map()
    for (const e of Object.values(lib.books)) if (e.hash && !byHash.has(e.hash)) byHash.set(e.hash, e)
    const st = host.state()
    const changed = new Set(), moved = [], removals = [], coversDue = []
    let dirty = false
    for (const [hash, m] of Object.entries(merged.books)) {
      const e = byHash.get(hash)
      if (m.del) {
        if (e) removals.push({ e, m, was: merging.get(e) })
        else if (!sameRec(st.removed?.[hash]?.life, m.life)) (st.removed ??= {})[hash] = { life: m.life, name: m.name, ext: m.ext }
        continue
      }
      if (!e) continue // downloaded below
      if (st.removed?.[hash]) delete st.removed[hash] // added again somewhere
      const p = patchEntry(e, m)
      dirty ||= p.dirty
      if (p.visible) changed.add(e.id)
      if (p.moved) moved.push(p.moved)
      if (p.coverDue) { coversDue.push([e, m.cover, p.coverWas]); coming.set(e.hash, m.cover) }
    }
    // The window is told what changed also when a step below fails (a download cut off): it
    // takes the open book's notes again, so its next save of them doesn't delete those that came
    try {
      // covers the user chose on another device. Those not fetched (sync turned off meanwhile, a
      // download that failed) keep their old record, so the next sync fetches them.
      let next = 0
      try {
        // disconnected meanwhile: syncOnce stops after
        for (; next < coversDue.length && !turnedOff(); next++) {
          const [e, r, was] = coversDue[next]
          if (await fetchCover(e, r, was)) changed.add(e.id)
        }
      } finally { for (const [e, r, was] of coversDue.slice(next)) { coming.delete(e.hash); keepCover(e, r, was) } }
      if (dirty) await host.saveLibrary()
      if (!turnedOff()) await applyRemovals(removals, lib)
      // books another device added: downloaded one at a time
      const want = Object.entries(merged.books).filter(([hash, m]) => !m.del && m.meta && !byHash.has(hash) && listing.has(hash + m.ext))
      let n = 0
      for (const [hash, m] of want) {
        if (turnedOff()) break
        busy = `Downloading ${++n} of ${want.length}…`
        emitStatus()
        const tmp = await host.tempRef(hash + m.ext)
        if (!await client.download(`${BOOKS}/${hash}${m.ext}`, tmp)) continue
        if (turnedOff()) { await host.dropTemp(tmp); break } // not added after sync was turned off
        const path = await host.placeBook(tmp, m.name || `Book${m.ext}`, hash)
        if (!path) continue
        const meta = m.meta ?? {}
        const e = await host.addEntry(path, {
          hash, title: meta.title, author: meta.author, format: meta.format, length: meta.length, spineColor: meta.spineColor,
          added: m.life.at, lastOpened: m.lastOpened ?? null, sync: { life: m.life }, annotations: [], bookmarks: [],
        })
        if (!e) continue
        changed.add(e.id)
        if (st.removed?.[hash]) delete st.removed[hash]
        const p = patchEntry(e, m)
        if (p.coverDue) { coming.set(e.hash, m.cover); await fetchCover(e, m.cover, p.coverWas) }
        await host.saveLibrary()
      }
    } finally {
      busy = ''
      if (changed.size || moved.length) host.emit({ type: 'library', changed: [...changed], moved })
    }
  }

  // A cover chosen on another device (r: its record). One not fetched (not there yet, a download
  // that failed) leaves the entry its old record, so the next sync tries again.
  async function fetchCover(e, r, was) {
    let tmp = null, ok = false
    try {
      tmp = await host.tempRef('cover.jpg')
      if (await client.download(`${COVERS}/${r.v}`, tmp)) { await host.writeCover(e, tmp); ok = true }
    } finally {
      coming.delete(e.hash)
      if (!ok) { keepCover(e, r, was); if (tmp) await host.dropTemp(tmp) }
    }
    return ok
  }
  // unless the cover was changed here meanwhile
  function keepCover(e, r, was) {
    if (!sameRec(e.sync?.cover, r)) return
    if (was) e.sync.cover = was; else delete e.sync.cover
  }

  // A merged book's values put into its local entry. dirty: a record changed (save the
  // library); visible: something the window shows changed; moved: the reading position moved;
  // coverDue: a cover chosen elsewhere is to be downloaded.
  function patchEntry(e, m) {
    const s = e.sync = { ...(e.sync ?? {}) }
    const out = { dirty: false, visible: false, moved: null, coverDue: false, coverWas: s.cover ?? null }
    const take = (k, fn) => {
      const r = m[k]
      if (!r || sameRec(r, s[k])) return
      if (!s[k] && r.by === host.me()) return // this device's own value from before sync
      const { v, ...meta } = r
      s[k] = k === 'pos' ? r : meta
      out.dirty = true
      if (fn(v) !== false) out.visible = true
    }
    take('life', () => false)
    take('pos', v => {
      if (!v) return false
      const quote = typeof v.excerpt === 'string' && v.excerpt && v.cfi ? { cfi: v.cfi, text: v.excerpt.slice(0, 200) } : null
      if (v.cfi === e.cfi && v.fraction === e.fraction) {
        // the same page: only its words may be new here (a device on an older version sent none)
        if (quote && e.excerpt?.cfi !== v.cfi) e.excerpt = quote
        return false
      }
      // A position without a place but read some way (a book marked finished on a device that
      // never opened it) keeps the place this device has: only a reset (fraction 0) clears it
      if (v.cfi || !v.fraction) { e.cfi = v.cfi ?? null; e.chapter = v.chapter ?? null }
      e.fraction = v.fraction ?? 0
      if (quote) e.excerpt = quote
      e.lastOpened = Math.max(e.lastOpened ?? 0, m.lastOpened ?? 0) || null
      out.moved = { id: e.id, fraction: e.fraction, chapter: e.chapter, device: host.state().devices?.[m.pos.by]?.name ?? null }
    })
    take('custom', v => {
      if (json(v) === json(e.custom ?? null)) return false
      if (v) { e.custom = v; if (v.title) e.title = v.title; if (v.author) e.author = v.author } else delete e.custom
    })
    take('coll', v => {
      if (json(v ?? []) === json(e.collections ?? [])) return false
      e.collections = v ?? []
    })
    take('fin', v => {
      if ((v ?? null) === (e.finishedAt ?? null)) return false
      if (v) e.finishedAt = v; else delete e.finishedAt
    })
    take('cover', v => {
      if (v) { out.coverDue = true; return false } // downloaded by apply
      if (!e.customCover) return false
      e.customCover = false
      delete e.coverRes // made again from the book (upgradeCovers)
    })
    // the chosen cover never arrived here (a download that failed): fetch it again
    if (!out.coverDue && m.cover?.v && !e.customCover && sameRec(m.cover, s.cover)) out.coverDue = true
    for (const [k, field, key] of [['a', 'annotations', 'value'], ['b', 'bookmarks', 'cfi']]) {
      const recs = { ...(s[k] ?? {}) }
      const list = [...(e[field] ?? [])]
      const index = new Map(list.map((x, i) => [x?.[key], i]))
      let touched = false
      for (const [id, r] of Object.entries(m[k] ?? {})) {
        if (!r || sameRec(r, recs[id])) continue
        if (!recs[id] && r.by === host.me()) continue // this device's own, from before sync
        const { v, ...meta } = r
        recs[id] = meta
        touched = true
        if (r.del) { if (index.has(id)) list[index.get(id)] = null }
        else if (v && typeof v === 'object') {
          const at = index.get(id)
          if (at != null) { if (json(list[at]) !== json(v)) list[at] = v } else list.push(v)
        }
      }
      if (touched) {
        s[k] = recs
        out.dirty = true
        const next = list.filter(Boolean)
        if (field === 'annotations') next.sort((x, y) => (x.fraction ?? 0) - (y.fraction ?? 0))
        if (json(next) !== json(e[field] ?? [])) { e[field] = next; out.visible = true }
      }
    }
    return out
  }

  // Removals made on another device. Many at once (a mistake, or a fault) wait for the user;
  // the open book waits until it's closed.
  async function applyRemovals(removals, lib) {
    const st = host.state()
    // A book whose record changed since the merge stays: the user answered "keep" while this
    // sync ran (the next run merges that answer)
    removals = removals.filter(({ e, was }) => !host.isOpen(e) && e.sync?.life === was)
    // an approval counts for the run after it only, and a question nothing is removed for any
    // more (added back meanwhile) goes away
    const approved = held?.approved ? new Set(held.list) : null
    const open = asking()
    if (!removals.length) { held = null; return }
    // A question still open holds its books back, however few of them are left, until it's
    // answered. Only books it doesn't name ask it again (with them); none of its books left: it
    // goes away and the rest are weighed as usual
    if (open) {
      const asked = new Set(open.list)
      const named = removals.filter(({ e }) => asked.has(e.hash)).length
      if (named === removals.length) return
      if (!named) held = null
    }
    const total = Object.keys(lib.books).length
    const many = removals.length > 5 || (removals.length >= 3 && removals.length > total * 0.2)
    if ((many || asking()) && !approved) {
      const list = removals.map(({ e }) => e.hash), key = [...list].sort().join()
      // Asked once: the syncs that run while it's open (on desktop the dialog holds the window,
      // and the questions would queue up behind it) see the same removals
      if (held?.key === key) return
      held = { id: ++questions, key, list, books: removals.map(({ e }) => e.title ?? e.storedName),
        devices: [...new Set(removals.map(({ m }) => st.devices?.[m.life.by]?.name).filter(Boolean))] }
      host.emit({ type: 'confirm-removal', id: held.id, books: held.books, devices: held.devices })
      return
    }
    held = null
    let removed = 0
    for (const { e, m } of removals) {
      if (approved && !approved.has(e.hash)) continue
      ;(st.removed ??= {})[e.hash] = { life: m.life, name: e.storedName, ext: extOf(e.storedName) }
      await host.removeEntry(e)
      removed++
    }
    if (removed) host.emit({ type: 'library', changed: [], removed })
  }

  // Books this device removed, custom covers and book files other devices don't have yet, in
  // that order; the books smallest first, and those that failed more often after the others, so
  // one that keeps failing (a large book on a slow link) doesn't keep the rest from going.
  // Each one is tried on its own. One that fails for itself (its file can't be read, a name
  // Dropbox refuses) waits FILE_RETRY and the others go on. Any other failure (a timeout, no
  // connection, a full Dropbox, "wait") stops the uploads and holds them all back as long: the
  // device file went before them, so a timeout on one file is reported as that file's ('file');
  // a full Dropbox or "wait" keeps its own kind. Returns the first error (for run() to report),
  // how many files went up, and dirty: the sync state changed (a cover or removal sent).
  const waiting = key => {
    const f = failedFiles.get(key)
    return f && host.now() >= f.at && host.now() - f.at < FILE_RETRY ? f : null // a clock set back doesn't keep it
  }
  async function uploadFiles(lib, listing) {
    const out = { error: null, uploaded: 0, dirty: false }
    if (filesPaused && host.now() >= filesPaused.at && host.now() < filesPaused.until) { out.error = filesPaused.error; return out }
    filesPaused = null
    const attempt = async (key, what, fn, { removing } = {}) => {
      stillOn()
      const failed = waiting(key)
      if (failed) { out.error ??= failed.error; return }
      try {
        await fn()
        failedFiles.delete(key)
      } catch (e) {
        stillOn() // turned off meanwhile (Disconnect also signs out): not this file's failure
        if (e?.kind === 'auth' || e?.kind === 'off') throw e
        console.warn('sync: file not sent', what, e)
        const own = e?.local || e?.kind === 'path'
        const why = e?.local ? 'Its file couldn’t be read' : own ? 'Dropbox refused it'
          : String(e?.message ?? e).replace(/\.?$/, '') || 'Something went wrong'
        const error = e?.kind === 'full' || e?.kind === 'later' ? e
          : new SyncError(`${what} ${removing ? 'wasn’t removed from Dropbox' : 'wasn’t sent'}. ${why}. It’s tried again in a few minutes.`, { kind: 'file', cause: e })
        failedFiles.set(key, { at: host.now(), error, count: (failedFiles.get(key)?.count ?? 0) + 1 })
        out.error ??= error
        if (!own) {
          filesPaused = { at: host.now(), until: host.now() + Math.max(FILE_RETRY, (e?.retryAfter ?? 0) * 1000), error }
          throw STOP
        }
      }
    }
    try { await sendFiles(lib, listing, attempt, out) } catch (e) {
      if (e !== STOP) throw e // turned off, or the sign-in is gone: run() reports it
    } finally { busy = '' }
    return out
  }
  const STOP = Symbol('stop uploads')
  // reading this device's own file: a failure is the file's, not the connection's
  const local = async fn => {
    try { return await fn() } catch (e) { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { local: true }) }
  }
  async function sendFiles(lib, listing, attempt, out) {
    const st = host.state()
    const covers = st.covers ??= {}
    const removals = Object.entries(st.removed ?? {}).filter(([, x]) => x.life?.by === host.me() && !x.gone)
    const coversToSend = []
    for (const e of Object.values(lib.books)) {
      // a cover chosen before sync has no record yet: the one deviceView announces it under
      const r = e.sync?.cover ?? legacyRec(ctx())
      if (!e.hash || !e.customCover || r.by !== host.me()) continue
      const name = coverName(e.hash, r)
      if (covers[e.hash] !== name) coversToSend.push([e, name])
    }
    const key = e => `book:${e.hash}${extOf(e.storedName)}`
    const all = Object.values(lib.books).filter(e => e.hash && e.storedName && !listing.has(e.hash + extOf(e.storedName)) && !e.missing)
    // The failure of a file there's nothing left to send for (a book removed, a cover chosen
    // again, a book another device sent) is forgotten: no sync starts for it (retryLater)
    const due = new Set([...removals.map(([hash]) => `rm:${hash}`), ...coversToSend.map(([, name]) => `cover:${name}`), ...all.map(key)])
    for (const k of failedFiles.keys()) if (!due.has(k)) failedFiles.delete(k)
    for (const [hash, x] of removals) {
      await attempt(`rm:${hash}`, x.name ? `“${x.name}”` : 'A book', async () => {
        await client.remove(`${BOOKS}/${hash}${x.ext ?? ''}`)
        if (covers[hash]) { await client.remove(`${COVERS}/${covers[hash]}`).catch(() => {}); delete covers[hash] }
        x.gone = true
        out.dirty = true
      }, { removing: true })
    }
    for (const [e, name] of coversToSend) {
      await attempt(`cover:${name}`, `The cover of “${e.title ?? e.storedName}”`, async () => {
        const ref = await local(() => host.coverRef(e))
        if (!ref) return
        await client.upload(`${COVERS}/${name}`, ref.ref, ref.size)
        if (covers[e.hash]) await client.remove(`${COVERS}/${covers[e.hash]}`).catch(() => {})
        covers[e.hash] = name
        out.uploaded++
        out.dirty = true
      })
    }
    const fails = e => failedFiles.get(key(e))?.count ?? 0
    all.sort((a, b) => fails(a) - fails(b) || (a.size ?? 0) - (b.size ?? 0))
    // those waiting after a failure aren't counted in "Uploading n of m"
    for (const e of all) if (waiting(key(e))) out.error ??= waiting(key(e)).error
    const todo = all.filter(e => !waiting(key(e)))
    let n = 0
    for (const e of todo) {
      await attempt(key(e), `“${e.title ?? e.storedName}”`, async () => {
        const ref = await local(() => host.bookRef(e))
        if (!ref) return
        busy = `Uploading ${++n} of ${todo.length}…`
        emitStatus()
        // turned off meanwhile: it stops after the piece on its way
        await client.upload(`${BOOKS}/${e.hash}${extOf(e.storedName)}`, ref, e.size, stillOn)
        listing.add(e.hash + extOf(e.storedName))
        out.uploaded++
      })
    }
  }

  async function run() {
    if (running) {
      again = true
      // the sync running may be in a long upload: what changed here (the page just read, a new
      // note) goes now, beside it, and the window hidden or closing doesn't wait for the upload
      pushView(false).catch(() => {})
      return running
    }
    running = (async () => {
      emitStatus()
      try {
        // A book or cover that wasn't sent doesn't end the loop: it waits FILE_RETRY (uploadFiles),
        // so the runs asked for meanwhile (a change, an answered removal question; on desktop this
        // device's own file write wakes the long-poll) go at once without sending it again.
        let unsent = null
        do {
          again = false
          runSession = session
          try { unsent = await syncOnce() } catch (e) {
            // disconnected and connected again while it ran: it starts over on the new connection
            if (turnedOff() && host.state().connected && !stopped) { again = true; continue }
            throw e
          }
        } while (again && !stopped)
        if (turnedOff()) unsent = null // turned off as it ended: nothing to report
        lastError = unsent ? String(unsent.message ?? unsent) : null
        lastErrorKind = unsent ? unsent.kind ?? 'network' : null
      } catch (e) {
        // turned off meanwhile (disconnect() also signs out, so its next request may fail for that)
        if (e?.kind === 'off' || turnedOff()) { lastError = null; lastErrorKind = null; return }
        lastError = String(e?.message ?? e)
        lastErrorKind = e?.kind ?? 'network'
        console.warn('sync failed', e)
        if (e?.kind === 'auth') { host.state().connected = false; await host.saveState().catch(() => {}) }
        // a change made while this sync ran (it failed before sending it) goes soon, not at the
        // next poll; not when Dropbox asked to wait
        else if (again && !stopped && e?.kind !== 'later') engine.changed()
      } finally {
        running = null
        busy = ''
        retryLater()
        emitStatus()
      }
    })()
    return running
  }
  // A book or cover waiting after a failure goes as soon as its wait ends, not at the poll after
  // (polls come every FILE_RETRY too, so one usually comes just before the wait ends)
  function retryLater() {
    clearTimeout(retryTimer)
    retryTimer = null
    if (stopped || !host.state().connected) return
    const now = host.now()
    const ends = [...failedFiles.values()].map(f => f.at + FILE_RETRY)
    if (filesPaused) ends.push(filesPaused.until)
    const next = Math.min(...ends.filter(t => t > now))
    if (!Number.isFinite(next)) return
    retryTimer = setTimeout(() => { retryTimer = null; if (host.state().connected) run() }, Math.min(next - now, FILE_RETRY) + 1000)
    retryTimer.unref?.()
  }

  const engine = {
    status,
    client,
    ctx,
    // a book removed on this device: every device removes it (the entry must have its hash)
    noteRemoved(e) {
      if (!e?.hash) return
      ;(host.state().removed ??= {})[e.hash] = { life: rec(ctx(), { del: 1 }), name: e.storedName ?? null, ext: extOf(e.storedName) }
    },
    // the reading goals changed on this device
    noteGoals(goals) { host.state().goals = { ...rec(ctx()), v: goals } },
    // after a local change: send it in a while (several changes go together)
    changed() {
      if (!host.state().connected) return
      clearTimeout(pushTimer)
      pushTimer = setTimeout(run, PUSH_DELAY)
      pushTimer.unref?.()
    },
    // sync now; resolves when done or after `wait` ms, whichever is first
    now(wait) {
      if (!host.state().connected) return Promise.resolve()
      clearTimeout(pushTimer)
      const p = run()
      return wait ? settle(p, wait) : p
    },
    start() {
      stopped = false
      clearInterval(pullTimer)
      pullTimer = setInterval(() => { if (host.state().connected) run() }, PULL_EVERY)
      pullTimer.unref?.() // Node (tests): never what keeps the process running
      if (host.state().connected) run()
    },
    stop() { stopped = true; clearInterval(pullTimer); clearTimeout(pushTimer); clearTimeout(retryTimer) },
    // The user's answer about removals another device made. `id` names the question answered:
    // an answer to one that was replaced (more books removed meanwhile) or already answered
    // changes nothing. Without an id it answers the question open now.
    async answerRemoval(ok, id) {
      const q = asking()
      if (!q || (id != null && id !== q.id)) return
      if (ok) held = { ...q, approved: true }
      else {
        held = null
        // keep them: this device adds them back for every device
        const lib = await host.library()
        const c = ctx()
        for (const e of Object.values(lib.books)) if (q.list.includes(e.hash)) e.sync = { ...(e.sync ?? {}), life: rec(c) }
        await host.saveLibrary()
      }
      return run()
    },
    async connect({ code, verifier, redirectUri }) {
      await client.exchange({ code, verifier, redirectUri })
      const st = host.state()
      session++ // a sync from before this connection starts over on it (run)
      st.connected = true
      held = null
      failedFiles.clear(); filesPaused = null
      delete st.cursor
      delete st.lastPushed
      await host.saveState()
      run()
    },
    async disconnect({ removeDeviceFile } = {}) {
      const st = host.state(), was = st.connected
      // Off first, and saved before anything else, so a step below that fails doesn't turn sync
      // back on at the next start. If this save fails, nothing has changed: sync stays on.
      st.connected = false
      try {
        try { await host.saveState() } catch (e) { st.connected = was; throw e }
        // A sync still running stops before it writes anything more (turnedOff), and never goes
        // on under a later connection (session); a write already on its way (also the device
        // file written beside an upload, run) gets a moment to land, so the device file removed
        // below stays removed
        session++
        clearTimeout(pushTimer); clearTimeout(retryTimer)
        await settle(Promise.allSettled([running, viewWrite]), 10e3)
        failedFiles.clear(); filesPaused = null
        if (removeDeviceFile) await client.remove(`${DEVICES}/${host.me()}.json`).catch(() => {})
        await client.revoke()
        await host.setRefresh(null)
        held = null // a question still open is asked again after connecting, if it still applies
        for (const k of ['cursor', 'lastPushed', 'lastSync', 'space', 'spaceAt', 'covers', 'others']) delete st[k]
        await host.saveState()
        const cache = await host.cache()
        cache.files = {}; cache.revs = {}
        await host.saveCache()
        host.emit({ type: 'stats' })
      } finally { emitStatus() } // also when a step failed: the window shows what's so
    },
    // waits for a change in Dropbox (desktop: while the app runs)
    async waitForChange(timeout) {
      const st = host.state()
      if (!st.connected || !st.cursor) return false
      const r = await client.longpoll(st.cursor, timeout)
      if (r.backoff) await new Promise(res => setTimeout(res, r.backoff * 1000))
      return !!r.changes
    },
  }
  return engine
}

// stats as the window shows them: this device's own plus every other device's
export function totalStats(own, others, idByHash) {
  const out = { days: structuredClone(own?.days ?? {}), books: { ...(own?.books ?? {}) } }
  for (const s of Object.values(others ?? {})) {
    for (const [day, d] of Object.entries(s.days ?? {})) {
      const t = (out.days[day] ??= { ms: 0, pages: 0 })
      t.ms += d.ms ?? 0; t.pages += d.pages ?? 0
    }
    for (const [hash, ms] of Object.entries(s.books ?? {})) {
      const id = idByHash.get(hash)
      if (id) out.books[id] = (out.books[id] ?? 0) + ms
    }
  }
  return out
}
// this device's stats with books keyed by hash, for its device file
export function ownStatsByHash(stats, lib) {
  const books = {}
  for (const [id, ms] of Object.entries(stats?.books ?? {})) {
    const h = lib.books?.[id]?.hash
    if (h) books[h] = (books[h] ?? 0) + ms
  }
  return { days: stats?.days ?? {}, books }
}
