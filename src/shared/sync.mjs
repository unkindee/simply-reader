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
// made on another device that hadn't seen the main device's change loses to it (see pickRec). A
// reading position that's newer and further on is kept all the same (furtherOn).

export const SYNC_FORMAT = 1
export const DROPBOX_APP_KEY = '' // not in the code: each device keeps the key the user pasted (sync.json appKey)
const ROOT = '/v1'
const DEVICES = `${ROOT}/devices`, BOOKS = `${ROOT}/books`, COVERS = `${ROOT}/covers`
const CHUNK = 8 * 1024 * 1024 // upload piece: one request each, so no request body is bigger
const PUSH_DELAY = 30e3 // a local change is sent this long after the last one
const PULL_EVERY = 5 * 60e3
// A book or cover that failed waits this long before it's sent or fetched again (a file that
// can't be read, a slow link): the syncs meanwhile still pass on positions and notes, and don't
// spend the connection on it each time. A failure that stops them all (no connection, a full
// Dropbox, "wait") holds back every file as long.
const FILE_RETRY = PULL_EVERY
const BETWEEN_FILES = 60e3 // a sync asked for while files go up or down runs between two of them, at most this often
const TELL_EVERY = 15e3 // books coming down appear in the library in batches, this often
const DAY = 86400e3

// ---------------------------------------------------------------- change records
// was: the record the change replaces. The change is newer than it even with this device's clock
// behind the one that made it (at), and made after seeing it whatever main-device files were
// merged here (base): on a device that joined after the main one left, say, or a computer that
// isn't a main device any more. ctx.base counts only up to now: a main device whose clock was once
// far ahead would otherwise make every later change here win over its own.
export const rec = (ctx, extra, was) => ({ at: Math.max(ctx.now, (was?.at ?? 0) + 1), by: ctx.me,
  ...(ctx.primary ? { pri: 1 } : { base: Math.max(Math.min(ctx.base || 0, ctx.now), (was?.pri ? was.at : was?.base) || 0) }), ...extra })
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
// ahead(x, y): what's newer than that and still kept, though made without seeing it. Once the main
// device took it, its later changes are newer and win again.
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
  const best = after.length ? newest(after) : P
  const kept = ahead ? cands.filter(r => !r.pri && r.at > best.at && ahead(r, best)) : []
  return kept.length ? newest(kept) : best
}
// A reading position that's newer and further on is kept, also against a main device's: what was
// read offline, by a tablet that missed the computer's last page or a phone that wasn't connected
// yet, isn't sent back
export const furtherOn = (x, y) => (x.v?.fraction ?? 0) > (y.v?.fraction ?? 0)
// A book added after it was removed stays, also when its device hadn't heard of the removal
export const addedAgain = (x, y) => !x.del && !!y.del
// A value from before sync with nothing in it was never set: it doesn't compete with one that
// was, so a device that joins keeps its collections, finished dates, titles and covers where the
// main device has none. (An emptied list or a cover taken off has a record: a change like any other.)
const neverSet = r => !!r && !r.at && (r.v == null || (Array.isArray(r.v) && !r.v.length))
const wereSet = list => { const set = list.filter(r => r && !neverSet(r)); return set.length ? set : list }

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
  if (data.posAt) s.pos = rec(ctx, { v: posValue(next) }, s.pos)
  if (changed('custom', e => e.custom)) s.custom = rec(ctx, null, s.custom)
  if (changed('coll', e => e.collections ?? [])) s.coll = rec(ctx, null, s.coll)
  if (changed('fin', e => e.finishedAt ?? null)) s.fin = rec(ctx, null, s.fin)
  if (changed('cover', e => e.customCover ? e.cover ?? null : null)) s.cover = rec(ctx, null, s.cover)
  for (const [k, field] of [['a', 'annotations'], ['b', 'bookmarks']]) {
    if (!(field in data)) continue
    const key = noteKey[k]
    const was = new Map((prev?.[field] ?? []).map(x => [x?.[key], x]))
    const now = new Map((next[field] ?? []).map(x => [x?.[key], x]))
    let recs = null
    const put = (id, extra) => { recs ??= { ...(s[k] ?? {}) }; recs[id] = rec(ctx, extra, recs[id]) }
    for (const [id, x] of now) if (typeof id === 'string' && (!was.has(id) || json(was.get(id)) !== json(x))) put(id)
    for (const id of was.keys()) if (typeof id === 'string' && !now.has(id)) put(id, { del: 1 })
    if (recs) s[k] = recs
  }
  return next
}

// ---------------------------------------------------------------- this device's view
const extOf = name => /\.[^./\\]+$/.exec(String(name ?? ''))?.[0]?.toLowerCase() ?? ''
const coverName = (hash, r) => `${hash}-${r.at}.jpg`

// own: this device's stats and goals. Goals that aren't those of their record were put there by a
// restore (or set before sync existed): like other values without one, they lose to a real change
const sameGoals = (a, b) => ['dailyMinutes', 'yearBooks'].every(k => (a?.[k] ?? null) === (b?.[k] ?? null))
const ownGoals = (rec, goals, ctx) => rec && sameGoals(rec.v, goals) ? rec
  : sameGoals(goals, null) ? null : { ...legacyRec(ctx), v: goals }

// The device file: everything this device knows, with the records that decide merges
export function deviceView(lib, state, ctx, own) {
  const books = {}
  for (const e of Object.values(lib.books ?? {})) {
    if (!e?.hash || books[e.hash]) continue
    const s = e.sync ?? {}
    const r = (k, at) => s[k] ?? legacyRec(ctx, at)
    const pos = s.pos ?? (e.cfi || e.fraction ? { ...legacyRec(ctx, e.lastOpened), v: posValue(e) } : null)
    const cover = r('cover')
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
      cover: { ...cover, v: e.customCover && e.cover ? coverName(e.hash, cover) : null },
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
    books, stats, goals: ownGoals(state.goals, own.goals, ctx),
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
  let mainSeen = 0 // the newest change made on a main device in all of them
  const seen = r => { if (r?.pri && r.at > mainSeen) mainSeen = r.at }
  for (const v of views) {
    if (!v || v.format !== SYNC_FORMAT) continue
    if (v.device?.id) devices[v.device.id] = { ...v.device, writtenAt: v.writtenAt }
    for (const [dev, s] of Object.entries(v.stats ?? {})) maxStats(stats[dev] ??= { days: {}, books: {} }, s)
    goals.push(v.goals)
    seen(v.goals)
    for (const [hash, b] of Object.entries(v.books ?? {})) {
      if (!/^[0-9a-f]{64}$/.test(hash) || !b?.life) continue
      for (const k of ['life', 'pos', 'custom', 'coll', 'fin', 'cover']) seen(b[k])
      for (const k of ['a', 'b']) for (const r of Object.values(b[k] ?? {})) seen(r)
      ;(books[hash] ??= []).push({ ...b, dev: v.device?.id })
    }
  }
  const out = {}
  for (const [hash, list] of Object.entries(books)) {
    const life = pickRec(list.map(b => b.life), addedAgain)
    const alive = list.filter(b => b.meta)
    const first = alive[0] ?? list[0]
    const m = { life, name: first.name, ext: first.ext, size: first.size ?? null, del: !!life?.del }
    if (!m.del && alive.length) {
      m.meta = first.meta
      // the same record in several files: the device that made it decides its value (another one
      // may repeat the record without the value, e.g. a cover whose download failed there)
      const authored = (r, get) => { const own = r && alive.find(b => b.dev === r.by); return own && sameRec(get(own), r) ? get(own) : r }
      m.pos = authored(pickRec(alive.map(b => b.pos), furtherOn), b => b.pos)
      for (const k of ['custom', 'coll', 'fin', 'cover']) m[k] = authored(pickRec(wereSet(alive.map(b => b[k]))), b => b[k])
      for (const k of ['a', 'b']) {
        const ids = new Set(alive.flatMap(b => Object.keys(b[k] ?? {})))
        m[k] = {}
        for (const id of ids) m[k][id] = authored(pickRec(alive.map(b => b[k]?.[id])), b => b[k]?.[id])
      }
      m.lastOpened = Math.max(0, ...alive.map(b => b.lastOpened ?? 0)) || null
    }
    out[hash] = m
  }
  return { books: out, stats, devices, goals: pickRec(goals), mainSeen }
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
  // one call, with a fresh token after a 401 (a second one: the sign-in is gone) and a wait after
  // "too many requests" or a server error
  const call = async (req, { auth = true } = {}) => {
    for (let attempt = 0; ; attempt++) {
      const headers = { ...req.headers }
      if (auth) headers.Authorization = 'Bearer ' + await token(attempt > 0 && req._expired)
      const r = await http({ ...req, headers })
      if (r.status === 401 && auth && !req._expired) { req._expired = true; continue }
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
    // A local file, in pieces when it's large (Dropbox takes at most 150 MB in one request).
    // progress({ id, offset }) is awaited after each piece (throwing stops the upload); given
    // back as `from`, an upload that was cut off goes on from there.
    async upload(path, ref, size, { from, progress } = {}) {
      const commit = { path, mode: 'overwrite', mute: true, autorename: false }
      const piece = offset => ({ bodyFile: { ref, offset, length: Math.min(CHUNK, size - offset) } })
      if (size <= CHUNK) {
        const r = await content('files/upload', commit, piece(0))
        if (r.status !== 200) throw friendly(r.status, r.text)
        return
      }
      let part = from?.id && from.offset <= size ? { ...from } : null
      for (let mended = 0; ;) {
        if (!part) {
          const r = await content('files/upload_session/start', { close: false }, piece(0))
          if (r.status !== 200) throw friendly(r.status, r.text)
          part = { id: JSON.parse(r.text).session_id, offset: CHUNK }
          await progress?.({ ...part })
        }
        const cursor = { session_id: part.id, offset: part.offset }, last = size - part.offset <= CHUNK
        const r = last ? await content('files/upload_session/finish', { cursor, commit }, piece(part.offset))
          : await content('files/upload_session/append_v2', { cursor, close: false }, piece(part.offset))
        if (r.status === 200) {
          if (last) return
          part.offset += CHUNK
          await progress?.({ ...part })
          continue
        }
        // Dropbox has more or less of it than was noted (an answer that got lost): it says how
        // much. Or it no longer has it (kept for a few days): from the start again.
        const has = Number(/"correct_offset"\s*:\s*(\d+)/.exec(r.text ?? '')?.[1] ?? NaN)
        if (r.status !== 409 || ++mended > 3) throw friendly(r.status, r.text)
        if (has <= size) part.offset = has
        else if (/not_found|closed|incorrect_offset/.test(r.text)) part = null
        else throw friendly(r.status, r.text)
      }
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
//  stored()                               optional: what describe needs of all stored books, read once a sync
//  describe(entry, stored) → true if it set or changed entry.hash/storedName/size (hash kept on the entry)
//  ownStats(), goals()                    this device's stats.json, books keyed by hash; its reading goals
//  bookRef(entry), coverRef(entry)        local file refs for uploads (coverRef: null if none)
//  tempRef(name), dropTemp(tempRef)       a temporary file to download into; deleting one (never throws)
//  placeBook(tempRef, name, hash)         checks the hash, stores the book, returns its path (null:
//                                         damaged, or a format this version can't open)
//  addEntry(path, fields) / removeEntry(entry) / writeCover(entry, tempRef)
//  isOpen(entry), setGoals(goals), emit(event), http
const sameSize = (file, x) => !!file && (file.size == null || x.size == null || file.size === x.size)
// this device's own files: a failure is the file's, not the connection's (hosts mark theirs too)
const onDisk = async fn => {
  try { return await fn() } catch (e) { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { local: true }) }
}
const diskFull = e => /ENOSPC|free storage/.test(`${e?.code ?? ''} ${e?.message ?? ''}`)
// what happened to a file that failed, and why when it's this device's disk
const SEND = { way: 'send', not: 'wasn’t sent', local: 'Its file couldn’t be read' }
const FETCH = { way: 'fetch', not: 'wasn’t downloaded', local: 'It couldn’t be saved on this device' }
const REMOVE = { way: 'send', not: 'wasn’t removed from Dropbox' }
const STOP = Symbol('no more files now')

export function createSync(host) {
  const appKey = () => (typeof host.appKey === 'function' ? host.appKey() : host.appKey) || ''
  const client = dropboxClient({ http: host.http, appKey,
    getRefresh: () => host.getRefresh(), setRefresh: t => host.setRefresh(t) })
  let running = null, again = false, pushTimer = null, pullTimer = null, stopped = false
  let starting = false // the sync running hasn't read anything yet: one asked for now is the same one
  let hurry = false // the next sync doesn't wait for more files to go up or down (interrupted)
  let changedHere = true // since this device's file was last built
  let busy = '', lastError = null, lastErrorKind = null
  // files that failed: key → { at, error, count }; paused holds back all downloads or all uploads
  const failedFiles = new Map()
  let paused = {} // fetch, send: { at, until, error }
  let tryAgain = false // the next sync tries all of those at once ("Sync now", the app back in front)
  let retryTimer = null // a sync when the first of those waits ends
  // book files in the folder that arrived damaged, or that this version can't open: name → the
  // revision there. The same file isn't downloaded again
  const unusable = new Map()
  const forgetFailures = () => { failedFiles.clear(); unusable.clear(); paused = {} }
  // who waits only until what the other devices changed is in the library (a book being opened),
  // not for the files; and when that was last so
  let waiters = [], exchangedAt = 0
  const exchanged = () => { exchangedAt = host.now(); for (const go of waiters.splice(0)) go() }
  // The user turned sync off while a sync ran: it stops before writing anything more. Connect
  // and Disconnect each start a new session, so a sync from before (still in a long request when
  // Disconnect stopped waiting for it) never goes on under the next connection: it starts over.
  let session = 0, runSession = 0
  const turnedOff = () => !host.state().connected || runSession !== session
  const stillOn = () => { if (turnedOff()) throw new SyncError('Sync was turned off', { kind: 'off' }) }
  // removals waiting for the user: { id, key, list (hashes), lives, books, devices, approved }
  let held = null, questions = 0
  const asking = () => (held && !held.approved ? held : null)
  const status = () => {
    const st = host.state(), q = asking()
    return {
      connected: !!st.connected, syncing: starting || !!running, busy, error: lastError, errorKind: lastErrorKind,
      lastSync: st.lastSync ?? null, deviceName: st.deviceName ?? null, primary: !!host.primary(), me: host.me(),
      devices: Object.values(st.devices ?? {}).map(d => ({ ...d, me: d.id === host.me() })),
      space: st.space ?? null, appKey: !!appKey(),
      // the question still open, so a window that missed it (reloading) can ask it
      waiting: q ? q.list.length : 0, removalQuestion: q ? { id: q.id, books: q.books, devices: q.devices } : null,
    }
  }
  const emitStatus = () => host.emit({ type: 'status', status: status() })
  const showBusy = text => { busy = text; emitStatus() }
  const ctx = () => ({ now: host.now(), me: host.me(), primary: !!host.primary(), base: host.state().primarySeen ?? 0, platform: host.platform })
  const ownView = lib => deviceView(lib, host.state(), ctx(), { stats: host.ownStats(), goals: host.goals() })

  // This device's file in Dropbox, written when its content changed (force: also when it didn't,
  // to wake the other devices). One write at a time, each built when it starts, so the last one
  // to land is the newest. One that lands after sync was turned off notes nothing: Disconnect
  // cleared these, or a new connection writes its own.
  let viewWrite = Promise.resolve()
  const pushView = force => (viewWrite = viewWrite.catch(() => {}).then(async () => {
    const lib = await host.library()
    stillOn()
    const st = host.state()
    changedHere = false
    const view = ownView(lib)
    const body = textHash(JSON.stringify({ ...view, writtenAt: 0 }))
    if (force || body !== st.lastPushed) {
      try { await client.writeText(`${DEVICES}/${host.me()}.json`, JSON.stringify(view)) } catch (e) { changedHere = true; throw e }
      stillOn()
      st.lastPushed = body
    }
    st.devices = { ...st.devices, [host.me()]: { ...view.device, writtenAt: view.writtenAt } }
  }))

  // One sync. First the small things: this device's changes out, the other devices' in. Then the
  // files, one at a time, so positions and notes never wait behind them. A file that failed is
  // returned, for run() to report.
  async function syncOnce() {
    const st = host.state()
    if (!st.connected) return undefined
    await describeBooks()
    stillOn()
    starting = false
    // What changed here goes at once, beside reading the others' files: the app may be closing.
    // (If this fails, the write after the merge fails too, and is reported.)
    if (changedHere) pushView(false).catch(() => {})
    const cache = await pull()

    // ----- merge, then bring this device up to date. Up to the first await below nothing else
    // runs: a page turned or a note changed between this device's view and the patching of its
    // entries would be put back to what that view said
    const lib = await host.library()
    stillOn()
    const got = merge(lib, cache)
    const remove = toRemove(got.removals, lib)
    // The window is told before anything that takes long: it takes the open book's notes again,
    // and until it has, its saves are made over the older ones (ontoLatest in rules.mjs)
    if (got.changed.length || got.moved.length) host.emit({ type: 'library', changed: got.changed, moved: got.moved })
    if (got.stats) host.emit({ type: 'stats' })
    if (got.goals) { await host.setGoals(got.goals.v); host.emit({ type: 'goals' }) }
    if (got.dirty) await host.saveLibrary()
    await removeBooks(remove)
    exchanged()
    // a full Dropbox doesn't end it here: files of removed books still go, which makes room, and
    // the write after them tries again
    try { await pushView(false); st.lastSync = host.now() } catch (e) { if (e?.kind !== 'full') throw e }
    await host.saveState()

    // ----- files. The device file went before them, and what changes meanwhile goes beside them
    // (run()): the other devices download a book only once it's in the folder. A device woken by
    // that file may sync before a new book or cover is there, so once one has gone up the file is
    // written again, which wakes them again.
    const listing = new Map((await client.list(BOOKS)).entries.map(f => [f.name, f]))
    stillOn()
    const files = await transfer(got, listing)
    // a cover or removal sent stays noted even if what follows fails (the connection lost)
    if (files.dirty) await host.saveState()
    await pushView(files.uploaded > 0)
    st.lastSync = host.now()
    if (!st.space || host.now() - (st.spaceAt ?? 0) > 3600e3) {
      const space = await client.space().catch(() => st.space ?? null)
      stillOn() // Disconnect cleared it meanwhile, or another account is connected now
      st.space = space
      st.spaceAt = host.now()
    }
    stillOn()
    await host.saveState()
    return files.error
  }

  // every book gets its content hash once (the first sync reads every file)
  async function describeBooks() {
    const st = host.state(), stored = await host.stored?.()
    let found = false
    for (const e of Object.values((await host.library()).books)) {
      const known = e.hash
      if (!known && !busy) showBusy('Checking books…')
      try { found = await host.describe(e, stored) || found } catch (err) { console.warn('sync: could not read', e.path, err) }
      // A book added here after its removal was known is newer than that, whatever the clocks say
      // (when it was added its hash, which tells it's the same book, wasn't known yet)
      const gone = st.removed?.[e.hash]?.life
      if (!known && gone && e.sync?.life) e.sync = { ...e.sync, life: rec(ctx(), null, gone) }
    }
    busy = ''
    if (found) await host.saveLibrary()
  }

  // the other devices' files that changed since the last sync
  async function pull() {
    const st = host.state(), cache = await host.cache()
    let fresh = false
    // the cursor counts from the files kept here: without them (the cache was lost) all are listed
    let changes = st.cursor && Object.keys(cache.files).length ? await client.changes(st.cursor) : null
    if (!changes) {
      changes = await client.list(DEVICES)
      // anything not listed is gone (a device file removed by hand, or with Disconnect)
      const listed = new Set(changes.entries.map(e => e.name))
      for (const id of Object.keys(cache.files)) if (!listed.has(id + '.json')) { delete cache.files[id]; delete cache.revs[id]; fresh = true }
    }
    for (const ent of changes.entries) {
      const id = /^([0-9a-f]{16,32})\.json$/.exec(ent.name ?? '')?.[1]
      if (!id || id === host.me()) continue
      if (ent['.tag'] === 'deleted') { fresh ||= !!cache.files[id]; delete cache.files[id]; delete cache.revs[id]; continue }
      if (ent['.tag'] !== 'file' || (cache.files[id] && cache.revs[id] === ent.rev)) continue
      const text = await client.readText(`${DEVICES}/${ent.name}`)
      stillOn()
      try {
        const file = text && JSON.parse(text)
        if (file?.format > SYNC_FORMAT) throw new SyncError('Another device uses a newer Simply Reader. Update Simply Reader on this device.', { kind: 'update' })
        if (file?.app === 'Simply Reader' && file.device?.id === id) { cache.files[id] = file; cache.revs[id] = ent.rev; fresh = true }
      } catch (e) { if (e instanceof SyncError) throw e; console.warn('sync: skipped a damaged device file', ent.name) }
    }
    stillOn()
    // the cursor moves on only once what it passed is saved
    if (fresh) { await host.saveCache(); stillOn() }
    st.cursor = changes.cursor
    return cache
  }

  // The other devices' files merged with this library, and what's newer put into its entries.
  // Nothing is awaited in here (see syncOnce).
  function merge(lib, cache) {
    const st = host.state()
    const local = ownView(lib)
    const others = Object.values(cache.files)
    const merged = mergeViews([local, ...others])
    // what's been seen of the main devices: changes made here from now on are newer (rec)
    st.primarySeen = Math.max(st.primarySeen ?? 0, merged.mainSeen, ...others.filter(f => f.device?.primary).map(f => f.writtenAt ?? 0))
    st.devices = merged.devices
    const byHash = new Map()
    for (const e of Object.values(lib.books)) if (e.hash && !byHash.has(e.hash)) byHash.set(e.hash, e)
    const out = { changed: [], moved: [], covers: [], want: [], removals: [], dirty: false, stats: false, goals: null }
    for (const [hash, m] of Object.entries(merged.books)) {
      const e = byHash.get(hash)
      if (m.del && !(e && m.life.by === host.me())) {
        if (e) out.removals.push({ e, m, was: e.sync?.life })
        else if (!sameRec(st.removed?.[hash]?.life, m.life)) (st.removed ??= {})[hash] = { life: m.life, name: m.name, ext: m.ext }
        continue
      }
      if (st.removed?.[hash]) delete st.removed[hash] // added again somewhere
      if (m.del) {
        // Removed on this device, and yet here: a backup was restored since (or another copy of
        // it was kept). It comes back everywhere; books removed on another device stay removed
        e.sync = { ...e.sync, life: rec(ctx(), null, m.life) }
        out.dirty = true
      } else if (e) {
        const p = patchEntry(e, m, local.books[hash])
        out.dirty ||= p.dirty
        if (p.visible) out.changed.push(e.id)
        if (p.moved) out.moved.push(p.moved)
        if (p.coverDue) out.covers.push([e, m.cover, e.sync.cover])
      } else if (m.meta) out.want.push([hash, m])
    }
    const statsOthers = {}
    for (const [dev, s] of Object.entries(merged.stats)) if (dev !== host.me()) statsOthers[dev] = s
    if (json(statsOthers) !== json(st.others)) { st.others = statsOthers; out.stats = true }
    if (merged.goals && !(sameRec(merged.goals, st.goals) && sameGoals(merged.goals.v, host.goals()))) st.goals = out.goals = merged.goals
    return out
  }

  // A merged book's values put into its local entry. mine: what this device's view said of it
  // (none for a book just downloaded). dirty: a record changed (save the library); visible:
  // something the window shows changed; moved: the reading position moved; coverDue: a cover
  // chosen elsewhere is to be downloaded.
  function patchEntry(e, m, mine) {
    const s = e.sync = { ...(e.sync ?? {}) }
    const out = { dirty: false, visible: false, moved: null, coverDue: false }
    const take = (k, fn) => {
      const r = m[k]
      if (!r || sameRec(r, mine?.[k] ?? s[k])) return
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
      const reset = !v.cfi && !v.fraction
      if (v.cfi || reset) { e.cfi = v.cfi ?? null; e.chapter = v.chapter ?? null }
      e.fraction = v.fraction ?? 0
      if (quote) e.excerpt = quote
      e.lastOpened = reset ? null : Math.max(e.lastOpened ?? 0, m.lastOpened ?? 0) || null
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
    // A cover chosen elsewhere is recorded once it's here (fetchCover): until then this device
    // goes on with the one it has, and a download that failed is due again at the next merge.
    // (Also one an older version recorded without ever getting it.)
    if (m.cover?.v) out.coverDue = !e.customCover || !sameRec(m.cover, mine?.cover ?? s.cover)
    else take('cover', () => {
      if (!e.customCover) return false
      e.customCover = false
      delete e.coverRes // made again from the book (upgradeCovers)
    })
    for (const [k, field, key] of [['a', 'annotations', 'value'], ['b', 'bookmarks', 'cfi']]) {
      const recs = { ...(s[k] ?? {}) }
      const list = [...(e[field] ?? [])]
      const index = new Map(list.map((x, i) => [x?.[key], i]))
      let touched = false
      for (const [id, r] of Object.entries(m[k] ?? {})) {
        if (!r || sameRec(r, mine?.[k]?.[id] ?? recs[id])) continue
        const { v, ...meta } = r
        const at = index.get(id)
        touched = true
        // deleted on this device, and yet here: a backup was restored since (as for a book)
        if (r.del && at != null && r.by === host.me()) { recs[id] = rec(ctx(), null, r); continue }
        recs[id] = meta
        if (r.del) { if (at != null) list[at] = null }
        else if (v && typeof v === 'object') {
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

  // Removals made on another device: those to make here now. Many at once (a mistake, or a
  // fault) wait for the user; the open book waits until it's closed.
  function toRemove(removals, lib) {
    const st = host.state()
    removals = removals.filter(({ e }) => !host.isOpen(e))
    // an approval counts for the run after it only, and a question nothing is removed for any
    // more (added back meanwhile) goes away
    const approved = held?.approved ? new Set(held.list) : null
    const open = asking()
    if (!removals.length) { held = null; return [] }
    // A question still open holds its books back, however few of them are left, until it's
    // answered. Only books it doesn't name ask it again (with them); none of its books left: it
    // goes away and the rest are weighed as usual
    if (open) {
      const asked = new Set(open.list)
      const named = removals.filter(({ e }) => asked.has(e.hash)).length
      if (named === removals.length) return []
      if (!named) held = null
    }
    const total = Object.keys(lib.books).length
    const many = removals.length > 5 || (removals.length >= 3 && removals.length > total * 0.2)
    if ((many || asking()) && !approved) {
      const list = removals.map(({ e }) => e.hash), key = [...list].sort().join()
      // Asked once: the syncs that run while it's open (on desktop the dialog holds the window,
      // and the questions would queue up behind it) see the same removals
      if (held?.key === key) return []
      held = { id: ++questions, key, list, lives: new Map(removals.map(({ e, m }) => [e.hash, m.life])),
        books: removals.map(({ e }) => e.title ?? e.storedName),
        devices: [...new Set(removals.map(({ m }) => st.devices?.[m.life.by]?.name).filter(Boolean))] }
      host.emit({ type: 'confirm-removal', id: held.id, books: held.books, devices: held.devices })
      return []
    }
    held = null
    return approved ? removals.filter(({ e }) => approved.has(e.hash)) : removals
  }
  async function removeBooks(list) {
    const st = host.state()
    let removed = 0
    try {
      for (const { e, m, was } of list) {
        // one opened, or kept (its record is new), while those before it went stays
        if (host.isOpen(e) || e.sync?.life !== was) continue
        ;(st.removed ??= {})[e.hash] = { life: m.life, name: e.storedName, ext: extOf(e.storedName) }
        await host.removeEntry(e)
        removed++
      }
    } finally { if (removed) host.emit({ type: 'library', changed: [], removed }) }
  }

  // ----- Files, one at a time: covers and books from the other devices, then this device's. Each
  // one is tried on its own. One that fails for itself (its file can't be read or saved, a name
  // Dropbox refuses) waits FILE_RETRY and the others go on. Any other failure (a timeout, no
  // connection, a full disk or Dropbox) stops the downloads, or the uploads, and holds them back
  // as long; "wait" holds back both. What isn't a file went before them, so it's reported as that
  // file's ('file'); a full Dropbox or "wait" keeps its own kind. Those that failed more often go
  // after the others, so one that keeps failing (a large book on a slow link) doesn't keep the
  // rest from going. Returns the first error (for run() to report), how many files went up, and
  // dirty: the sync state changed.
  const waiting = key => {
    const f = failedFiles.get(key)
    return f && host.now() >= f.at && host.now() - f.at < FILE_RETRY ? f : null // a clock set back doesn't keep it
  }
  const fails = key => failedFiles.get(key)?.count ?? 0
  // The failure of a file there's nothing left to do for (a book removed, a cover chosen again, a
  // book another device sent) is forgotten: no sync starts for it (retryLater)
  const forget = (fetched, due) => { for (const k of failedFiles.keys()) if (k.startsWith('fetch:') === fetched && !due.has(k)) failedFiles.delete(k) }
  // A sync was asked for meanwhile (a page turned here, a change elsewhere): it runs between two
  // files, or two pieces of a large one, at most once a minute (at once when someone waits for
  // it); then the files go on
  const interrupted = () => again && (hurry || waiters.length > 0 || host.now() - exchangedAt >= BETWEEN_FILES)
  async function transfer(got, listing) {
    const out = { error: null, uploaded: 0, dirty: false }
    if (tryAgain) { tryAgain = false; forgetFailures() }
    const attempt = async (as, key, what, fn) => {
      stillOn()
      if (interrupted()) throw STOP
      const failed = waiting(key)
      if (failed) { out.error ??= failed.error; return }
      try {
        await fn()
        failedFiles.delete(key)
      } catch (e) {
        if (e === STOP) throw e
        stillOn() // turned off meanwhile (Disconnect also signs out): not this file's failure
        if (e?.kind === 'auth' || e?.kind === 'off') throw e
        console.warn('sync: file', as.not, what, e)
        const full = diskFull(e), own = !full && (e?.local || e?.kind === 'path')
        const why = full ? 'There isn’t enough free storage on this device' : e?.local ? as.local : own ? 'Dropbox refused it'
          : String(e?.message ?? e).replace(/\.?$/, '') || 'Something went wrong'
        const error = e?.kind === 'full' || e?.kind === 'later' ? e
          : new SyncError(`${what} ${as.not}. ${why}. It’s tried again in a few minutes.`, { kind: 'file', cause: e })
        failedFiles.set(key, { at: host.now(), error, count: fails(key) + 1 })
        out.error ??= error
        if (own) return
        const hold = { at: host.now(), until: host.now() + Math.max(FILE_RETRY, (e?.retryAfter ?? 0) * 1000), error }
        if (e?.kind === 'later') paused = { fetch: hold, send: hold }
        else paused[as.way] = hold
        throw STOP
      }
    }
    try {
      for (const [way, files] of [['fetch', fetchFiles], ['send', sendFiles]]) {
        const p = paused[way]
        if (p && host.now() >= p.at && host.now() < p.until) { out.error ??= p.error; continue }
        delete paused[way]
        try { await files(got, listing, attempt, out) } catch (e) { if (e !== STOP) throw e }
      }
    } finally { busy = '' }
    return out
  }

  // Covers chosen on the other devices, then their books: the one opened last comes first
  async function fetchFiles(got, listing, attempt, out) {
    const st = host.state()
    const nameOf = ([hash, m]) => hash + m.ext, key = b => `fetch:${nameOf(b)}`
    // one that's cut short in the folder, or arrived damaged, waits until it's sent again
    const books = got.want.filter(b => {
      const f = listing.get(nameOf(b))
      return sameSize(f, b[1]) && !(unusable.has(f.name) && unusable.get(f.name) === f.rev)
    }).sort((a, b) => fails(key(a)) - fails(key(b)) || (b[1].lastOpened ?? 0) - (a[1].lastOpened ?? 0) || (a[1].size ?? 0) - (b[1].size ?? 0))
    forget(true, new Set([...got.covers.map(([, r]) => `fetch:${r.v}`), ...books.map(key)]))
    const total = books.filter(b => !waiting(key(b))).length
    // the library fills as they come; each time the window draws it again, so not for every book
    let came = [], added = 0, n = 0, told = host.now()
    const tell = done => {
      told = host.now()
      host.emit({ type: 'library', changed: came, moved: [], ...(done && added ? { added } : {}) })
      came = []
    }
    const cover = (e, r, was) => attempt(FETCH, `fetch:${r.v}`, `The cover of “${e.title ?? e.storedName}”`, async () => {
      if (!await fetchCover(e, r, was)) return
      came.push(e.id)
      out.dirty = true
      await onDisk(() => host.saveLibrary())
    })
    try {
      for (const [e, r, was] of got.covers) await cover(e, r, was)
      for (const b of books) {
        const [hash, m] = b
        let here = null
        await attempt(FETCH, key(b), `“${m.meta.title ?? m.name}”`, async () => {
          if (st.removed?.[hash]) return // removed here meanwhile
          showBusy(`Downloading ${++n} of ${total}…`)
          here = await fetchBook(hash, m, listing.get(nameOf(b)))
          if (!here) return
          came.push(here.e.id)
          added++
          await onDisk(() => host.saveLibrary())
        })
        if (here?.coverDue) await cover(here.e, m.cover, here.e.sync.cover)
        if (came.length && host.now() - told >= TELL_EVERY) tell()
      }
    } finally { if (came.length || added) tell(true) }
  }
  // → { e, coverDue }: its new entry, or null when it isn't added
  async function fetchBook(hash, m, file) {
    const st = host.state()
    const tmp = await onDisk(() => host.tempRef(file.name))
    if (!await client.download(`${BOOKS}/${file.name}`, tmp)) return null
    // not added after sync was turned off, or once it's removed here
    if (turnedOff() || st.removed?.[hash]) { await host.dropTemp(tmp); return null }
    let path
    try { path = await onDisk(() => host.placeBook(tmp, m.name || `Book${m.ext}`, hash)) } catch (e) { await host.dropTemp(tmp); throw e }
    if (!path) { unusable.set(file.name, file.rev); return null }
    const { title, author, format, length, spineColor } = m.meta
    const e = await onDisk(() => host.addEntry(path, { hash, title, author, format, length, spineColor,
      added: m.life.at, lastOpened: m.lastOpened ?? null, sync: { life: m.life }, annotations: [], bookmarks: [] }))
    if (!e) return null
    e.hash ??= hash // the same file, just added here too
    return { e, coverDue: patchEntry(e, m).coverDue }
  }
  // A cover chosen on another device. r: its record, with the file's name (v); was: the record it
  // replaces here. → true once it's in place
  async function fetchCover(e, r, was) {
    // another cover was chosen here, the book was removed, or sync was turned off meanwhile
    const due = async () => !turnedOff() && e.sync?.cover === was && (await host.library()).books[e.id] === e
    if (!await due()) return false
    const tmp = await onDisk(() => host.tempRef('cover.jpg'))
    let placed = false
    try {
      if (!await client.download(`${COVERS}/${r.v}`, tmp)) return false // not in the folder yet
      if (!await due()) return false
      await onDisk(() => host.writeCover(e, tmp))
      placed = true
    } finally { if (!placed) await host.dropTemp(tmp) }
    const { v, ...meta } = r
    e.sync = { ...e.sync, cover: meta }
    ;(host.state().covers ??= {})[e.hash] = v
    return true
  }

  // Files of removed books, custom covers and book files the folder doesn't have, in that order;
  // the books smallest first
  async function sendFiles(got, listing, attempt, out) {
    const st = host.state(), lib = await host.library()
    const covers = st.covers ??= {} // the cover each book has in the folder, as far as this device knows
    // The device that removed a book deletes its file; any other does a day later, if that one
    // never came back to do it
    const removals = Object.entries(st.removed ?? {}).filter(([hash, x]) => covers[hash]
      || (listing.has(hash + (x.ext ?? '')) && (x.life?.by === host.me() || host.now() - (x.life?.at ?? 0) > DAY)))
    const replaced = new Set(got.covers.map(([e]) => e)) // by a cover from another device, maybe still to come
    const coversToSend = [], unsure = []
    for (const e of Object.values(lib.books)) {
      if (!e.hash || !e.customCover || replaced.has(e)) continue
      // a cover chosen before sync has no record yet: the one deviceView announces it under
      const r = e.sync?.cover ?? legacyRec(ctx())
      const name = coverName(e.hash, r)
      if (covers[e.hash] !== name) (r.by === host.me() ? coversToSend : unsure).push([e, name])
    }
    // A cover chosen on another device that never sent it (a backup restored on a new computer):
    // this one has it. What the folder has is listed once, then noted
    if (unsure.length) {
      const there = new Set((await client.list(COVERS)).entries.map(f => f.name))
      stillOn()
      for (const [e, name] of unsure) if (there.has(name)) { covers[e.hash] = name; out.dirty = true } else coversToSend.push([e, name])
    }
    const nameOf = e => e.hash + extOf(e.storedName), key = e => `book:${nameOf(e)}`
    const inFolder = e => sameSize(listing.get(nameOf(e)), e) // one cut short there is sent again
    const books = Object.values(lib.books).filter(e => e.hash && e.storedName && !inFolder(e) && !e.missing)
    forget(false, new Set([...removals.map(([hash]) => `rm:${hash}`), ...coversToSend.map(([, name]) => `cover:${name}`), ...books.map(key)]))
    for (const [hash, x] of removals) {
      await attempt(REMOVE, `rm:${hash}`, x.name ? `“${x.name}”` : 'A book', async () => {
        await client.remove(`${BOOKS}/${hash}${x.ext ?? ''}`)
        listing.delete(hash + (x.ext ?? ''))
        if (covers[hash]) { await client.remove(`${COVERS}/${covers[hash]}`).catch(() => {}); delete covers[hash] }
        out.dirty = true
      })
    }
    const gone = async e => (await host.library()).books[e.id] !== e // removed while the files before it went
    for (const [e, name] of coversToSend) {
      await attempt(SEND, `cover:${name}`, `The cover of “${e.title ?? e.storedName}”`, async () => {
        const ref = await gone(e) ? null : await onDisk(() => host.coverRef(e))
        if (!ref) return
        await client.upload(`${COVERS}/${name}`, ref.ref, ref.size)
        if (covers[e.hash]) await client.remove(`${COVERS}/${covers[e.hash]}`).catch(() => {})
        covers[e.hash] = name
        out.uploaded++
        out.dirty = true
      })
    }
    books.sort((a, b) => fails(key(a)) - fails(key(b)) || (a.size ?? 0) - (b.size ?? 0))
    // large books that were cut off, to go on where they stopped: file name → { id, offset }
    const parts = st.uploads ??= {}
    for (const name of Object.keys(parts)) if (!books.some(e => nameOf(e) === name)) { delete parts[name]; out.dirty = true }
    // those waiting after a failure aren't counted in "Uploading n of m"
    for (const e of books) if (waiting(key(e))) out.error ??= waiting(key(e)).error
    const todo = books.filter(e => !waiting(key(e)))
    let n = 0
    for (const e of todo) {
      const name = nameOf(e)
      await attempt(SEND, key(e), `“${e.title ?? e.storedName}”`, async () => {
        const ref = inFolder(e) || await gone(e) ? null : await onDisk(() => host.bookRef(e))
        if (!ref) return
        showBusy(`Uploading ${++n} of ${todo.length}…`)
        try {
          await client.upload(`${BOOKS}/${name}`, ref, e.size, { from: parts[name], progress: async part => {
            stillOn() // turned off meanwhile: it stops after the piece on its way
            parts[name] = part
            await host.saveState().catch(() => {}) // it only spares sending those pieces again
            if (interrupted()) throw STOP
          } })
        } catch (err) {
          if (err !== STOP && await gone(e)) return // removed while it went: its file was deleted
          throw err
        }
        delete parts[name]
        listing.set(name, { name, size: e.size })
        out.uploaded++
        out.dirty = true
      })
    }
  }

  async function run() {
    if (running) {
      // What changed here (the page just read, a new note) goes now, beside the sync running: it
      // may be in a long upload, and the window hidden or closing doesn't wait for that
      if (changedHere || !starting) pushView(false).catch(() => {})
      if (!starting) { again = true; clearTimeout(pushTimer) }
      return running
    }
    clearTimeout(pushTimer)
    starting = true
    running = (async () => {
      emitStatus()
      try {
        // A book or cover that failed doesn't end the loop: it waits FILE_RETRY (transfer), so the
        // runs asked for meanwhile (a change, an answered removal question) go at once without
        // trying it again.
        let failed = null
        do {
          again = hurry = false
          starting = true
          runSession = session
          try { failed = await syncOnce() } catch (e) {
            // disconnected and connected again while it ran: it starts over on the new connection
            if (turnedOff() && host.state().connected && !stopped) { again = true; continue }
            throw e
          } finally { starting = false }
        } while (again && !stopped)
        if (turnedOff()) failed = null // turned off as it ended: nothing to report
        lastError = failed ? String(failed.message ?? failed) : null
        lastErrorKind = failed ? failed.kind ?? 'network' : null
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
        for (const go of waiters.splice(0)) go() // it failed: there's nothing more to wait for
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
    const ends = [...[...failedFiles.values()].map(f => f.at + FILE_RETRY), ...Object.values(paused).map(p => p.until)]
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
      ;(host.state().removed ??= {})[e.hash] = { life: rec(ctx(), { del: 1 }, e.sync?.life), name: e.storedName ?? null, ext: extOf(e.storedName) }
    },
    // the reading goals changed on this device
    noteGoals(goals) { const st = host.state(); st.goals = { ...rec(ctx(), null, st.goals), v: goals } },
    // after a local change: send it in a while (several changes go together)
    changed() {
      changedHere = true
      if (!host.state().connected) return
      clearTimeout(pushTimer)
      pushTimer = setTimeout(run, PUSH_DELAY)
      pushTimer.unref?.()
    },
    // Sync now; resolves when done. wait: after that many ms at most, and as soon as what the
    // other devices changed is in the library (opening a book doesn't wait for files going up or
    // down). retry: files that failed don't wait their turn (the user asked, or just came back).
    now(wait, retry) {
      if (!host.state().connected) return Promise.resolve()
      if (retry) tryAgain = true
      const done = run()
      if (retry && again) hurry = true
      return wait ? settle(Promise.race([done, new Promise(go => { waiters.push(go) })]), wait) : done
    },
    // The app is closing (the caller gives it a few seconds): what changed here goes, and nothing
    // is fetched. A book or cover added since the last sync goes too, if there's time.
    async leave() {
      const st = host.state()
      if (!st.connected) return
      const fresh = e => e.hash ? e.customCover && e.sync?.cover?.by === host.me() && st.covers?.[e.hash] !== coverName(e.hash, e.sync.cover) : !e.missing
      if (Object.values((await host.library()).books).some(fresh)) { await run(); return }
      await pushView(false)
      await host.saveState()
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
        for (const e of Object.values(lib.books)) if (q.list.includes(e.hash)) e.sync = { ...(e.sync ?? {}), life: rec(c, null, q.lives.get(e.hash)) }
        changedHere = true
        await host.saveLibrary()
      }
      const done = run()
      if (again) hurry = true // the answer doesn't wait behind files
      return done
    },
    async connect({ code, verifier, redirectUri }) {
      await client.exchange({ code, verifier, redirectUri })
      const st = host.state()
      session++ // a sync from before this connection starts over on it (run)
      st.connected = true
      held = null
      changedHere = true
      forgetFailures()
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
        forgetFailures()
        if (removeDeviceFile) await client.remove(`${DEVICES}/${host.me()}.json`).catch(() => {})
        await client.revoke()
        await host.setRefresh(null)
        held = null // a question still open is asked again after connecting, if it still applies
        for (const k of ['cursor', 'lastPushed', 'lastSync', 'space', 'spaceAt', 'covers', 'uploads', 'others']) delete st[k]
        await host.saveState()
        const cache = await host.cache()
        cache.files = {}; cache.revs = {}
        await host.saveCache()
        host.emit({ type: 'stats' })
      } finally { emitStatus() } // also when a step failed: the window shows what's so
    },
    // Waits for a change another device made (desktop: while the app runs); true: there's one
    async waitForChange(timeout) {
      const st = host.state(), { cursor } = st
      if (!st.connected || !cursor) return false
      const r = await client.longpoll(cursor, timeout)
      if (r.backoff) await new Promise(res => setTimeout(res, r.backoff * 1000))
      if (!r.changes || !st.connected) return false
      // this device's own file, just written, answers it too: then there's nothing to fetch
      const c = await client.changes(cursor)
      if (!c || c.entries.some(e => e.name !== `${host.me()}.json`)) return true
      if (st.cursor === cursor) st.cursor = c.cursor
      return false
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
