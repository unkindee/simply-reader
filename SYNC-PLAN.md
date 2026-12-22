# Simply Reader sync: plan

Status: built (desktop and Android), not released yet. The Dropbox app key is not in the code: each device asks for it once (Sync dialog) and keeps it in `sync.json`. Where the code differs from this plan, the code and the Sync section of CLAUDE.md are right. The main change: **the PC wins conflicts**. Each change record carries `pri` (made on the main device) and `base` (the newest main-device file the device had seen), so a concurrent change, or a device joining with its own copy, keeps the PC's version, while a later change made after seeing the PC's wins. The exception is a reading position that's newer and further on: it's kept, also against the PC's.

Goal: read on the PC, continue on the tablet or phone at the latest page. Books, reading positions, highlights, notes, bookmarks, collections, edits and reading stats are the same on every device. Adding or removing a book on one device adds or removes it everywhere.

Decisions:
- **Store:** the user's Dropbox, in an app folder.
- **Synced:** books (the files), covers and all reading data.
- **Not synced:** reader settings and per-book `prefs`, because a phone and a PC need different fonts and margins. Also not synced: `pagination`, which depends on the screen, and localStorage view choices.
- **Add and remove** apply to all devices.

Sync is off until the user connects Dropbox. Without it, nothing changes, and Windows behaviour stays as it is.

## 1. Dropbox app (one-time setup)

1. Create an app at dropbox.com/developers/apps:
   - Choose **Scoped access** and **App folder**.
   - Name it, for example, "Simply Reader Sync". A name can't contain "Dropbox".
   - Files appear under `/Apps/Simply Reader Sync/`, and the app can't see anything else.
2. Enable these permissions:
   - `files.metadata.read`, `files.content.read`, `files.content.write`;
   - `account_info.read`, for the space-used line only (`users/get_space_usage`).
3. Add these redirect URIs:
   - `http://localhost:53682/` (desktop);
   - `simplyreader://dropbox` (Android). Check that Dropbox accepts a custom scheme. If not, Android uses the code-paste flow (§3).
4. The **app key** is pasted into the Sync dialog on each device and kept there (not in the repository). PKCE needs no secret, so there's none anywhere. An app still in development allows 500 users. Apply for production only if sync ships to other people.

## 2. Where the code lives

| Layer | Desktop | Android |
|---|---|---|
| Merge rules, device-file format, sync cycle | **`src/shared/sync.mjs`** (new, plain ESM like `rules.mjs`) | Same file |
| Dropbox transport: list, download, upload, delete, longpoll, tokens | `src/main.js` with `net.request`, streamed to and from files | `Net.java` / `SimplyReaderPlugin`, streamed natively. Never base64 a book across the bridge |
| Stamping change times on every library write | `library-upsert` / `library-remove` call `stampChanges()` from `rules.mjs` | The adapter (`mobile/web/api.js`) calls the same function |
| UI: Sync dialog, status icon, toasts | `src/renderer/app.js`, `index.html`, `styles.css` | Same files |

The transport is an object passed to `sync.mjs` that does `list`, `download`, `upload`, `remove` and `wait`. A **local-folder transport** (tests only) stands in for Dropbox in the smoke test and the mobile tests.

**Network rules** stay as they are now:
- A separate fixed host list for sync: `api.dropboxapi.com`, `content.dropboxapi.com` and `notify.dropboxapi.com`.
- No redirects are followed.
- The User-Agent stays `SimplyReader/1.0 (...)`.
- The renderer remains offline, with no `connect-src`.
- The sign-in page (`www.dropbox.com/oauth2/authorize`) opens in the system browser and is never loaded by the app.

## 3. Sign-in and tokens

**Desktop:**
1. Main makes a PKCE verifier and challenge plus a random `state`.
2. It starts a one-request HTTP server on `127.0.0.1:53682`, then calls `shell.openExternal(authorize URL with token_access_type=offline)`.
3. It checks `state` and posts the code and verifier to `api.dropboxapi.com/oauth2/token`, which returns an access token (4 h) and a refresh token.
4. The server closes after the first request or after 5 min. If the port is busy, the dialog shows "Paste the code from Dropbox" instead (the flow without a redirect).

**Android:** a Custom Tab opens the same URL, and an intent filter for `simplyreader://dropbox` returns the code. The same code-paste fallback applies.

**Token storage:**
- Desktop encrypts the refresh token with `safeStorage`. On Linux, when `safeStorage.getSelectedStorageBackend()` is `basic_text` (no keyring), the dialog says the token is stored unencrypted.
- Android encrypts it with a Keystore key.
- The access token is kept in memory only. A 401 `expired_access_token` triggers a refresh and one retry. A failed refresh means access was revoked: show "Reconnect Dropbox" and stop syncing.

**Disconnect:** calls `auth/token/revoke`, then forgets the token and cursor. It can also delete this device's file from Dropbox if the user ticks that.

**Kept out of backups:** the token, `deviceId`, `deviceName`, the list cursor and the sync state live in `settings.json` under `sync`. `createBackup` copies only `reader` and `goals`, so keep it that way. If a restored backup carried a `deviceId`, two devices would write the same file.

## 4. Identity: books are matched by content

Today ids come from paths: desktop uses `sha1(pathKey(path))`, Android `sha1('sr-book:' + name)`. So one book has a different id on each device, and those ids stay local. Across devices, books are keyed by **`hash`**, the SHA-256 of the file.

- Add `hash` to `LIBRARY_FIELDS` and set it when a book is stored:
  - **Desktop:** in `storeBook`. Hash while streaming, replacing `fileHash`, which reads the whole file into memory with SHA-1 (`src/main.js:160`).
  - **Android:** in `BookImport`, which already hashes while copying, but with SHA-1 (lines 116 and 182). Add SHA-256 alongside it.
- Existing books get a hash in the background on first connect.
- Each device keeps a map from hash to local id. A book downloaded from Dropbox is stored under its original file name (`fileName` in the device file), with the usual `portableName`, `fitName` and `(2)` rules, so its local id follows the local path as now.
- CFIs for MOBI, PDF and CBZ are portable only between identical files. Matching by hash guarantees that.

## 5. What's stored in Dropbox

```
/v1/devices/<deviceId>.json.gz   one per device; only that device ever writes it
/v1/books/<sha256>.<ext>         the book files
/v1/covers/<sha256>.jpg          covers (so custom covers travel, and no device re-renders them)
```

- Each device writes **only its own file**, so devices never write over each other. Book and cover files are named by content, so two devices uploading the same book write identical bytes.
- A device file holds the device's whole merged view, with a time on every field. A new device can start from any one file, and merging is order-independent and repeatable.
- `v1` is the format version. A device that finds a newer format stops syncing and says “Update Simply Reader on this device.”

Device file (gzipped JSON):

```js
{
  format: 1, device: { id, name, platform, app }, writtenAt,
  books: {
    [hash]: {
      fileName, ext, size, addedAt, removedAt,          // removedAt > addedAt = removed
      title, author, format, length, spineColor,         // from the book
      custom:      { v: { title, author }, at },         // the user's edits: one time each
      customCover: { v, at }, collections: { v: [...], at },
      position:    { cfi, fraction, chapter, at },       // at = posAt (§6)
      finishedAt:  { v, at },
      annotations: { [annId]: { ...annotation, at, deleted? } },
      bookmarks:   { [bmId]:  { ...bookmark,  at, deleted? } },
      lastOpened
    }
  },
  stats: { [deviceId]: { days: { [day]: { ms, pages } }, books: { [hash]: ms } } },
  goals: { v: { dailyMinutes, yearBooks }, at }
}
```

## 6. Merge rules (`sync.mjs`)

| Data | Rule |
|---|---|
| Book present or removed | Compare `addedAt` and `removedAt`, using the newest of each across devices; the later one wins. Re-adding a removed book brings it back. A highlight made after the removal doesn't. Tombstones (records that a book was removed) are tiny and kept forever, so a device that was offline for months can't bring a removed book back. |
| Position | The newer `posAt` wins. That gives the latest page, not the furthest. |
| `custom`, `customCover`, `collections`, `finishedAt`, goals | Each has its own time, and the newer one wins. If two times are equal, the higher `deviceId` wins, so every device reaches the same result. |
| Highlights, notes, bookmarks | Merged by id: the newer `at` wins, and a deleted one stays deleted until it's edited again. |
| Stats | Each device's counts are kept separately. Merging takes the larger value for each device and day; totals are the sum over devices. Nothing is counted twice, even when files are read twice. |
| Metadata from the book (title, cover, length) | Any copy will do; they come from identical files. |

**Change times come from one place.** `stampChanges(prev, data, now)` in `rules.mjs` runs in `library-upsert` and in the Android adapter:
- It compares each synced field with the stored value and sets `entry.sync.at[field] = now` for the ones that changed.
- It compares highlight and bookmark lists by id and records updates and deletions in `entry.sync`.
- Main sets `entry.sync`; it isn't in `LIBRARY_FIELDS`, so the renderer can't write it.

**Ids for highlights and bookmarks:** new ones get an `id` (random, 12 hex). Existing ones get one derived from `created` and `cfi`, so every device derives the same id for the same old highlight.

**`posAt` is the one time the renderer sets**, because only the renderer knows why the position moved:
- It's set on real page turns and jumps.
- It's **not** set for the first relocate after `view.init`, a layout change (the `layoutKey()` check that already exists for page counting), or a font change.
- Add `posAt` to `LIBRARY_FIELDS` and send it from `queuePosition` (`app.js:2320`).

Without that, opening a book on the PC would stamp its old position as new and overwrite the phone's newer one.

**Legacy data** (from before sync):
- `posAt` = `lastOpened`, and `addedAt` = `added`.
- Highlight `at` = `created`.
- Field times = 0, so any real edit wins.

## 7. Sync cycle

**Pull:**
- When it runs:
  - at start;
  - on window focus (desktop) or resume (Android);
  - when a book is opened (waits up to 2 s, then continues without);
  - every 5 min while open;
  - on a desktop longpoll signal.
- How it reads: `files/list_folder` on `/v1/devices` the first time, then `list_folder/continue` with the saved cursor. Only changed device files are downloaded, and this device's own file is skipped. A cursor Dropbox rejects as `reset` leads to a full list.
- Merge, then apply the result locally:
  - **New book:** create the entry from the synced metadata and download the cover. The entry shows a download state until the file arrives (§8).
  - **Removed book:** the same as `library-remove` (entry, stored copy, cover), but it is **not** pushed back as a new removal. A book that's open stays open, and is removed when it's closed.
  - **Position of the open book changed:** toast “Continued on Galaxy Tab: Ch. 12, 47%” with **Go there**. The position is never moved without asking. If you keep reading here, your next page turn makes this device newer.
  - **Position of a closed book changed:** apply it silently. The next open starts there.
  - **Everything else:** applied through the same code path as local saves, and `libCache` is refreshed.

**Push:**
- When it runs: 30 s after the last synced change, and immediately on close, hide, Android pause and `flushAll()`.
- What it does: builds this device's file from the merged library and uploads it (`files/upload`, `mode: overwrite`, `mute: true`).
- It skips the upload when the gzipped bytes haven't changed.

**Desktop live updates:** while the app is open, `notify.dropboxapi.com/2/files/list_folder/longpoll` (timeout 120 s, no auth header) waits on the cursor. Its `backoff` field is respected. Reading on the phone then appears on the PC within seconds. On Android, only pulls on resume and every 5 min, plus longpoll while the app is in front.

**Clock check:** after an upload, compare Dropbox's `server_modified` with the local clock. If they're more than 2 min apart, warn: “This device’s clock is off by N minutes; sync may pick the wrong page.”

## 8. Book files

**Upload:** when a book is added (and for every existing book on first connect):
1. Check `/v1/books` (one listing, cached per pull).
2. Upload only hashes Dropbox doesn't have.
3. Files up to 150 MB go through `files/upload`. Larger ones use `upload_session/start` → `append_v2` → `finish`, in 8 MB chunks, so they can resume after a failure.
4. Read from disk as a stream, never the whole file into memory.

**Download:** stream to `books/<name>.part`, check the SHA-256, then rename. Covered by the existing leftover cleanup (`removeLeftovers()`).
- **Desktop:** downloads automatically.
- **Android:** downloads automatically on Wi-Fi. Add a setting: “Download books on mobile data” (off by default). A book not yet downloaded opens after its download, with progress shown on the cover.

**Removal:**
- The removing device deletes `/v1/books/<hash>` and `/v1/covers/<hash>.jpg` after pushing its file with `removedAt`.
- If another device re-adds the book later, it uploads it again.
- Dropbox keeps deleted files 30 days (Basic plan), which is a last-resort recovery.

**Space:**
- The free plan has 2 GB. The Sync dialog shows “Dropbox: 1.2 GB of 2 GB used”.
- On `insufficient_space`, stop uploading books but keep syncing progress. Books that couldn't be uploaded show “Not uploaded: Dropbox is full”.

**First connect with a big library:** progress “Uploading 34 of 120 books…”. Closing the app pauses it, and the next start continues.

## 9. Safety, because removal syncs

- **Removing a book:** the confirmation says “Remove from all your devices?”, the list view's multi-select included (`app.js:738`, `app.js:1077`).
- **Mass removal from another device:** if a pull would remove more than 5 books, or more than 20% of the library, ask first: “Galaxy Tab removed 40 books. Remove them here too?” If the user says no, this device re-adds them with a new `addedAt`.
- **Restore with sync on:**
  - Restore stays a local replace, then merges with Dropbox. A book missing from the backup is **not** treated as removed: only an explicit Remove creates a removal record.
  - Books removed elsewhere stay removed.
  - The restore confirmation says this.
- **Damaged files:** a damaged or unreadable device file is skipped, never merged as empty. A missing own file is simply uploaded again.
- **Device ids:** a new `deviceId` is made when sync is connected on a device. A device whose id clashes with another device's file (a copied data folder) gets a new id.

## 10. Errors

| Case | Handling |
|---|---|
| 401 expired | Refresh the token and retry once |
| 401 invalid or revoked | Status “Reconnect Dropbox”; local reading continues |
| 429 / 503 | Wait for `Retry-After` (or back off exponentially), then retry |
| Offline, timeout | Changes stay pending (the existing pending-save logic), and the next pull or push retries. Timeout after 20 s with no data, as in `fetchAllowed` |
| 409 `path/not_found` on a download | The book was removed meanwhile: merge again |
| `Dropbox-API-Arg` header | JSON with every non-ASCII character as `\uXXXX`, or Cyrillic and accented names break |

**Status icon in the header:** synced / syncing / offline / needs attention. Tooltip: “Synced 2 min ago”.

## 11. UI

**Sync dialog** (a `<dialog>`, beside Backup):
- **Connect Dropbox**, the device name (editable), and the other devices with “Last synced”.
- Space used, **Sync now**, the Android mobile-data setting, and **Disconnect**.

**Other text:**
- Toasts: “Continued on Phone…”, “3 books added from PC”, “Dropbox is full”.
- Wording follows the conventions: sentence case, typographic quotes, ellipses.

## 12. Phases

1. **Groundwork** (no visible change; desktop and Android):
   - `hash` (SHA-256), `posAt`, highlight and bookmark ids, `stampChanges` and `entry.sync`.
   - Per-device stats, keeping the current `stats.json` shape readable.
   - Smoke test and `mobile npm test` must still pass.
2. **Sync engine:**
   - `sync.mjs` and the local-folder transport.
   - Two-sandbox smoke test: an add in A appears in B with its file; a position read in B comes back to A with the toast; a deleted highlight stays deleted; a removal in A removes in B; stats aren't counted twice; a restore doesn't remove synced books.
   - A dev-only `SIMPLY_READER_SYNC_ROOT` selects the test folder.
3. **Dropbox on desktop:**
   - Sign-in, tokens, list, upload, download (including sessions), longpoll, the Sync dialog and the status icon.
   - Test against a separate Dropbox test app, never the real app folder.
4. **Dropbox on Android:**
   - Custom Tab sign-in, `Net.java` transport, Wi-Fi rule, pull on resume and push on pause.
   - Test on the SM-T590 with a test library, then PC ↔ tablet ↔ phone by hand.
5. **Polish:** mass-removal prompt wording, the space line, clock warning, resuming the first upload, and CLAUDE.md and README sections for sync.

## 13. Done when

- Reading 10 pages on the PC, then opening the book on the tablet, offers that page within a few seconds.
- A book added on the phone appears, with its cover, on the PC and tablet. Removing it on the PC removes it on both.
- A highlight made offline on the tablet appears everywhere once it's back online. One deleted anywhere doesn't come back.
- The stats dialog shows the same totals on every device, and they equal the sum of what each device recorded.
- Without Dropbox connected, the app makes no sync requests and behaves as it does now.
