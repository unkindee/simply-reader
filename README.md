# Simply Reader

A calm, fast desktop e-book reader for Windows and Linux (Fedora, Linux Mint and other distributions). It opens **EPUB, MOBI, AZW3/AZW, KF8/PRC, FB2/FBZ, CBZ and PDF** files, keeps your library in one place, and remembers where you stopped in every book.

It's designed like ink on paper. The app itself is black and white, so the book stays the brightest thing on the screen. Red only ever marks your place: how far you've read, the chapter you're in, a bookmark. Pages look like a printed book, with running heads at the top and page numbers at the foot.

**[Download the latest version](https://github.com/unkindee/simply-reader/releases/latest)**: for Windows, an installer or a portable `.exe` that runs without installing; for Linux, a `.rpm` (Fedora), a `.deb` (Linux Mint, Ubuntu, Debian) or an AppImage; for Android tablets and phones, an `.apk`.

![The Simply Reader library: the book you're reading with where you stopped, your other books in progress, collections and goals in the side rail](docs/screenshots/library.png)

- [Screenshots](#screenshots)
- [Install](#install)
- [Features](#features)
  - [Your library](#your-library)
  - [Reading](#reading)
  - [Looking things up](#looking-things-up)
  - [Highlights, notes and bookmarks](#highlights-notes-and-bookmarks)
  - [Reading stats and goals](#reading-stats-and-goals)
  - [Backup and restore](#backup-and-restore)
  - [Sync between devices](#sync-between-devices)
  - [PDFs and comics](#pdfs-and-comics)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [Where your data lives](#where-your-data-lives)
- [Privacy](#privacy)
- [Run from source](#run-from-source)
- [Credits](#credits)

## Screenshots

*The books shown are public-domain classics from [Standard Ebooks](https://standardebooks.org).*

| | |
|---|---|
| ![Two-page reading view in the sepia theme, with running heads, page numbers and time left](docs/screenshots/reader.png) | ![Highlights in two colours and the selection pop-up, in the dark theme](docs/screenshots/highlights.png) |
| **Reading**: two pages like an open book, real page numbers, chapter marks along the progress line, and time left based on your reading speed | **Highlights and notes**: four colours, plus Copy, Look up and Search on any selection |
| ![Dictionary pop-up for the word “resentment”](docs/screenshots/lookup.png) | ![The settings panel beside the pages](docs/screenshots/settings.png) |
| **Look up**: the dictionary and Wikipedia in one pop-up, next to the word | **Settings**: a panel beside the pages, which make room for it. Changes apply to this book or to all books |
| ![Bookshelf view with book spines on a wooden shelf](docs/screenshots/bookshelf.png) | ![List view with collections, progress and last read](docs/screenshots/list.png) |
| **Bookshelf view**: spines coloured from each cover | **List view**: details at a glance, with multi-select |
| ![Reading stats: today's minutes, this year's books as covers, and a 14-day chart](docs/screenshots/stats.png) | ![Book info for Dracula in a panel beside the library](docs/screenshots/book-info.png) |
| **Reading stats and goals**: today's minutes, the books you finished this year, and a 14-day chart | **Book info**: description, details, length and your time spent, in a panel beside your books |
| ![Contents with page numbers, chapters already read dimmed and the current chapter marked](docs/screenshots/contents.png) | |
| **Contents**: set like a printed contents page, with the page each chapter starts on and where you are | |

## Install

Download from the **[Releases page](https://github.com/unkindee/simply-reader/releases/latest)**.

### Windows

| File | What it does |
|---|---|
| `SimplyReader-Setup-<version>.exe` | Installs the app, adds a Start-menu entry, and registers it as the "Open with" app for e-book files. You can choose the install folder. Installing a newer version over an older one keeps your library. |
| `SimplyReader-Portable-<version>.exe` | Runs without installing. The first start of each version unpacks the app into `%LOCALAPPDATA%\Simply Reader Portable` (a few seconds); later starts are immediate, and older versions' copies are removed. Your library is still kept in `%APPDATA%\Simply Reader`. |

The app isn't code-signed yet, so Windows SmartScreen may warn the first time you run it: click **More info → Run anyway**. After that, new versions install from the app: when one is out, the library offers **Update**, downloads it from GitHub and checks it, then **Restart now** closes the app, updates it and opens it again (the installed app is updated in its folder; the portable `.exe` is replaced by the new one beside it and the old one goes to the Recycle Bin). When you build from source, the same files appear in `dist/` (the installer is named `Simply Reader Setup <version>.exe` there).

### Linux

| File | For | How |
|---|---|---|
| `simply-reader-<version>.x86_64.rpm` | Fedora and other RPM-based distributions | `sudo dnf install ./simply-reader-<version>.x86_64.rpm` |
| `simply-reader_<version>_amd64.deb` | Linux Mint, Ubuntu, Debian | Double-click it, or `sudo apt install ./simply-reader_<version>_amd64.deb` |
| `SimplyReader-<version>-x86_64.AppImage` | Any distribution, without installing | Make it executable (`chmod +x`) and run it |

The `.rpm` and `.deb` add Simply Reader to the app menu and to **Open with** for e-book files, and they're removed like any other package (`sudo dnf remove simply-reader`, `sudo apt remove simply-reader`). The AppImage doesn't register **Open with**. If it doesn't start, install FUSE 2 support (`sudo apt install libfuse2t64` on Mint 22 and Ubuntu 24.04, `sudo dnf install fuse-libs` on Fedora). On Mint and Ubuntu, prefer the `.deb`, which also sets up the security sandbox the app runs in.

The Linux packages aren't signed yet either.

### Android

`SimplyReader-<version>.apk` installs on Android 9 or later, on tablets and phones (allow installs from your browser or file manager when asked). Android 8 can stay on 1.1.4. When a new version is out, the library offers **Update**: the app downloads it from GitHub, checks it and opens Android's installer (the first time, Android asks you to allow installs from Simply Reader). Installing a newer version over an older one keeps your library. From 1.1.4 the app is signed with its permanent key, which earlier versions accept as an update, so no reinstall is ever needed. On phones the library and the reader are laid out for a narrow screen.

Double-clicking a book while Simply Reader is already open opens it in the same window.

## Features

### Your library

The library has a **side rail** on the left and your books on the right.

- **The side rail** lists:
  - *All books*, *Reading*, *Not started* and *Finished*, each with how many books it holds.
  - **Your collections**. Add one with **New collection**, put books in it from their ⋯ menu (*Collections…*), and right-click a collection to rename or delete it.
  - **Reading stats**.
  - At the bottom: your **reading goals**, whether **sync** is on and when it last ran, and a menu (the sliders button) with the **theme** (Light, Sepia, Dark, Black), **Backup & restore** and **Sync**.
- **The book you're reading** is at the top of the library: its cover, the chapter you stopped in, the first words of the page you were on, time left, and **Continue reading**. Up to three other books you're reading are listed beside it under **Also reading**.
- **Three views**, switched with the buttons above the books:
  - **Covers**: a grid of high-resolution covers. Under each one, a thin red line shows how far you've read, or it says *Finished* with the date, or *Not started*.
  - **Bookshelf**: books as spines on wooden shelves. Each spine's colour comes from its cover and its thickness from the book's length. A ribbon marks books you're reading, and hovering over a spine shows the cover.
  - **List**: one row per book with its title and author, collections, progress and when you last read it.
- **Search and sort**: search by title or author. Sort by recently read, recently added, title, author or progress.
- **Select several books** in list view:
  - Tick the checkboxes, Shift-click to select a range, or use the header box (or Ctrl+A) to select everything shown.
  - Remove the selected books in one go from the bar at the bottom, or with Delete.
- **Book info** (⋯ → *Book info*, or ⓘ in the reader's Contents drawer) opens in a panel beside your books. While it's open, click another book to see its info, or double-click to open it. It shows:
  - The cover, description, publisher, publication date, language, subjects, series, ISBN and collections.
  - **Pages and words** (the word count comes from the book's text).
  - **Your time spent reading** the book, and your **highlight, note and bookmark** counts.
- **Edit details** (⋯ → *Edit details…*): change a book's title, author or cover.
  - **Find online** suggests matching titles, authors and large covers from Apple Books and Open Library; click one to use it.
  - Your edits stay, even when the book is reopened.
- **Adding books**: **Add books** → *Choose books…* (Ctrl+O) or *Import a folder…* (adds every e-book in a folder and its subfolders), drag and drop onto the window, or double-click a file in Explorer.
- **Books are copied into the library.** Every book you add is copied into the app's own folder, so you can move or delete the original. Removing a book from the library deletes only that copy, never your original file.

### Reading

- **Layout**: one or two pages side by side, or one continuous scroll. In two-page mode you read the left page, then the right.
- **Settings panel** (the **Aa** button): opens beside the pages, which make room for it, so you see each change as you make it. In a narrow window it opens over the page.
- **Text**: font (including the bundled *Literata*, made for reading on screens, and the very legible *Atkinson Hyperlegible*), size, line spacing, margins, line width, justification, hyphenation, and an option to override the book's own colours. On Linux, the font list shows the fonts installed on your system.
- **Per-book settings**:
  - Each book remembers its own font, size, spacing, margins, layout and PDF zoom, so a PDF and a novel never fight over one setting.
  - **Apply changes to** at the bottom of the panel: *This book*, or *All books* to change your defaults. Choosing *All books* for a book with its own settings makes them your new defaults. **Reset this book to your defaults** undoes a book's own settings.
  - Theme, page-turn style, page numbers and the progress bar are shared by all books.
- **Like a printed book**: the book's title and the chapter run along the top of the pages, and in two-page mode the pages sit side by side like an open book.
- **Real page numbers**:
  - Shown under each page, plus "Page 45–46 of 312" at the bottom.
  - They're counted in the background for your actual window size and font, so they're exact, and they're recounted when the layout changes.
  - A chapter ending on a left page doesn't create a phantom page.
- **Go to page** (Ctrl+G, or click the page number at the bottom left): jump to any page, and use **Back** to return to where you were.
- **Page-turn effects**: a 3D page flip with shading, a slide, or none.
- **Time left**: "12 min left in chapter, 6 h 40 min in book", based on *your* reading speed, which the app learns as you read.
- **Progress bar**: a thin line at the bottom with a mark where each chapter starts and a red marker where you are; drag it to move through the book. It can stay hidden until you point at the bottom of the window (*Hide the progress bar until pointed at* in the settings).
- **Distraction-free**: the toolbar fades while you read and comes back when you move the mouse. Click the middle of a page (or press `I`) to hide the toolbars; F11 or `F` for full screen.
- **Footnotes** open in a small pop-up next to the text instead of jumping away. **Go to note** opens the note where it appears in the book.
- **Click a picture to zoom**:
  - Maps, illustrations and diagrams open full screen.
  - Zoom with the mouse wheel, double-click or +/−; drag to move around.
  - Esc or a click beside the picture closes it.
- **Search inside the book** (Ctrl+F), with every match listed with the text around it.
- **Contents** (`T`), set like a printed contents page: the page each chapter starts on, the chapters you've read dimmed, and the current one marked with the page you're on and the time left in it.
- **Links**: links inside a book work, and Alt+← takes you back.

### Looking things up

Select a word or phrase and click **Look up**:

- **Dictionary definitions** from Wiktionary, in the book's language when available, otherwise in English.
- **Wikipedia summaries** for names, places and phrases, with a link to the full article.
- Switch between **Dictionary** and **Wikipedia** at the bottom of the pop-up; names and phrases open on Wikipedia first.

### Highlights, notes and bookmarks

- **Highlights** in four colours (yellow, green, blue, pink): select text and pick a colour.
- **Notes** of any length on any passage. Passages with notes get a dotted underline; click one to read or edit its note.
- **Bookmarks**: Ctrl+B or the bookmark button. A red ribbon hangs over a bookmarked page.
- The **Notes** tab lists all highlights and notes, and **Export…** saves them as a Markdown file.
- The selection pop-up also has **Copy**, **Search in book** and **Look up**.

### Reading stats and goals

**Reading stats**, in the library's side rail, shows:

- **Goals**:
  - **Daily goal**: minutes a day, for example "20 min of 30", with how many of the last 7 days you met it.
  - **Yearly goal**: books a year, for example "8 books of 24". The books you finished this year appear as covers, with an empty space for each one still to read, and you see whether you're ahead of or behind schedule.
  - Set them with quick choices (10/20/30/60 minutes, 12/24/52 books) or any number.
  - A short message appears the moment you reach today's goal while reading.
  - Both goals are also shown at the bottom of the side rail.
- **A 14-day chart** of reading time, with a dashed line at your daily goal: days that met it are dark, today is red. Hover over a day to see its time and pages.
- Your time read in the last 7 days, your reading streak, and pages read today.

Reading time counts only while a book is open, the window is visible, and you're actually reading; breaks over 5 minutes don't count.

### Backup and restore

**Backup & restore** is in the menu at the bottom of the side rail (the sliders button):

- **Back up now** saves everything in one `.zip` file: your books, reading positions, highlights, notes, bookmarks, collections, covers, edited details, per-book settings, book info, reading stats, goals and settings.
- **Automatic backup**: once a week, to a folder you choose. A OneDrive or Dropbox folder (on Linux, Dropbox or Nextcloud) keeps a copy off your computer. The 5 newest are kept.
- **Restore** replaces your library with a backup. Your current library is saved first, so a restore can always be undone.
- **New computer or empty library?** Click **Restore a backup** on the empty-library screen (or *Backup & restore* in the side rail's menu) to bring everything back in one step.

### Sync between devices

**Sync** opens from the sync line at the bottom of the side rail, or from the menu beside it. Sync uses a Dropbox app of your own: create one at dropbox.com/developers/apps (Scoped access, App folder, the `files.metadata.read`, `files.content.read`, `files.content.write` and `account_info.read` permissions, and the redirect URI `http://localhost:53682/`), then paste its app key into the Sync dialog on each device. Connect each device (computer, tablet, phone) to the same Dropbox account, and they keep the same library:

- Books added on one device appear on the others; a book removed on one is removed everywhere (removing many at once asks first).
- Reading positions, highlights, notes, bookmarks, collections, edited details and custom covers follow you. If you read further on another device while a book is open, a note offers to go there.
- Reading stats and goals count every device's reading, once.
- One device is the **main device** (a computer, by default): when two devices change the same thing before they sync, its version is kept. The exception is a device's first sync: if you read further on it, more recently, before connecting it, it keeps its page and the others follow.
- After you restore a backup, newer changes from your devices come back. Books and highlights you had removed on that device since the backup return on all of them.
- Simply Reader only sees its own folder in your Dropbox (**Apps › <your app's name>**). Disconnecting keeps everything on the device.

### PDFs and comics

- PDFs use Mozilla's pdf.js:
  - They get the table of contents (from the PDF's outline), search, text selection, highlights and notes.
  - **Fit page / Fit width / zoom**: Ctrl+ and Ctrl−, Ctrl + mouse wheel, Ctrl+0 to fit.
  - Optional **dark pages**, which invert the colours but keep the hues.
- Scanned PDFs that are only images can be read, but can't be searched or have text selected.
- Font and spacing settings don't apply to PDFs and comics, because their layout is fixed.

## Keyboard shortcuts

**While reading**

| Key | Action |
|---|---|
| ← → (or `H` / `L`) | Page to the left or right |
| ↑ ↓ / PgUp PgDn / Space, Shift+Space | Previous or next page |
| Mouse wheel | Turn pages (or scroll a zoomed-in PDF) |
| Click the left or right edge of the page | Turn the page |
| Home / End | Start or end of the book |
| Click the middle of the page / `I` | Hide or show the toolbars |
| `T` | Table of contents |
| Ctrl+F | Search inside the book |
| Ctrl+G | Go to page |
| Ctrl+B | Bookmark this page |
| Ctrl+ / Ctrl− / Ctrl+0 | Text size (or PDF zoom) bigger, smaller, reset |
| Ctrl + mouse wheel | Same as Ctrl+ / Ctrl− |
| Alt+← / Alt+→ | Back and forward after following a link |
| F11 or `F` | Full screen |
| Esc | Close a pop-up or panel, then leave full screen, then return to the library |

**In the library**

| Key | Action |
|---|---|
| Ctrl+O | Add books |
| Ctrl+A | Select all shown books (list view) |
| Delete | Remove the selected books (list view) |
| Esc | Clear the selection, close a menu, or close the book info panel |

On Linux, Ctrl+Q quits Simply Reader.

**In the picture viewer**

| Key | Action |
|---|---|
| + / − / 0 | Zoom in, zoom out, fit to screen |
| Arrow keys | Move around a zoomed picture |
| Esc | Close |

## Where your data lives

Everything is in one folder: `%APPDATA%\Simply Reader\` on Windows, `~/.config/Simply Reader/` on Linux.

| Item | Contents |
|---|---|
| `library.json` | Your books, positions, highlights, notes, bookmarks, collections, per-book settings and book info |
| `settings.json` | Default reading settings, reading goals, backup options and window size |
| `stats.json` | Reading time per day and per book |
| `books\` | The copies of your books |
| `covers\` | Cover images |
| `backups\` | Copies saved automatically before each restore |
| `sync.json`, `sync-cache.json` | Sync settings and what the other devices last sent (only when sync is on; the Dropbox sign-in is stored encrypted) |

A backup made on Windows restores on Linux, and the other way round.

The app used to be called *Inkleaf Reader*. On its first start, Simply Reader moves the old `%APPDATA%\Inkleaf Reader\` folder to its new place, so nothing is lost.

DRM-protected Kindle and Adobe books can't be opened; only DRM-free files work.

## Privacy

Simply Reader works offline. The window that shows your books has no network access at all. Only these features go online, and only when you use them:

- **Look up** sends the selected word to Wiktionary and Wikipedia.
- **Edit details → Find online** sends the title and author to Apple Books and Open Library.
- **Sync**, once you connect it, sends your books and library to your own Dropbox (its app folder only).
- **New versions:** once a day the app asks GitHub which version is the latest, and says so above the library when there's a newer one. On Windows and Android, **Update** downloads it from GitHub and installs it when you say so (Linux opens the download page). Nothing about you or your books is sent. Turn it off with **Tell me when there’s a new version** in the menu at the bottom of the side rail.

## Run from source

```
npm install
npm start          # run the app
npm run dist       # build the installer and portable exe into dist/
npm run dist:linux # on Linux: build the AppImage, .deb and .rpm into dist/
```

Close any running copy of Simply Reader before `npm run dist`, otherwise the build can't replace the files. The Linux packages are built on Linux (the `.rpm` needs `rpmbuild`, from the `rpm` package). Developer notes on how the app works inside are in [`CLAUDE.md`](CLAUDE.md).

## Credits

- Book engine: [foliate-js](https://github.com/johnfactotum/foliate-js) (MIT), in `vendor/foliate-js`, with a few small local patches (listed in `CLAUDE.md`).
- PDF rendering: [pdf.js](https://mozilla.github.io/pdf.js/) by Mozilla (Apache 2.0), bundled with foliate-js.
- Fonts, all under the SIL Open Font License (`src/renderer/fonts/`, each with its `OFL.txt`):
  - **Atkinson Hyperlegible** and **Atkinson Hyperlegible Next** by the Braille Institute (book text and the interface).
  - **Literata** by TypeTogether for Google (headings and book text).
- Online services, used only on request: Wiktionary and Wikipedia (Wikimedia), Apple Books search, Open Library; GitHub for the version check.
