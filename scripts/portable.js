// Builds SimplyReader-Portable-<version>.exe from dist/win-unpacked (run by `npm run dist`, after
// electron-builder has made the installer and win-unpacked).
//
// electron-builder's own portable target unpacks the whole app (~360 MB) into %TEMP% on every
// launch and deletes it on exit: ~4 s before anything shows, plus an antivirus scan of the new
// files each time. Its launcher can't be customised, so this one is built with the NSIS compiler
// electron-builder already uses. It unpacks a version once, into
// %LOCALAPPDATA%\Simply Reader Portable\<version>, starts the app from there and exits; later
// launches start the app straight away. Older versions' folders are removed (not while running).
//
//   node scripts/portable.js [--app <unpacked dir>] [--out <exe>]
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { execFileSync } = require('child_process')

const root = path.join(__dirname, '..')
const pkg = require(path.join(root, 'package.json'))
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null }
const appDir = path.resolve(arg('--app') ?? path.join(root, 'dist', 'win-unpacked'))
const out = path.resolve(arg('--out') ?? path.join(root, 'dist', `SimplyReader-Portable-${pkg.version}.exe`))
const icon = path.join(root, 'dist', '.icon-ico', 'icon.ico') // made by electron-builder's Windows build
const EXE = 'Simply Reader.exe'

for (const f of [path.join(appDir, EXE), path.join(appDir, 'resources', 'app.asar'), icon])
  if (!fs.existsSync(f)) throw new Error(`${f} is missing: run electron-builder --win first`)

// identifies this build, so a rebuilt copy of the same version replaces an older unpacked one
const build = crypto.createHash('sha1')
  .update(fs.readFileSync(path.join(appDir, 'resources', 'app.asar')))
  .update(String(fs.statSync(path.join(appDir, EXE)).size))
  .digest('hex').slice(0, 12)

const q = s => String(s).replace(/\$/g, '$$$$').replace(/"/g, '$\\"') // an NSIS string literal
const [major = 0, minor = 0, patch = 0] = pkg.version.split(/[.-]/).map(n => parseInt(n, 10) || 0)
const author = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name ?? ''

const archive = path.join(root, 'dist', 'portable-app.7z')
const plugins = { dir: '' } // set below, once electron-builder's NSIS plugins are found

const script = () => `Unicode true
ManifestDPIAware true
RequestExecutionLevel user
SilentInstall silent
; checking the whole file's CRC would read ~100 MB at every launch
CRCCheck off
; the app is already a 7z archive (unpacked by 7-Zip's own decoder, ~3x faster than NSIS's)
SetCompress off
!addplugindir /x86-unicode "${q(plugins.dir)}"
Name "Simply Reader"
OutFile "${q(out)}"
Icon "${q(icon)}"
VIProductVersion "${major}.${minor}.${patch}.0"
VIAddVersionKey /LANG=1033 ProductName "Simply Reader"
VIAddVersionKey /LANG=1033 FileDescription "${q(pkg.description ?? 'Simply Reader')}"
VIAddVersionKey /LANG=1033 CompanyName "${q(author)}"
VIAddVersionKey /LANG=1033 LegalCopyright "Copyright © ${new Date().getFullYear()} ${q(author)}"
VIAddVersionKey /LANG=1033 FileVersion "${q(pkg.version)}"
VIAddVersionKey /LANG=1033 ProductVersion "${q(pkg.version)}"

!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "WordFunc.nsh"

!define ROOT "$LOCALAPPDATA\\Simply Reader Portable"
!define EXE "${EXE}"

; removes the folders of older versions; one whose app is running can't lose its exe, and is
; kept. Newer ones stay: someone using two portable versions in turn would otherwise unpack
; each one again at every start.
Function RemoveOtherVersions
  FindFirst $0 $1 "\${ROOT}\\*.*"
  \${DoWhile} $1 != ""
    \${If} $1 != "."
    \${AndIf} $1 != ".."
    \${AndIf} $1 != "${q(pkg.version)}"
    \${AndIf} \${FileExists} "\${ROOT}\\$1\\*.*"
      \${VersionCompare} "$1" "${q(pkg.version)}" $R0
      \${If} $R0 == 2
        Delete "\${ROOT}\\$1\\\${EXE}"
        \${IfNot} \${FileExists} "\${ROOT}\\$1\\\${EXE}"
          RMDir /r "\${ROOT}\\$1"
        \${EndIf}
      \${EndIf}
    \${EndIf}
    FindNext $0 $1
  \${Loop}
  FindClose $0
FunctionEnd

Var START
; the folder the launcher was started in: the app starts there too, so a relative path on the
; command line (a book, --user-data-dir) means what it did
Function .onInit
  System::Call 'kernel32::GetCurrentDirectory(i 1024, t .r0)'
  StrCpy $START $0
  \${If} $START == ""
    StrCpy $START $EXEDIR
  \${EndIf}
FunctionEnd

Section
  StrCpy $INSTDIR "\${ROOT}\\${q(pkg.version)}"

  ; one launcher at a time checks and unpacks: a second double-click during "Setting up…" waits
  ; for the first (instead of deleting what it's unpacking), then finds the app ready
  System::Call 'kernel32::CreateMutex(p 0, i 0, t "Local\\SimplyReaderPortableSetup") p .r8'
  System::Call 'kernel32::WaitForSingleObject(p r8, i -1)'

  ; unpacked.txt is written last and names the build, so a cut-short or older unpack is redone
  StrCpy $1 ""
  ClearErrors
  FileOpen $0 "$INSTDIR\\unpacked.txt" r
  \${IfNot} \${Errors}
    FileRead $0 $1
    FileClose $0
  \${EndIf}

  \${If} $1 != "${build}"
  \${OrIfNot} \${FileExists} "$INSTDIR\\\${EXE}"
  \${OrIfNot} \${FileExists} "$INSTDIR\\resources\\app.asar"
    ; the copy there is running (a rebuilt version): leave it, the app passes this launch to it
    Delete "$INSTDIR\\\${EXE}"
    \${IfNot} \${FileExists} "$INSTDIR\\\${EXE}"
      Banner::show /NOUNLOAD "Setting up Simply Reader ${q(pkg.version)}…"
      RMDir /r "$INSTDIR"
      InitPluginsDir
      ClearErrors
      File "/oname=$PLUGINSDIR\\app.7z" "${q(archive)}"
      SetOutPath "$INSTDIR"
      Nsis7z::Extract "$PLUGINSDIR\\app.7z"
      Delete "$PLUGINSDIR\\app.7z"
      \${If} \${Errors}
      \${OrIfNot} \${FileExists} "$INSTDIR\\\${EXE}"
      \${OrIfNot} \${FileExists} "$INSTDIR\\resources\\app.asar"
      \${OrIfNot} \${FileExists} "$INSTDIR\\resources.pak"
      \${OrIfNot} \${FileExists} "$INSTDIR\\icudtl.dat"
        Banner::destroy
        SetOutPath "$TEMP"
        RMDir /r "$INSTDIR"
        MessageBox MB_OK|MB_ICONSTOP "Simply Reader couldn’t be unpacked to $INSTDIR. Check that the drive has about 400 MB free, then try again."
        SetErrorLevel 2
        Quit
      \${EndIf}
      FileOpen $0 "$INSTDIR\\unpacked.txt" w
      FileWrite $0 "${build}"
      FileClose $0
      Banner::destroy
      Call RemoveOtherVersions
    \${EndIf}
  \${EndIf}

  System::Call 'kernel32::ReleaseMutex(p r8)'
  System::Call 'kernel32::CloseHandle(p r8)'

  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_DIR", "$EXEDIR").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_FILE", "$EXEPATH").r0'
  \${GetParameters} $R0
  SetOutPath "$START"
  Exec '"$INSTDIR\\\${EXE}" $R0'
SectionEnd
`

;(async () => {
  const { getMakeNsisPath, getNsisPluginsPath } = require('app-builder-lib/out/toolsets/windows')
  const { getPath7za } = require('app-builder-lib/out/toolsets/7zip')
  const makensis = await getMakeNsisPath()
  plugins.dir = path.join(await getNsisPluginsPath(), 'x86-unicode')
  console.log(`  • building portable  file=${path.relative(root, out)}  build=${build}`)
  // the same archive settings electron-builder uses for its installers: Nsis7z decodes only
  // LZMA2 with the plain BCJ filter, not the BCJ2 that 7za would pick for executables
  fs.rmSync(archive, { force: true })
  execFileSync(await getPath7za(), ['a', '-bd', '-bso0', '-t7z', '-mx=9', '-mf=BCJ', '-mtc=off', '-mtm=off', '-mta=off', archive, '.'],
    { cwd: appDir, stdio: 'inherit' })
  const nsi = path.join(root, 'dist', 'portable.nsi')
  fs.writeFileSync(nsi, '﻿' + script()) // the BOM makes NSIS read it as UTF-8
  try {
    execFileSync(makensis.path, ['/V2', '/INPUTCHARSET', 'UTF8', nsi], { stdio: 'inherit', env: { ...process.env, ...makensis.env } })
  } finally {
    fs.rmSync(nsi, { force: true })
    fs.rmSync(archive, { force: true })
  }
})().catch(e => { console.error(e); process.exit(1) })
