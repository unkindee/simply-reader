# CLAUDE.md: how Simply Reader works

Notes for an AI (or a developer) working on this codebase. The user-facing feature list is in `README.md`; this file explains the inner workings, where things live, and the rules to follow when changing them.

## What it is

Simply Reader is a desktop e-book reader for Windows and Linux (Fedora, Linux Mint), built with **Electron 45**:

- No framework, no bundler and no build step for the app code. The renderer is a single ES-module script loaded directly by `index.html`.
- The book engine is **foliate-js**, vendored in `vendor/foliate-js` and imported straight from the renderer. It parses EPUB, MOBI/AZW3/KF8, FB2, CBZ and PDF (PDF through the pdf.js bundled in `vendor/foliate-js/vendor/pdfjs`).
- The app was renamed from *Inkleaf Reader*. Migration code for the old name exists on purpose; don't remove it.

## Commands

```
npm install
npm start        # electron .
npm run dist     # electron-builder --win nsis + scripts/portable.js → dist/Simply Reader Setup <version>.exe, dist/SimplyReader-Portable-<version>.exe
npm run dist:linux # electron-builder --linux AppImage deb rpm → dist/SimplyReader-<version>-x86_64.AppImage, dist/simply-reader_<version>_amd64.deb, dist/simply-reader-<version>.x86_64.rpm
```

**Releasing a new version:** `npm version <x.y.z> --no-git-tag-version` (updates package.json and package-lock.json) → close the app → `npm run dist` → commit and push → annotated tag `v<x.y.z>` → `gh release create` with the two exes renamed to `SimplyReader-Setup-<x.y.z>.exe` / `SimplyReader-Portable-<x.y.z>.exe` (GitHub turns spaces into dots) plus a `SHA256SUMS.txt`. Publishing the release starts the **Linux packages** workflow (`.github/workflows/linux-packages.yml`), which builds the AppImage, `.deb` and `.rpm` on Ubuntu, attaches them to the release and adds their checksums to `SHA256SUMS.txt` (a few minutes later; check with `gh run list`). For an existing release, run it by hand: `gh workflow run linux-packages.yml -f tag=v<x.y.z>`. Old releases stay as they were. **Android first:** push the version commit to the `android` branch before tagging; its **Android APK** run (`gh run download <run id>`) must pass the UI check, and its APK should be installed on a device and looked at (Android-only code never runs in the desktop smoke test: 1.1.0 shipped a blank library that way). Then build and tag from the same commit, attach the release APK `SimplyReader-<x.y.z>.apk` (not the `-debug` one), put its line in `SHA256SUMS.txt` (`sha256sum --binary`, keeping the other lines) and its row in the notes' download table. It's signed with the release key (see [Android](#android)). Commits and tags use the GitHub noreply email set in this repo's git config; never the user's personal address.

- `npm run dist` fails or hangs if Simply Reader (installed or portable) is running, because it locks files. Ask the user to close it first. If electron-builder is left hanging, kill its processes.
- **The portable exe is our own launcher** (`scripts/portable.js`), not electron-builder's `portable` target, which unpacks the whole app (~360 MB) into `%TEMP%` at every launch and deletes it on exit (~4 s here, ~8 s with Defender's scan, before anything shows). The script packs `dist/win-unpacked` into a 7z archive (the settings electron-builder uses, readable by its Nsis7z plugin) and builds a silent NSIS launcher with electron-builder's own makensis. The launcher unpacks a version once into `%LOCALAPPDATA%\Simply Reader Portable\<version>`, with a "Setting up…" note. `unpacked.txt`, written last, holds a build id (app.asar hash), so a cut-short unpack or a rebuild of the same version is unpacked again. One launcher at a time checks and unpacks (a named mutex), so a second double-click during "Setting up…" waits instead of deleting the first one's files. It then starts the app with the same arguments, in the folder the launcher was started in (so relative paths on the command line still work), and exits; later launches show the library in ~0.3 s. After an unpack it deletes older versions' folders (`VersionCompare`), except one whose exe is locked (running); newer ones stay, so two portable versions used in turn don't unpack each other again. To test a packaged build away from the real library, pass `--user-data-dir=<dir>`: Electron then uses it as `userData`.
- `npm run dist:linux` runs on Linux (or in a Linux container): the `.rpm` needs `rpmbuild` (the `rpm` package). It builds for the machine's architecture; add `--x64` / `--arm64` for others. On an ARM machine electron-builder's bundled `fpm` doesn't run: install it (`gem install fpm`) and set `USE_SYSTEM_FPM=true`. Don't publish an ARM64 AppImage: electron-builder's ARM AppImage stub needs `libz.so`, which only development packages provide (the x86_64 one is fine).
- There's no unit test suite or linter. Verify changes by driving the real app: `scripts/smoke-test.js` covers the main flows (see [Testing](#testing)).
- After a user-visible change the user expects `npm run dist` to be run, so both exes are up to date.

## Files

| Path | Role |
|---|---|
| `src/main.js` (~900 lines) | Main process: window, `app://` protocol, CSP, all disk I/O (library, settings, stats, covers, stored books), backup/restore, network look-ups, IPC handlers |
| `src/preload.js` | `contextBridge` exposing `window.api` (the only bridge between renderer and main), including `api.platform` (`'win32'`, `'linux'`) |
| `src/zip.js` | Dependency-free zip writer/reader used by backups: `writeZip(dest, entries)` and `openZip(file)` → `{ names, has, read(name), extract(name, destFile) }`. Files are streamed in and out (a backup never has to fit in memory) and ZIP64 records are written past 4 GB or 65,535 files. CRC-checked, UTF-8 names, stores already-compressed files and deflates the rest |
| `src/shared/sync.mjs` | The sync engine (see [Sync](#sync-between-devices-dropbox)), shared by desktop main (dynamic `import()`) and the Android adapter: change records, merging, the Dropbox client and `createSync(host)`. Plain ESM, no Node or DOM |
| `scripts/fake-dropbox.mjs`, `scripts/sync-smoke-test.js` | A fake Dropbox (the API calls sync uses, in a local folder) and the two-device desktop sync test. Not part of the app |
| `src/shared/rules.mjs` | Library rules shared by desktop main (through `require()`) and the Android adapter: allowed library fields, putting the window's saves onto what sync changed (`ontoLatest`), goals and stats cleaning, `portableName`, look-up URLs and the book-details search ranking. Plain ESM, no Node or DOM |
| `mobile/` | The Android version (Capacitor). See [Android](#android) and `mobile/README.md` |
| `scripts/portable.js` | Builds the portable exe (run by `npm run dist`, see [Commands](#commands)). Not part of the app |
| `scripts/smoke-test.js` | Desktop smoke test, run in a sandbox (see [Testing](#testing)). Not part of the app |
| `src/files.js` | `rename()` that retries for a few seconds when Windows (antivirus, indexing, OneDrive) briefly locks a file |
| `src/renderer/index.html` | All markup: library, reader, popovers, `<dialog>`s, and the inline SVG icon sprite (`<symbol id="i-…">`) |
| `src/renderer/app.js` (~4,300 lines) | The renderer's state and most of its logic, split into commented sections (see below) |
| `src/renderer/util.js`, `shelf.js`, `image-viewer.js`, `lookup.js` | Modules app.js imports: the helpers (no app state), the bookshelf view, the picture viewer, the look-up pop-up. They import what they need from app.js (circular imports, so they must not use it while loading: only inside functions and listeners) |
| `src/renderer/styles.css` | All styles. Theme tokens are on `body[data-theme=…]`; newer features append their own block at the end |
| `src/renderer/fonts/` | Atkinson Hyperlegible (book text), Atkinson Hyperlegible Next (the interface) and Literata (headings, book text), all OFL; see its `README.md` |
| `vendor/foliate-js/` | Third-party engine, with a few local patches (see [Vendor patches](#vendor-patches)) |
| `dist/` | Build output (exes, `win-unpacked/`). Git-ignored; releases are published on GitHub as `SimplyReader-Setup-<version>.exe` and `SimplyReader-Portable-<version>.exe` |
| `docs/icon.svg` | The app icon's source: render it to the 512 px `src/renderer/icon.png` (window, installers, Linux packages; electron-builder makes the `.ico` from it). The Android launcher icon (`mobile/android/app/src/main/res/drawable/ic_launcher_*.xml`) draws the same shapes and must be changed with it |
| `docs/screenshots/` | README screenshots, taken at 1440×900 from a sandbox library of public-domain Standard Ebooks titles. Never use the user's own books or data for them |

## Process model and security

- **Main** (`src/main.js`) does all file and network access.
- **Renderer** runs with `contextIsolation`, has no Node, and is served from the custom privileged scheme **`app://reader/…`**, which maps onto the project root (`APP_ROOT`). Paths that escape the root get 403. `app://reader/__covers/<16-hex id>.jpg` is served from `COVERS_DIR`.
- **CSP** is attached to every `.html` response. Only the app's own scripts may run (book content runs in same-origin iframes, so scripts inside books are blocked). `img/font/media/style` also allow `blob:` and `data:`. There is **no `connect-src` to the internet**: the renderer cannot reach the network.
- **All network calls go through IPC to main, and only to fixed hosts:**
  - Wiktionary and Wikipedia REST (`lookup-definition`, `lookup-wikipedia`).
  - Apple iTunes Search and Open Library (`search-book-info`).
  - GitHub's API, once a day if the user allows it: the latest release (`check-update`, `RELEASES_URL` in rules.mjs; not in test runs). The window offers its page while it's newer than the running version (`checkForUpdate`, the `checkUpdates` setting in the library menu).
  - Windows and Android, on the update note's **Update** button: that release's `SHA256SUMS.txt` and its `SimplyReader-Setup-<version>.exe`, `SimplyReader-Portable-<version>.exe` or `SimplyReader-<version>.apk` from `github.com/unkindee/simply-reader/releases/download/` (redirects only to `objects.githubusercontent.com` / `release-assets.githubusercontent.com`; `fetchRelease` in main.js, `Net.download` and `Updater.java` on Android). See [Updates from the app](#updates-from-the-app-windows).
  - Cover images only from `is\d+-ssl.mzstatic.com` and `covers.openlibrary.org` (`fetch-cover-image`).
  - Dropbox, for sync only (`DROPBOX_HOSTS` in sync.mjs: `api.dropboxapi.com`, `content.dropboxapi.com`, `notify.dropboxapi.com`), with redirects refused. The sign-in page (`www.dropbox.com/oauth2/authorize`) opens in the user's browser; desktop listens for its answer on `http://localhost:53682/` (loopback only) or takes a pasted code. Cancel, closing the dialog or a new sign-in ends a sign-in still waiting (`authWait`), so the dialog is never held for the 5-minute limit.
  - All of them use the User-Agent `SimplyReader/1.0 (desktop e-book reader; Electron)`. Never put the user's email or other personal data in requests.
  - `fetchAllowed()` (`net.request`, which reports redirects; `net.fetch` can't) follows redirects by hand and every hop must stay on `JSON_HOSTS` / `IMAGE_HOSTS` (Open Library covers are served from the Internet Archive). Requests give up after 20 s; responses stop at 5 MB (JSON) or 20 MB (images). Android's `Net.java` has the same rules.
- **Path checks:** `assertBookPath()` guards every IPC that takes a book path: it rejects unsupported extensions and resolves the path. The `app://` handler serves only files inside `APP_ROOT` (checked with `path.relative`, not a string prefix).
- **Permissions:** the session refuses every browser permission except `clipboard-sanitized-write` (Copy in the selection pop-up). Add a permission to `ALLOWED_PERMISSIONS` only if a feature needs it.
- **Single instance:** a second launch sends `open-files` to the existing window. Only a main-frame navigation (a reload) marks the page as not listening: book sections are iframes, and their loads must not. Files passed on the command line at start are read by the renderer through `get-pending-files`; files from launches that arrive before the page has asked for them (the window is still being made, or reloading after a restore) join them. Launches within 300 ms are sent together, so several books opened from Explorer at once (one launch each) are all added.
- **Quitting** waits up to 5 s for saves still running (`will-quit`): the write handlers are wrapped in `tracked()`, and every `writeJSON` chain is awaited, so the position sent as the window closes reaches the disk.

## IPC surface (`window.api`)

| API | Main handler | Notes |
|---|---|---|
| `chooseFiles`, `chooseFolder` | `choose-files`, `choose-folder` | The folder import walks subfolders |
| `readBook(path)` | `read-book` | Returns `{ name, data }`. The renderer wraps it in a `File` and calls foliate's `makeBook` |
| `storeBooks(paths)` | `store-books` | Copies each book into `books/` and returns the stored paths. A byte-identical existing copy is reused; a different file with the same name becomes `name (2).epub`. Copies go through a `.part` temp file and are queued per name |
| `bookId(path)` | `book-id` | See [Ids](#ids) |
| `discardStored(path)` | `discard-stored` | Deletes a stored copy no library entry refers to (a file that was copied in but couldn't be opened), after a running backup. The renderer calls it when an import or open fails. Android: the same in the adapter |
| `library.get / upsert(path, data) / remove(id)` | `library-*` | `upsert` only copies **allowed fields** (list in main.js) and won't create an entry for a file that doesn't exist; a JPEG data-URL `cover` is written to `covers/<id>.jpg` and replaced by its `app://` URL. `remove` deletes the stored copy (only if it's inside `books/`) and the cover file, but only after `library.json` was saved (otherwise it rejects and keeps both); the files go through `exclusive()`, so a backup reading them finishes first, and are checked again then (a restore may have put another book at that path). Covers are written to a temp file and renamed |
| `settings.get / set` | `settings-*` | Reads and writes `settings.reader` (the renderer's default settings `G`) |
| `goals.get / set` | `goals-*` | `{ dailyMinutes, yearBooks }`, integers or null, sanitized by `cleanGoals` |
| `stats.get / add({ day, bookId, ms, pages })` | `stats-*` | `add` is clamped (≤ 6 h, ≤ 10,000 pages per call) |
| `backup.info / create(prefs) / pick / restore(file) / auto(opts) / setPrefs / show(which)` | `backup-*` | See [Backup and restore](#backup-and-restore) |
| `searchBookInfo`, `fetchCoverImage`, `chooseImage` | | Edit-details suggestions and custom covers (bytes come back to the renderer) |
| `lookupDefinition`, `lookupWikipedia` | | |
| `showInFolder`, `saveText`, `setFullscreen`, `capture(rect)` | | `capture` snapshots part of the window for the page-turn animation |
| `sync.info / connect(mode) / submitCode / cancel / disconnect(opts) / now(wait, retry) / set({ name, primary }) / reading(path) / answerRemoval(ok, id) / onEvent(cb)` | `sync-*` | See [Sync](#sync-between-devices-dropbox). `onEvent` gets `status`, `library`, `stats`, `goals` and `confirm-removal` |
| `getVersion()` | `app-version` | The app version (package.json), shown beside the name in the library header. Android: the installed `versionName` |
| `checkUpdate`, `installUpdate(version, onProgress)`, `restartToUpdate()` | `check-update`, `install-update`, `restart-to-update` | See [Updates from the app](#updates-from-the-app-windows). Progress comes as `update-progress` |
| `onOpenFiles(cb)`, `getPendingFiles`, `pathForFile(file)` | | Drag-and-drop uses `webUtils.getPathForFile` |
| `onSaveFailed(cb)` | `save-failed` (main → window) | A save main only logs failed (see **Writes** below); the text to show. Desktop only |

## Data on disk (`app.getPath('userData')`: `%APPDATA%\Simply Reader\` on Windows, `~/.config/Simply Reader/` on Linux)

- **`library.json`**: `{ books: { [id]: entry } }`. Rewritten on every position save, so keep big data out of it (covers are files).
- **`settings.json`**: `{ reader: G, goals, backup: { auto, folder, lastAt, lastPath, lastAutoAt, lastError }, windowBounds, windowMaximized }`.
- **`stats.json`**: `{ days: { 'YYYY-MM-DD': { ms, pages } }, books: { [id]: ms } }`.
- **`books/`**: stored copies. **`covers/<id>.jpg`**: covers, up to 800 px wide. **`backups/`**: automatic "Before restore …zip" safety copies; after a successful restore only the 5 newest are kept (`pruneSafetyCopies`, never the file just restored from; Android keeps 3). **`restore-staging/`, `restore-replaced/`, `restore-journal.json`** exist only while a restore runs (see [Backup and restore](#backup-and-restore)). Temp files a quit cut short (`books/*.part`, `covers/*.tmp`, safety-copy `.part`s) older than this start are deleted by `removeLeftovers()` (in `ready()`); an automatic backup removes its own cut-short `.part` in the backup folder. Android does the same natively (`SimplyReaderPlugin.removeLeftovers`).
- **`sync.json`** (only once sync was set up; never in backups): device id and name, `primary`, `connected`, the pasted Dropbox app key (`appKey`), the Dropbox refresh token (`token: { enc }` with `safeStorage`, `{ plain }` only where Linux has no keyring), tombstones (`removed`), goals record, the other devices' stats (`others`), the device list, the Dropbox cursor. **`sync-cache.json`**: the other devices' files as last downloaded. **`sync-tmp/`**: downloads in progress, cleared at start.
- **Writes:** `writeJSON(file, data)` serializes and coalesces writes per file (temp file flushed to disk, then renamed) and its promise rejects when the write fails. A JSON file that can't be parsed is copied to `<name>.damaged-<time>` before anything writes over it. One that exists but can't be read (still locked after a few seconds of retries, `files.readFile`) starts the session with the fallback, and `writeJSON` refuses to write over it until a restart (`unreadable`). Use it where a failure must stop the operation (restore, remove); `saveJSON` only logs the failure, as most saves did before: the data stays in memory and the file's next save writes it. Those logged failures (`logWriteError`) are also sent to the window as `save-failed`, once when a file starts failing and again only after a save of it worked (`failing`), with the reason (a full disk, no permission, a locked file): otherwise a quit would lose everything since the last save unseen. A page that isn't listening yet (starting, or reloading after a restore) gets the texts of files still failing when it calls `get-pending-files`.
- **Renderer `localStorage`** (per-machine view choices, also carried in backups as `prefs.json`): `libMode` (`covers|shelf|list`), `libFilter` (`all|reading|unread|finished|c:<collection>`), `sort`, `readingSpeed` (`{ size, ms }`). **`sessionStorage.restored`** holds the toast text shown after a restore reloads the window.

### Library entry fields

Every key the renderer may write must be in main's `allowed` list in `library-upsert`, or it is silently dropped.

| Field | Meaning |
|---|---|
| `id`, `path`, `added` | Set by main. `path` is the stored copy in `books/` |
| `originalPath` | Where the user's file was: set when the first save creates the entry of a book `store-books` just copied in (`storedFrom`), and by the legacy migration |
| `title`, `author`, `format`, `length` | From the book. `length` = the sum of section sizes in foliate "size units", used for time estimates and shelf thickness |
| `custom: { title, author }`, `customCover` | The user's edits; they win over file metadata on reopen |
| `cover`, `coverRes`, `spineColor` | Cover URL, its resolution (old low-res covers are upgraded by `upgradeCovers`), and the shelf spine colour. With `customCover` set, a save that carries a `cover` but no `customCover` keeps the user's cover (`withoutStaleCover` in rules.mjs) |
| `cfi`, `fraction`, `chapter`, `lastOpened`, `finishedAt` | Reading position and state. "Finished" = `fraction ≥ 0.995` (`FINISHED`). `finishedAt` (which the yearly goal counts) is set by a forward page turn that reaches that point (not by a jump: End, the slider, the contents, a search result; nor by a new layout) and by **Mark as finished** in a book's menu (`markFinished`: `fraction: 1`, the place in the book kept, sent after a sync so it's the newest place; a date the book has stays; offered unless the book is finished and dated). It's saved with every position save (`queuePosition`), so a failed save doesn't lose it. A finished book that's only opened, or laid out again, keeps its position: only a move the reader makes saves a place before the end (`keepFinished` in `onRelocate`), and that one is synced. A synced position with no place but read some way (marked finished where it was never opened) keeps the place another device has (`patchEntry`). Labels check “finished” before `lastOpened`: a book marked finished needn't have been opened |
| `annotations: [{ value: cfi, color, note, created, … }]`, `bookmarks: [{ cfi, label, created }]` | |
| `collections: string[]` | |
| `pagination: { key, pages: number[], prev? }` | Cached page counts per section for the last layout key, plus `prev: { key, pages }` for the layout before it (rotation, immersive mode) |
| `prefs` | The book's own reading settings (only `BOOK_KEYS` that differ from the defaults) |
| `excerpt` | `{ cfi, text }`: the first words of the page last read (`excerptAt`), shown in the library's “You stopped in…” only while `cfi` is still the entry's `cfi`. Synced inside the position record (`posValue` in sync.mjs: `v.excerpt`), so another device shows the words of the page it was moved to |
| `info` | Cached Book-info details: `{ v: INFO_V, description, publisher, published, language, subjects, series, isbn, sections, fixedPages, words }`. Bump `INFO_V` in app.js to force recomputation |
| `hash`, `storedName`, `size`, `sync` | Sync only: the file's SHA-256 (books are matched across devices by it), and the change records (`sync = { life, pos, custom, coll, fin, cover, a, b }`) written by `stampChanges` on every upsert. Never sent by the renderer; `upsert` with `posAt: true` marks a position the user moved (not one restored from the library) |
| `missing` | Recomputed by main on every `library.get` (true when the file is gone). It can end up in library.json but is never trusted from there, and backups strip it |

### Ids

`bookId = sha1(pathKey(p)).slice(0, 16)`, which means **ids are derived from the stored path**. `pathKey` lower-cases the resolved path on Windows (case-insensitive paths, the same formula as 1.0.0) and leaves it as is elsewhere. Anything that changes a book's path (legacy migration, restore) must re-key the entry, its `covers/<id>.jpg` and `stats.books[id]`. See `relocateLegacyPaths`, `migrateToStoredBooks` and `restoreBackup`.

### Loading the library in main

`loadLibrary()` = `readJSON` → `relocateLegacyPaths` (Inkleaf paths) → `migrateToStoredBooks` (entries from before books were copied in). It is memoized; IPC handlers await the same promise.

## Renderer (`src/renderer/app.js`)

### Helpers (`util.js`)

- `api`, `CAN`, `$`, `$$` (querySelectorAll as an array).
- `el(tag, props, ...children)`: `class`, `text`, `on*` listeners, other attributes; `null` children are skipped. Don't pass `false`: it would render as text.
- `icon(id)`, `plural(n, word)`, `debounce(fn, ms)` (with `.cancel()`), `perFrame(fn)`, `wait(ms)`, `toast(msg, type, ms)`.

### Sections, in file order

Search for the `// -----` headers (the bookshelf's spines and textures, the image viewer and look-up are in their own modules):

- **settings** (`DEFAULTS`, themes, `bookCSS`, per-book layering)
- **library**: renderLibrary, the desk (`renderContinue`, `renderAlsoReading`), cards and their state line (`bookState`); **list view** and its multi-select; **bookshelf** (spines, generated textures); **book info**; **edit details** and online suggestions; **filters and collections** (the side rail: `renderFilters`, `libPage`, `newCollections`); **reading statistics** (a library page, `setLibPage('stats')`); **reading goals**; **backup & restore**
- **reader**: openBook/closeBook; position persistence; relocation; **page numbers**; **image viewer**; per-section document hooks; progress footer; **page turn animation**; immersive mode; TOC; bookmarks; highlights and the selection pop-up; drawing highlights; note editor; search; panels and popovers; toolbar (including the library theme picker); pop-up placement; **footnote pop-ups**; **look-up**; **reading speed and time left**; **go to page**; keyboard; open/drop; **boot**

### Key globals

| Global | Meaning |
|---|---|
| `libCache` | `{ [id]: entry }` from `library.get()` |
| `current` | The open book `{ path, id, file, title, author, format, length }` or null |
| `view` | The `<foliate-view>` element, or null |
| `S`, `G`, `bookPrefs` | Effective, default and per-book settings (see below) |
| `statsCache` | Local copy of `stats.json`, updated immediately as you read |
| `goals` | `{ dailyMinutes, yearBooks }` |
| `pager` / `pagerCache` | Page-count state |
| `annotations`, `bookmarks` | The open book's working copies |
| `libMode`, `libFilter` | Library view state |

### Settings layering (per-book settings)

- `G` holds the defaults (persisted via `settings.set`). `bookPrefs` holds the open book's overrides (persisted as `entry.prefs`). The effective settings are `S = { ...G, ...bookPrefs }`, rebuilt by `mergeSettings()`.
- `BOOK_KEYS` lists the per-book keys: font, size, spacing, margins, width, flow, columns, justify, hyphenate, override, pdfZoom, pdfDark. Theme, pageTurn, pageNumbers and footerAuto are always global.
- **Always change settings through `setSetting(k, v)`** (or `assignSetting` + `applySettings`/`applySettingsPerFrame` for sliders). Never write `S[k]` directly. With a book open, a `BOOK_KEYS` change goes to `bookPrefs` (and is removed if it equals the default); otherwise it goes to `G`.
- Saving is debounced. `closeBook()` and backup creation call `flushBookPrefs()`.
- **Adding a new setting:** add it to `DEFAULTS`, decide whether it belongs in `BOOK_KEYS`, wire the UI in `initSettingsUI`/`syncSettingsUI`, and apply it in `applySettings`/`bookCSS`.
- Every element with `data-theme-btn` (the reader settings and the library theme picker) is wired and highlighted automatically.

### Opening a book (`openBook(path)`)

1. `closeBook()` (flushes position, reading time and per-book settings).
2. `api.bookId` and `loadFile`, in parallel. `loadFile` = `readBook` → `makeBook(File)` → `fixBookLanguage`.
3. Upsert metadata, cover fields and `lastOpened`.
4. Set `current`, load annotations and bookmarks, `bookPrefs = pickBookPrefs(entry.prefs)`, `mergeSettings()`.
5. Create the `<foliate-view>`, call `view.open(book)`, attach listeners (`relocate`, `load` → `onDocLoad`, annotation events, `link`), render TOC, bookmarks and highlights.
6. `applySettings()`, `showView('reader')`, then `view.init({ lastLocation: entry.cfi })`.

Each section of a reflowable book is its own same-origin iframe document. `onDocLoad` attaches keyboard, wheel, click (page-turn zones, immersive toggle), selection and image-zoom handlers to each one. Fixed-layout books (PDF, CBZ, pre-paginated EPUB) use `attachFxlLayer` and our own highlight layer instead.

### Page numbers

- `runPagination()` lays the whole book out off-screen in a hidden `foliate-paginator`, using a separate `makeBook` instance and the same `configureRenderer` and styles. It counts pages per section with `sectionPages()`, which ignores a trailing blank column. On every page turn the visible reader checks its own chapter the same way (`visiblePages`), measured once per layout and chapter shape (its body's `scrollHeight` and box: a late font or picture changes them), because `sectionPages` reads every line's rects. Not a `ResizeObserver` on the body: foliate has one there, and a second makes Chromium report a ResizeObserver loop. The contents' page labels (`syncTocPages`) are rewritten only when the counts or the contents change.
- The result is cached per `layoutKey()` (stage size and every text setting) in `entry.pagination` (this layout and the previous one, see `savedPagination`).
- Each `runPagination()` call cancels a count still running for another layout (`pagerJob`), so a short-lived size (Android's keyboard, a rotation and back) never replaces the real counts. On Android nothing is counted while a text field has focus (`typingOnAndroid`). Android also waits `COUNT_PAUSE` (1.5 s) after a page turn or touch before laying out the next chapter, so a long layout doesn't land on the reader's tap.
- Page numbers are only shown in paginated flow for reflowable books. PDFs use the section index.
- Two-page spreads: the left page is the lower number.

### Page-turn animation

The current view is captured through `api.capture(rect)`, overlaid as an image, the book moves underneath (`navigateAndSettle`), and the overlay animates away (flip or slide). Pagination waits while `pageAnim` or `pageCapturing` is set.

On Android the capture is native (`PixelCopy`, at CSS-pixel resolution, returned as base64), so every effect works there too. A swipe drags the page itself, so Android also sets foliate's `animated` attribute (`SWIPE_SLIDE`) and the swipe settles smoothly; `turnPage` removes it while the overlay turns. A platform without a capture would get only Slide (that attribute) and None (`pageTurnEffect()`). On Android a capture takes ~150 ms on a slow tablet, so `captureEarly()` starts it when a finger touches down on an arrow or a page-turning edge; `turnPage` uses it if it's under a second old and the page and layout haven't changed.

### Book layout

`syncBookLayout()` draws the paper on a desk when `bookLayout` is on, the flow is paginated and the book is reflowable: a two-page spread when two columns fit (landscape), and on Android otherwise a single page (`book-single`: bound on the left, unread pages stacked on the right, the chapter as the running head). Desktop keeps the full-stage layout when a spread doesn't fit.

### Reading time, speed and goals

- A 10 s ticker calls `addReading(READ_TICK)` while a book is open, the window is visible, the reader view is shown, and there was input in the last 5 min (`IDLE_LIMIT`).
- Pages are counted from page-number differences on forward turns. Every jump goes through `view.renderer.goTo` (foliate's links and history too; page turns don't), which `openBookNow` wraps to set `jumping`: a relocate meanwhile, or after a layout change (`layoutKey()`), isn't a turn. In scrolled flow the distance scrolled is counted in pages (`unitsPerPage()`), not one per pause.
- `flushReading()` sends accumulated time to `stats.add` every minute, on hide and on close.
- The reading speed (`readingSpeed` in localStorage) is learned from page turns in size units per minute and drives "time left".
- Goals: `goalStatus(which)` is the single source for goal maths (ahead or behind schedule). It's used by `renderGoals()` (the stats page) and `renderGoalStrip()` (the meters at the foot of the rail). `checkDailyGoal()` shows a toast once a day; `markGoalIfMet()` suppresses it if the goal was already met.

### Book info

`openBookInfo(b)` renders immediately from `entry.info` if `info.v === INFO_V`. Otherwise it reads the file (or uses `view.book` if that book is open), runs `readBookDetails()` (metadata plus a word count over each section's `createDocument()`), saves `info` with `library.upsert`, and re-renders. Pages come from (in order) fixed pages, the cached pagination sum for the current layout, or words ÷ 275.

### Image viewer

`hookBookImages(doc)` (reflowable books only) intercepts clicks on `img`, an SVG `image`, or inline `svg` that is at least 64 px and not inside a link. It calls `preventDefault()` so `handleDocClick` doesn't turn the page. The viewer is `<dialog id="img-viewer">`; zoom and pan are done by sizing the `<img>` and translating it (state in `iv`). Inline SVGs are serialized to a blob URL, which is revoked on close.

### Dialogs and popovers

- **Design:** “ink on paper”. The interface has no colour of its own (`--accent` is ink); `--ribbon` (red) marks only the reader's place: progress, the current chapter, a bookmark. Keep it that way.
- **Library layout:** `#rail` (filters, collections, Reading stats, goals, sync line, the sliders menu `#theme-pop` with theme, backup and sync) beside `#lib-main` (toolbar, `#lib-desk`, the books) or `#stats-page`. At ≤760 px the rail becomes a strip across the top. **Add books** (`#lib-open`) opens `#add-menu` where folders can be imported (desktop), otherwise the file picker directly.
- **Reader:** the top bar fades after `IDLE_BARS` without mouse movement (`wakeBars`, desktop only). The settings panel (`#settings`, `openSettings`) docks beside the pages (`#reader.docked`, which reflow) on wide windows and isn't a popover there: pages keep turning with it open. At ≤760 px it's an overlay, closed like a popover. `scopeAll` (“Apply changes to: All books”) sends `BOOK_KEYS` changes to `G`.
- Modal features use `<dialog>` + `showModal()`: backup, edit details, picture viewer, and book info over the reader. In the library, book info is a non-modal side sheet (`show()`, `body.sheet-docked`): a click on a card then shows that book's info, a double-click opens it. Each dialog's `keydown` **stops propagation** so the global `handleKey` (on `document`) doesn't turn pages underneath.
- Lightweight popovers (`.popover`, `hidden` attribute) are closed by `hidePopovers()` and the global `pointerdown` handler. Pop-ups placed by `placePopover` get a pointer toward their text (`.up`/`.down`, `--cx`). Register new ones in both places, and in `anyOverlayOpen()` if they should block page-turn clicks.
- foliate-view gets `position:absolute; inset:0` globally. The footnote pop-up overrides this for its embedded view.

## Backup and restore (`src/main.js`)

- **Zip layout:** `manifest.json` (`{ app: 'Simply Reader', format: 1, created, books: { [id]: zipFileName } }`), `library.json`, `stats.json`, `settings.json` (`{ reader, goals }`), `prefs.json` (renderer localStorage view prefs), `books/<file>`, `covers/<id>.jpg`.
- **`createBackup(dest)`** snapshots the library. Books whose file is missing keep their entry without a file. Books are streamed into the zip, so there's no size limit. The zip is flushed to disk before it's renamed into place (`writeZip`; a drive that can't flush, such as some network drives, is accepted), and so is every file a restore extracts (`extract`): a restore deletes the books they replace right after the swap. Android's `ZipTools` does the same.
- **One job at a time:** `exclusive(job)` queues backups and restores (the weekly timer, "Back up now", "Restore"), so no job reads files another one is writing or deleting. While `restore-journal.json` exists (a restore that couldn't finish or undo waits for a restart), backups and restores are refused: the original books are only in `restore-replaced/`.
- **`restoreBackup(file)`:**
  1. Opens the zip by reading only its index (`openZip`), and reads the JSON files from it.
  2. Saves a safety backup to `backups/Before restore <date time>.zip`, but only if the current library has books. With an empty library the renderer also skips the confirmation. The header backup button is always visible and the empty-library screen has a "Restore a backup" button, so a fresh install can restore.
  3. `stageRestore` extracts the books and covers into `restore-staging/` (checking every CRC; names validated by `backupFileOk`), re-keys every entry by its new path along with its cover and per-book stats, and writes the new JSON files there too. Any failure up to here (a damaged backup, a full disk) leaves the library untouched: the error ends with "Your library wasn't changed."
  4. Writes `restore-journal.json`, then `swapInStaged` moves `books/` and `covers/` to `restore-replaced/` and the staged folders into their place. If that fails, `swapBack` undoes it.
  5. Replaces `library`, `stats`, `settings.reader` and `settings.goals` in memory and writes them, then deletes the journal and both folders (what was replaced is in the safety copy).
  6. The renderer then restores `prefs.json` into localStorage and calls `location.reload()`. While a restore runs (`restoring`), the renderer's background cover upgrade stops.
- **Interrupted restore:** `finishInterruptedRestore()` runs before anything reads the data folder (`ready()`). If the journal exists, it finishes the swap and moves the staged JSON files into place; otherwise it deletes leftover `restore-staging/` and `restore-replaced/` folders. The journal and the staged JSON files are flushed to disk before the swap. A journal that exists but can't be parsed still means a restore was under way: the books to keep are worked out from the staged (or live) library, and if neither can be read nothing is deleted (`readRestoreJournal`). Android does the same, refuses backups and restores while the journal exists, and prunes safety copies only after a successful restore, newest first by the time in their names.
- **Automatic backup:** `autoBackupIfDue()` runs 60 s after start and every 6 h, at most weekly, into `settings.backup.folder`. It keeps the 5 newest files named `Simply Reader auto-backup YYYY-MM-DD.zip` and never touches other files. The view choices it includes (`prefs.json`) are sent to main by `shareViewPrefs()` whenever one changes.
- **When you add persistent data**, make sure it travels: library entry fields do automatically. A new `settings.json` key must be added to `createBackup` and `restoreBackup`. New files need zip entries.

## Sync between devices (Dropbox)

`src/shared/sync.mjs` does the work; desktop main and `mobile/web/api.js` each give it a **host** (library, files, network, state; the list is above `createSync`). The plan and its reasons are in `SYNC-PLAN.md`.

- **Dropbox app:** "Simply Reader Sync", scoped, App folder access, PKCE (no secret in the app). **Its app key is not in the repository** (the owner's wish): the Sync dialog asks for it once per device and keeps it in `sync.json` (`appKey`, changeable only while disconnected, checked by `validAppKey`). `DROPBOX_APP_KEY` in sync.mjs stays empty; never commit a key. Dev builds can also take `SIMPLY_READER_DROPBOX_KEY`.
- **Layout in the app folder:** `/v1/devices/<deviceId>.json` (each device writes only its own: its whole merged view of the library, goals and its own stats), `/v1/books/<sha256><ext>`, `/v1/covers/<hash>-<at>.jpg` (custom covers only; a book's own cover is made again on each device).
- **Merging:** every synced field has a record `{ at, by, pri?, base, v?, del? }`. `pickRec`: the newest wins, except that a record from the **main device** (`primary`, desktop by default, Android not) wins over a concurrent one; a record whose `base` (the newest main-device change its device had merged) is at least the main device's record supersedes it. A reading position that's newer and further on is kept all the same (`furtherOn`): what was read offline, by a tablet that missed the computer's last page or a phone not connected yet, isn't sent back. `rec()` makes a record newer than the one it replaces (`was`) even with this device's clock behind, and caps `base` at now, so a main device whose clock was once far ahead can still win later. Old entries without records get `at` from lastOpened/added and `base` 0, so the computer wins when a device first joins, except over what it never set (`neverSet`): a joining device keeps its collections, finished dates, titles and covers there. Highlights and bookmarks merge one by one; deletions are records with `del`. A book added again after its removal stays (`addedAgain`, `describeBooks`).
- **One sync** (`syncOnce`) does the small things first, so positions and notes never wait behind files:
  1. New books get their hash. This device's file goes up if something changed here (`changedHere`), beside the next step.
  2. `pull`: the other devices' files that changed.
  3. `merge`, which patches the entries (`patchEntry`). **Nothing may be awaited between this device's view and the patched entries**: a page turned or a note made in between would be put back.
  4. The window is told (`library`, `stats`, `goals`), the library saved, removals made. Who waits only for this (a book being opened, `now(wait)`) goes on here (`exchanged`).
  5. This device's file (`pushView`: only when its content changed, one write at a time).
  6. `transfer`: files down (covers, then books, the one opened last first), then up (deletions of removed books' files, covers, books smallest first). If a book or cover went up, the device file is written again: the other devices download a book only once it's in the folder, and the long-poll watches only `/v1/devices`.

  A sync asked for meanwhile writes the device file at once, beside the one running (`run`). The rest of it waits until the next file, or the next 8 MB piece of one, is done: at most once a minute (`BETWEEN_FILES`), at once when someone waits for it.
- **Files that fail** are tried one by one. A failure of that file (the hosts mark local errors `local`; Android rejects them as `LOCAL_FILE`) or a `path` error goes on with the next. Any other (a timeout, no connection, a full disk or Dropbox) stops the downloads, or the uploads, and holds that way back; “wait” holds back both. What failed waits `FILE_RETRY` (5 min), then a sync starts for it (`retryLater`); **Sync now** and Android's resume try it at once (`now(…, retry)`). Those that failed more often go last, and the failure of a file there's nothing left to do for is forgotten (`forget`). It's reported as `errorKind: 'file'` with the book's name (not shown as a failed sync); a full Dropbox and “wait” keep their own kind. A book that arrived damaged, or that this version can't open, isn't downloaded again until the folder has another file (`unusable`); one cut short in the folder is sent again. A cut-off upload of more than 8 MB goes on where it stopped (`sync.json` `uploads`). A removed book's file is deleted by the device that removed it, or a day later by any other. Desktop gives a request 60 s plus 1 s per 16 KB it sends (`dropboxHttp`). Books and covers are put into the library's folders through `exclusive()` (`intoLibrary`), because a restore swaps those folders.
- **Custom covers** from another device are recorded once they're here (`fetchCover`): one that wasn't fetched is due again at the next merge. A cover its own device never sent goes up from any device that has it.
- **Removals** are tombstones by hash. More than 5 at once (or 3 and over 20% of the library) wait for the user (`confirm-removal`); the open book is removed after it's closed (`sync.reading`, sent before its file is read). The question is asked once per set of removals (on desktop `confirm()` holds the window while syncs go on), carries an `id`, and the answer names it: an answer to a question that was replaced (more removed meanwhile) or already answered changes nothing. An approval counts for the next run only. An open question holds back the books it names, however few of them are still removed, until it's answered; only books it doesn't name ask it again, and once none of its books are removed it goes away. A book the user kept while a sync was running (between its merge and its removals) isn't removed by that sync: `removeBooks` compares each entry's `life` record with the one the merge saw. `status().removalQuestion` lets a window that missed it (a restore was running) ask it.
- **After a restore** the entries carry the backup's older records, so what was changed since comes back, from this device too (its last page and notes are in the other devices' files). The exception is what the backup has and *this* device had removed since, a book or a highlight: it's kept, with a new record, on every device. Goals that aren't those of their record (`ownGoals`) count as older than any real change.
- **The window's saves** are made over what it last had, and sync may have changed the entry since. It saves a book's whole note list, and `stampChanges` turns a note missing from it into a deletion on every device. So each save says what it was made from, `notesFrom` (the lists) and `posFrom` (`placeOf`), and both hosts' upserts put only the reader's changes onto the entry as it is now (`ontoLatest`, `mergeLists` in rules.mjs). The window takes over changed notes of the open book the same way (`takeNotes`): what's being edited there stays, and its objects stay the same ones.
- **Positions:** only a page the reader moved to is stamped (`posAt`). `onRelocate` goes by foliate's reason, caught on the renderer (`moveReason`): `anchor` means the page was laid out again (a late font or picture, a new window size) and doesn't count, except as the first report of another chapter. Stamped, it would make a page read long ago the newest one on every device. Opening a book syncs first (2 s at most). An open book is never moved: a toast offers “Go there” (`offerPlace`), unless that place is on the page shown. It stays until there's a sign of the reader here, and 12 s more. A position at the end, which may come with an older place, says “Finished on …”.
- **Stats:** each device's own `stats.json` stays as it was (and in backups); the others' come from their device files and are added by `totalStats` for the window. Goals: newest wins.
- **When:** 30 s after a change, every 5 min, when the window comes to the front (main's `focus` event, at most every 20 s), when it's hidden, before quitting (`leave()`: only what changed here, 3 s at most), and on Android on resume/pause. Desktop also long-polls `notify.dropboxapi.com` (`waitForChange`; this device's own file doesn't count). If the sync after it doesn't get past that change, the next poll waits a minute.
- **Disconnect** sets `connected` off and saves that first (if that save fails nothing has changed; a later step that fails leaves sync off, and the window is told either way). A running sync checks it (`stillOn`) after each step and between upload pieces, and stops quietly, also when its next request fails because disconnect signed out. Disconnect waits for it, and for a device-file write beside an upload, 10 s at most, before removing the device file; a write that lands after sync was turned off notes nothing (`lastPushed`, `lastSync`). Connect and Disconnect each start a new `session`: a sync still in a request from before a reconnect counts as turned off, and starts over on the new connection. A book that finishes downloading after Disconnect isn't added (`dropTemp`); desktop also deletes a download cut short, as Android does.
- **Adding a library field:** add it to `LIBRARY_FIELDS` and, if it should travel, a record in `stampChanges` and `patchEntry` (sync.mjs) and the device view.
- **Tests:** `cd mobile && npm test` (engine and adapter on a fake Dropbox). Desktop, two sandboxes and a fake Dropbox folder (`SIMPLY_READER_SYNC_FAKE=<dir>`, dev only): see the top of `scripts/sync-smoke-test.js`.

## Updates from the app (Windows)

The update note's **Update** button (`installUpdate` in app.js; `capabilities.appUpdate`, which main passes to the preload as `--sr-app-update`) works in packaged Windows copies: an installed one (`Uninstall Simply Reader.exe` beside the exe) downloads the release's installer, a portable one (started by our launcher: `PORTABLE_EXECUTABLE_FILE`, and the app runs from `%LOCALAPPDATA%\Simply Reader Portable\<version>`) its portable exe. Linux and development runs keep **Download** (the release page).

- `install-update` (main) builds the URL from the version number, downloads into `<userData>/updates/` (`fetchRelease`: GitHub hosts only, 30 s stall / 10 min limits), flushes it and checks it against the release's `SHA256SUMS.txt`; a copy that already matches is used again. There's no signature to check (the exes aren't code-signed), so the checksum file from the same release is the check. Downloads of this version or older are deleted at start (`removeOldUpdates`).
- The note then offers **Restart now** (`restart-to-update`), also when it's shown again later (`updateReady` in app.js; Android: **Install**). Portable: the new exe is copied beside the old launcher, named for its version (a launcher the user renamed is replaced under its own name), and the old one goes to the Recycle Bin. Then `HAND_OVER`, a PowerShell script written to `updates/update.ps1` (paths and options come in environment variables, never in the script or the command line), waits for this process to end, so the library is saved and the single-instance lock is free, runs the installer with `/S --updated` (electron-builder's update mode: no pages, same folder and install mode, asks for elevation if it was installed for all users) and starts the app again with this run's `--` options (`--user-data-dir` survives) and `--updated`. A failure is written to `updates/update.log`. The app quits only once the hand-over has started (`spawn` event); if it can't start, the window says so and the update stays ready.
- It must outlive the app, which rules out the obvious ways: Node puts children that aren't detached in a job object that ends them with the app, and a detached PowerShell has no console and quits at once. So a detached `cmd /d /c start "" /min "%SR_PS%" … -File "%SR_SCRIPT%"` starts it (cmd expands the paths from the environment; no `/s`, which would strip the quotes). Windows PowerShell 5.1 quirks met on the way: `@(… | ConvertFrom-Json)` is one item, not the array (the options are passed one per line instead), and a script file needs a UTF-8 BOM.
- Files the app downloads itself carry no mark of the web, so SmartScreen doesn't stop the new version (as with electron-updater).
- To test it: build an older version number (`version` in package.json, not committed), install that build or start its portable exe with `--user-data-dir=<sandbox> --remote-debugging-port=9339`, and click **Update** on the published version's note.

## Linux

Windows is the main platform and its behaviour must not change: every Linux difference sits behind `process.platform` (main) or `api.platform` (renderer), and the Windows branch keeps 1.0.0's behaviour.

- **Packaging** (`build.linux` in package.json): AppImage, `.deb` and `.rpm`; executable `simply-reader`, installed to `/opt/Simply Reader/`.
  - The top-level `desktopName` with `linux.syncDesktopName`: Electron uses `desktopName` as the window's app id / WM_CLASS (`simply-reader`), which must match the menu entry's `StartupWMClass` so docks show the right icon. Only Linux reads it.
  - File types for **Open with** are in `linux.mimeTypes`, all standard freedesktop types. Don't add `mimeType` to `fileAssociations`: electron-builder 26 then appends the type to `linux.mimeTypes` once per target (duplicates in the menu entry) and installs a MIME definition that can change file icons system-wide. `.azw` needs no entry: Linux recognises it by content as MOBI.
  - `deb.depends` replaces electron-builder's default list: it's that list plus `libasound2t64 | libasound2`. Electron needs ALSA, and with a plain `libasound2` apt on Ubuntu 24.04 may install the OSS emulation `liboss4-salsa-asound2` instead, which the app can't start with. The `.rpm` defaults are enough.
  - Never change `appId`, `productName` or the top-level `fileAssociations` for Linux reasons: the Windows installer uses them (upgrade identity, exe name, registered file types). Linux-only settings go under `linux`, `deb`, `rpm` and `appImage`. `homepage` is deliberately unset (NSIS would add it to the uninstall entry); the Linux packages take the URL from the GitHub remote.
- **Command-line files:** Linux file managers pass `file://` URIs (`Exec=… %U`); `argPath()` converts them and ignores other URIs.
- **Case-sensitive paths:** ids don't lower-case paths on Linux (see [Ids](#ids)). Stored names stay unique ignoring case (`findStored`), so `Book.epub` and `book.epub` become `Book.epub` and `book (2).epub`.
- **Backups across systems:** book names in a backup go through `portableName()` (characters Windows forbids become `_`, device names like `CON` get a `_` prefix), and restore applies it again to whatever a backup contains, so Linux backups restore on Windows and the other way round. Names that come from Windows never change. On Linux and Android, restored (and Android's imported) names are also shortened to 200 UTF-8 bytes with `fitName()` (a file name may have 255 bytes, which a long Cyrillic or Chinese title passes well before 255 characters); Windows names stay as they are.
- **Fonts:** Windows keeps the list in index.html. On Linux, `listInstalledFonts()` lists the `FONT_CANDIDATES` that are installed (sample text measured against the generic families; look-alikes that measure the same, such as Liberation Serif standing in for Times New Roman, appear once). A saved font that isn't listed is added as "(not installed)" by `showFontChoice()`.
- **Wording and keys:** the backup hint names Dropbox or Nextcloud instead of OneDrive; Ctrl+Q quits (`before-input-event` in main).
- **Testing:** install the packages in Fedora and Ubuntu containers (Ubuntu 24.04 stands in for Mint 22, which has no ARM build) and run them under `Xvfb`, with `--no-sandbox` when running as root. Read the window through `--remote-debugging-port`: the packaged app ignores the `SIMPLY_READER_*` test variables.

## Android

The Android app (`mobile/`, details in `mobile/README.md`) bundles `src/renderer`, `src/shared` and `vendor/foliate-js` unchanged into a Capacitor WebView; `mobile/web/api.js` replaces preload + main as `window.api`, on a native Java plugin. It builds on GitHub Actions (`.github/workflows/android.yml`, pushes to the `android` branch).

- **Shared code:** `app.js` and `styles.css` serve both. Android differences sit behind `api.platform === 'android'`, `api.capabilities` (read into `CAN` in app.js: `folderImport`, `showInFolder`, `dragDrop`, `pageCapture`, `autoBackup`, `appUpdate`; desktop has all but `appUpdate`, which only packaged Windows copies have; Android has `pageCapture` and `appUpdate`) and the `html.android` class for CSS. Android-only API extras are optional calls: `api.onBackButton`, `api.onPause`, `api.exitApp`, `api.setChrome`, `api.keepAwake` (screen stays on while reading, see `syncKeepAwake`), `api.ready` (the splash screen can go).
- **Rules live once:** change library rules in `src/shared/rules.mjs`, not in main.js or the adapter. A new library field goes in `LIBRARY_FIELDS` there.
- **Saves stay pending until written:** `flushPosition`, `flushBookPrefs`, `flushSettings`, `flushNotes` and `flushReading` keep what failed and retry on the next save, but only if no newer save for that book was made since (`stamp`/`isNewest`), so an older save is never written over a newer one; `flushAll()` runs when the window is hidden (and on Android's pause).
- **Restore drops `pagination`** on both platforms: page counts depend on the fonts and window of the system that made them.
- **Book references** on Android are `sr-book:<file name>`; ids are `sha1(ref)`. Desktop ids are unchanged.
- **Start and restarts:** the splash screen stays until boot calls `api.ready()` (once, when the library or the reader looks right; at most 5 s), so the half-set-up page is never seen; `MainActivity.markReady` logs how long the start took. The open book is remembered (`rememberOpenBook`, localStorage) until it's closed and reopens at the next start, so it survives Android ending the app in the background. If the page engine dies, `onRenderProcessGone` (MainActivity) restarts the window instead of letting Android close the app; a second loss within a minute closes it.
- **Updates from the app** (`Updater.java`, `installUpdate` in app.js): the URL is built from the version number in Java (the window can't pick it). The APK must match the release's `SHA256SUMS.txt`, be this package, not older, and signed with a key the installed app has (`hasSigningCertificate`); then Android's installer opens (a `FileProvider` sharing only `cache/updates/`, `REQUEST_INSTALL_PACKAGES`), asks the user (the first time also to allow installs from Simply Reader) and keeps the library. A cancelled install keeps the download for the next tap; downloads of installed versions are deleted at start. To test it, install a build of the same or an older version and call `api.installUpdate('<published version>')` over DevTools.
- **Builds:** GitHub makes a debug APK (DevTools, `run-as`) and a release APK, the one to install (no debug checks, compiled ahead of time). Both are signed alike, so they install over each other and keep the library.
- **Signing:** from 1.1.4 the release key (`SR_KEYSTORE_*` secrets; the user keeps the keystore and its password) signs with the lineage `mobile/android/signing-lineage` (`--rotation-min-sdk-version 28`), which proves it replaces the old key that signed everything up to 1.1.3, so every earlier install updates in place. Android 9 (API 28) is the oldest supported (from 1.1.5): it's the first that checks the lineage. Never lose either key; never commit either.
- **Tests:** `cd mobile && npm test` runs the adapter against a fake plugin (`test/fake-plugin.mjs`). `npx electron mobile/test/ui-check.cjs [folder]` (from the root; the workflow runs it under Xvfb before building) runs the Android build in phone and tablet-sized windows on that plugin and fails on script errors, toolbars that don't fit, and broken flows (import, shelf, opening a book, pictures, look-up, page turns, settings, the update notice), with screenshots. Run both, and the desktop smoke test, after changing shared code.

## Vendor patches

Keep these when updating foliate-js. Each is marked `(Simply Reader patch)` where it has a comment.

1. `paginator.js` `setStylesImportant`: return early if the element is gone (a document torn down mid-render).
2. `pdf.js` `createDocument` per page: a plain-text document from `getTextContent()`, so in-book search, word counts and language detection work for PDFs. Each page's text is kept, so searching again doesn't extract it again.
3. `pdf.js` `renderPage` cover render: scale to about 800 px wide (capped at 4×) for sharp library covers, drawn with `intent: 'print'` so pdf.js doesn't wait on `requestAnimationFrame` (stopped while the window is hidden or covered, which held up imports).
4. `view.js` `makeZipLoader`: a file stored without compression (fonts and pictures often are) is returned as a slice of the book file instead of being copied through zip.js. It checks the local header's signature and falls back to zip.js for anything else.
5. `pdf.js`: one `PDFWorker` is passed to every document (`pdfWorker()`; not `GlobalWorkerOptions.workerPort`, because a document destroys the worker it got from the global port, breaking any other open PDF). `render` resolves once the canvas is drawn (text and link layers follow) and never rejects, does nothing for a page already drawn at that scale, cancels an older render, draws the text and link layers into detached elements and swaps them in only if that render is still the latest (two quick zooms could otherwise both write into one layer), and caps the canvas at 2^24 pixels on Android and 2^25 elsewhere (bigger pages are stretched). `--scale-factor` changes when the new canvas is swapped in, not before, so the old text layer keeps matching the old picture during a zoom. `pdf.cleanup()` runs 30 s after the last render.
6. `fixed-layout.js`: a spread is loaded into hidden frames (`#prepare`), drawn (`#draw`) and only then shown (`#show`), so the old pages stay until the new ones are ready, and `relocate` comes after. 600 ms after a turn the next spread is prepared the same way, which makes turning to it immediate. Only the spread shown and the next one are kept; `getContents()` returns the shown spread. `#target` is the spread a turn is loading: `next()`/`prev()` count from it, so quick turns add up instead of repeating or undoing each other, and going to the spread shown drops a turn still loading. `#targetSide` is the page of `#target` being loaded: in portrait (one page shown) a quick turn goes to the other page of that spread first instead of skipping it. Going to the other page of the spread shown sets `#side` (a resize keeps it) and reports the move.
7. `paginator.js` `setStyles` and `focusView`: the `requestAnimationFrame` and `fonts.ready` callbacks check that the view still exists. Chromium holds animation frames back while the window is hidden, so they could run after the book was closed (`Cannot read properties of null (reading 'document')`).

## Testing

Never test against the user's real library (`%APPDATA%\Simply Reader`) unless they ask. Use a sandbox:

- `SIMPLY_READER_APPDATA=<dir>` (dev builds only, ignored when packaged) makes `appData` = `<dir>` and `userData` = `<dir>\Simply Reader`. `SIMPLY_READER_USER_DATA` sets only `userData`.
- `SIMPLY_READER_TEST_SCRIPT=<file.js>` (dev only) `require`s a module `async (win, app) => { … }` after the window loads, then quits the app when it resolves. Inside it:
  - Drive the UI with `win.webContents.executeJavaScript('(async () => { … })()')`.
  - Send real input with `win.webContents.sendInputEvent(...)`.
  - Take screenshots with `win.webContents.capturePage()`.
  - Replace native dialogs by assigning `dialog.showSaveDialog` / `dialog.showOpenDialog`.
  - Print lines with a prefix and grep for them.
- Example (Git Bash): `SIMPLY_READER_APPDATA="$SB" SIMPLY_READER_TEST_SCRIPT="$SB/test.js" timeout 120 npx electron . 2>&1 | grep '^TEST'`.
- **Smoke test:** `SIMPLY_READER_APPDATA="$SB" SIMPLY_READER_TEST_SCRIPT="$PWD/scripts/smoke-test.js" timeout 300 npx electron . 2>&1 | grep '^TEST'` makes synthetic books in the sandbox and checks import, opening and closing (including twice at once and during a page turn), backup and restore, two launches at once, a fixed-layout EPUB (highlights, pop-up placement on a scaled page, quick turns), the backup dialog staying open while busy, safety-copy pruning, a PDF (Go to page and Back, text layers after quick resizes, highlights), the place a highlight a few pages into a chapter is saved with, and which page moves count as the reader's (a turn into a short chapter in scrolled view does, a late font doesn't). It keeps its window in front: page turns need animation frames, and Chromium slows timers and stops animation frames in a covered or minimized window, so checks there fail on timing alone. Every line should be `TEST PASS`. Run it after changing the reader, library or backup code.
- You can also run `npx electron . --remote-debugging-port=9339` and drive the page over CDP.
- Module-scope `let`/`const` in app.js aren't on `window`. Reach state through the DOM, `window.api`, or the files on disk.
- Always look at screenshots after UI changes (light and dark themes, narrow widths).

## Conventions

- Plain modern JS (ES2023+, optional chaining, `Object.groupBy`, etc.); Chromium-only CSS is fine (`:has()`, `color-mix()`).
- Comments explain *why*, briefly. UI text is short, sentence case, and uses typographic quotes (“ ” ’) and ellipses (…).
- Styles use theme tokens (`--bg --surface --surface-2 --line --text --muted --accent --accent-text --shadow`). Never hard-code theme colours, except deliberately theme-independent surfaces such as the picture viewer's backdrop.
- Icons are `<symbol>`s in `index.html`, used as `<svg class="ic"><use href="#i-name"/></svg>` or `icon('i-name')`.
- Don't add npm dependencies to the app; small utilities (like the zip code) are written in-house.
- Keep the renderer offline. Anything that needs the network goes through a narrowly scoped IPC handler in main with a fixed host list.
- Library writes go through `api.library.upsert(path, partial)`, keyed by **path**, not id. Update `libCache[id]` too if the UI needs it before the next `refreshLibrary()`.
