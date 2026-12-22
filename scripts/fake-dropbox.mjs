// A stand-in for the Dropbox API, kept in a local folder, for tests only: the desktop app uses it
// when SIMPLY_READER_SYNC_FAKE=<folder> is set (development builds), and the Android adapter
// tests use it through their fake plugin. It answers the calls src/shared/sync.mjs makes.
// handle({ url, headers, body: Buffer|null }) → { status, headers, body: Buffer }
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export function fakeDropbox(root, { delay = 0 } = {}) {
  fs.mkdirSync(root, { recursive: true })
  const file = p => {
    const rel = String(p).replace(/^\/+/, '')
    if (!rel || rel.split('/').some(s => !s || s === '.' || s === '..')) throw new Error('bad path ' + p)
    return path.join(root, ...rel.split('/'))
  }
  const rev = f => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex').slice(0, 16)
  const snapshot = dir => {
    const d = file(dir), out = {}
    if (fs.existsSync(d)) for (const n of fs.readdirSync(d)) if (fs.statSync(path.join(d, n)).isFile()) out[n] = rev(path.join(d, n))
    return out
  }
  const ok = obj => ({ status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(obj)) })
  const fail = (status, summary, error) => ({ status, headers: {}, body: Buffer.from(JSON.stringify({ error_summary: summary, ...(error ? { error } : {}) })) })
  const cursorOf = (p, snap) => Buffer.from(JSON.stringify({ p, snap })).toString('base64')
  const entries = (p, snap, since = {}) => [
    ...Object.entries(snap).filter(([n, r]) => since[n] !== r).map(([n, r]) => ({ '.tag': 'file', name: n, path_lower: `${p}/${n}`.toLowerCase(), rev: r, size: fs.statSync(file(`${p}/${n}`)).size })),
    ...Object.keys(since).filter(n => !(n in snap)).map(n => ({ '.tag': 'deleted', name: n, path_lower: `${p}/${n}`.toLowerCase() })),
  ]
  // an upload in pieces: null when the next one may come, else the answer Dropbox gives (it says
  // how much it has; for the last piece the reason is one level down)
  const sessions = new Map()
  const refused = ({ session_id: id, offset }, last) => {
    const s = sessions.get(id), has = s && Buffer.concat(s).length
    if (s && has === offset) return null
    const error = s ? { '.tag': 'incorrect_offset', correct_offset: has } : { '.tag': 'not_found' }
    return last ? fail(409, `lookup_failed/${error['.tag']}/..`, { '.tag': 'lookup_failed', lookup_failed: error }) : fail(409, `${error['.tag']}/..`, error)
  }
  const authed = h => /^Bearer fake-access/.test(h.authorization ?? h.Authorization ?? '')
  const stats = { requests: 0, uploads: 0, downloads: 0 }

  async function handle({ url, headers = {}, body }) {
    if (delay) await new Promise(r => setTimeout(r, delay))
    stats.requests++
    const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
    const u = new URL(url)
    const route = u.pathname.replace(/^\/2\//, '')
    const arg = h['dropbox-api-arg'] ? JSON.parse(h['dropbox-api-arg']) : body?.length && /json/.test(h['content-type'] ?? '') ? JSON.parse(body.toString('utf8')) : null
    if (u.pathname === '/oauth2/token') {
      const f = new URLSearchParams(body.toString('utf8'))
      if (f.get('grant_type') === 'authorization_code' && f.get('code') === 'bad') return { status: 400, headers: {}, body: Buffer.from('{"error_description":"code doesn\'t exist"}') }
      if (f.get('grant_type') === 'refresh_token' && f.get('refresh_token') !== 'fake-refresh') return { status: 400, headers: {}, body: Buffer.from('{}') }
      return ok({ access_token: 'fake-access', expires_in: 14400, refresh_token: 'fake-refresh', account_id: 'dbid:fake' })
    }
    if (u.hostname === 'notify.dropboxapi.com') {
      const c = JSON.parse(Buffer.from(arg.cursor, 'base64').toString('utf8'))
      const until = Date.now() + Math.min(arg.timeout ?? 30, 5) * 1000
      while (Date.now() < until) {
        if (entries(c.p, snapshot(c.p), c.snap).length) return ok({ changes: true })
        await new Promise(r => setTimeout(r, 200))
      }
      return ok({ changes: false })
    }
    if (!authed(h)) return { status: 401, headers: {}, body: Buffer.from('{"error_summary":"expired_access_token/"}') }
    switch (route) {
      case 'files/list_folder': {
        if (!fs.existsSync(file(arg.path))) return fail(409, 'path/not_found/')
        const snap = snapshot(arg.path)
        return ok({ entries: entries(arg.path, snap), cursor: cursorOf(arg.path, snap), has_more: false })
      }
      case 'files/list_folder/continue': {
        const c = JSON.parse(Buffer.from(arg.cursor, 'base64').toString('utf8'))
        const snap = snapshot(c.p)
        return ok({ entries: entries(c.p, snap, c.snap), cursor: cursorOf(c.p, snap), has_more: false })
      }
      case 'files/download': {
        const f = file(arg.path)
        if (!fs.existsSync(f)) return fail(409, 'path/not_found/')
        stats.downloads++
        return { status: 200, headers: { 'dropbox-api-result': JSON.stringify({ name: path.basename(f) }) }, body: fs.readFileSync(f) }
      }
      case 'files/upload': {
        const f = file(arg.path)
        fs.mkdirSync(path.dirname(f), { recursive: true })
        fs.writeFileSync(f, body ?? Buffer.alloc(0))
        stats.uploads++
        return ok({ name: path.basename(f) })
      }
      case 'files/upload_session/start': {
        const id = crypto.randomBytes(6).toString('hex')
        sessions.set(id, [body ?? Buffer.alloc(0)])
        return ok({ session_id: id })
      }
      case 'files/upload_session/append_v2': {
        const no = refused(arg.cursor)
        if (no) return no
        sessions.get(arg.cursor.session_id).push(body ?? Buffer.alloc(0))
        return ok(null)
      }
      case 'files/upload_session/finish': {
        const no = refused(arg.cursor, true)
        if (no) return no
        const f = file(arg.commit.path)
        fs.mkdirSync(path.dirname(f), { recursive: true })
        fs.writeFileSync(f, Buffer.concat([...sessions.get(arg.cursor.session_id), body ?? Buffer.alloc(0)]))
        sessions.delete(arg.cursor.session_id)
        stats.uploads++
        return ok({ name: path.basename(f) })
      }
      case 'files/delete_v2': {
        const f = file(arg.path)
        if (!fs.existsSync(f)) return fail(409, 'path_lookup/not_found/')
        fs.rmSync(f, { recursive: true, force: true })
        return ok({ metadata: {} })
      }
      case 'users/get_space_usage': return ok({ used: 1234567, allocation: { '.tag': 'individual', allocated: 2147483648 } })
      case 'auth/token/revoke': return ok(null)
    }
    return fail(400, 'unknown route ' + route)
  }
  return { handle, stats, sessions }
}
