# Changelog

Releases of Junction, which was called KiCad Collaborative up to 1.0.9. The
version here is the product version (`packaging/VERSION`), not the KiCad
version it is based on.

## 2.4.5 (unreleased)

Junction updates itself from this version on. 2.4.4 and older only say that a
new version is out, so install this one by hand once more.

### Desktop
- On Mac, use **File > New Window** to open another project. Clicking the Dock
  icon brings Junction back to the front.
- The Mac disk image now includes Calculator Tools, Gerber Viewer, Drawing
  Sheet Editor and the standalone schematic and PCB editors.
- Open a board straight from Online Projects. When a project contains several
  boards, each has its own row, with its folder path. Sync follows that board.
- In Online Projects select a project and choose **New PCB** to add a board.
  New boards get their own folder, including the first PCB in a new online
  project. Existing projects keep their layout.
- Two boards can each have a `power.kicad_sch`. New sheets stay in their
  board's folder. If an old link is ambiguous, reopen the board from Online
  Projects. Save As checks for duplicate destinations before copying sheets.
- Online project requests and incoming message parsing run in the background.
  The schematic editor updates previews one sheet at a time.
- On systems with a supported web view, Vendor Parts puts Search, My Libraries
  and the BOM in one window. Select a part to see its photo, symbol and
  footprint where available. Windows builds without WebView2 support and
  systems without a compatible web view keep the native dialogs.
- The notification popup fits the messages in it. A long list scrolls.
- Automatic updates: when a newer release is out, Junction downloads it while
  you work and installs it when you quit. A bar in the project manager says when
  it is ready; **Restart Now** installs it straight away and opens Junction
  again. **Help > Check for Updates...** looks right away.
- A release is only used after it passes a check (a signature from
  junctioneda.com over the file's size and SHA-256, checked against a key built
  into the app) and has started once on your computer. If the install fails you
  keep the version you have, the bar says why, and it tries again when you quit.
- macOS replaces Junction.app and Linux the tarball's `usr` folder. Windows asks
  for permission, then shows the installer's progress. An update waits while
  another Junction window, a standalone editor or `kicad-cli` is running.
- Files you added inside Junction's own folder are not kept by an update. Keep
  your own libraries, models and plugins in your documents folder.
- Turn it off in Preferences > Packages and Updates. Copies that cannot replace
  themselves (run from the disk image, in a folder your account cannot change,
  or built by yourself) say that a release is out and link to the download.

### Parts
- Desktop projects and linked local folders in the browser can keep PDFs in
  `datasheets/` for offline use. Direct public HTTPS links to PDF files work.
  Turn off automatic downloads in Preferences to keep using online links.
- **Auto Match LCSC** suggests parts from the name or value and the footprint.
  Review the suggestions together and apply the ones you want. Parts you
  already picked are left alone.
- In Choose Symbol and Choose Footprint, use the checkboxes under the search
  bar to show KiCad, LCSC, DigiKey, Mouser or Farnell. Narrow LCSC results to
  Basic, Preferred or Extended parts. Click **Filters** to collapse the rows
  and keep the filters active. Hiding a vendor and showing it again reuses
  the results for the current search.
- In the browser, start typing as soon as you press **A**. Loading vendor
  results keeps the symbol chooser in place.
- On desktop, confirm a vendor symbol with OK, Enter or a double-click.
  If the download fails, Junction looks for a matching saved copy and
  keeps the chooser open if it can't find one.

### Projects
- In the browser, pick a point in History and browse sheets and boards at
  that time. Choose **Back to current** to resume editing.
- With CAD enabled, opening a project in the browser takes you to Home so
  you can choose a board, part, assembly or file. Direct links still work.

## 2.4.4 (2026-12-20)

A fix for first-run library setup on computers that already have KiCad.

### Desktop
- Importing settings from an installed KiCad on first run no longer leaves the
  symbol and footprint library tables pointing at that version's libraries.
  A KiCad 9 table (one file per library) used to be looked up in the KiCad 10
  library folders (one folder per library), so no standard library loaded.
  Imported tables now point at the standard libraries in use; your own
  libraries in them are kept.
- An installed KiCad's libraries are used only when they are KiCad 10 or newer.
  When only older ones are on the computer they are used meanwhile, and
  Junction offers to download the KiCad 10 set; the tables follow it once it
  is in place.
- The price and stock chip beside a selected part is gone from the editors;
  price, breaks and stock stay in Choose Symbol and Choose Footprint.

### Downloads

| Platform | File | Notes |
|---|---|---|
| macOS (Apple Silicon, macOS 15+) | `Junction-2.4.4-macos.dmg` | Ad-hoc signed: first launch is right-click, Open. Replace the old app in Applications. |
| Windows x64 | `Junction-2.4.4-windows-x64.exe` | Installer; upgrades earlier versions in place. |
| Linux x64 (Ubuntu 24.04 LTS) | `Junction-2.4.4-linux-x64.tar.gz` | Extract anywhere, install the packages listed in `usr/share/junction/ubuntu-packages.txt` (`sudo apt install $(cat usr/share/junction/ubuntu-packages.txt)`), run `usr/bin/junction`. |

## 2.4.3 (2026-12-19)

Crash fixes from the reports 2.4.2 sent in, and price and stock in the part
choosers.

### Crash fixes
- Opening the schematic editor no longer crashes when a library table lists
  another table that leads back to it.
- A collaborator's edit to a symbol or footprint no longer crashes the app when
  one of its fields or pads was selected here.
- Export 3D Model in a jobset no longer reports an error when the output file
  name is changed.
- The schematic editor no longer crashes on a mouse event that arrives while
  its view is closing.
- Local history no longer runs out of stack on a folder link that loops back
  on itself.

### Desktop
- Choose Symbol and Choose Footprint show each vendor part's price and stock.

### Web
- Switching between the boards of a project no longer reloads the page.
- MCP: `create_pcb`, a trash for removed 3D documents, exact CAD bounding
  boxes, and schematic net integrity checks.

### Downloads

| Platform | File | Notes |
|---|---|---|
| macOS (Apple Silicon, macOS 15+) | `Junction-2.4.3-macos.dmg` | Ad-hoc signed: first launch is right-click, Open. Replace the old app in Applications. |
| Windows x64 | `Junction-2.4.3-windows-x64.exe` | Installer; upgrades earlier versions in place. |
| Linux x64 (Ubuntu 24.04 LTS) | `Junction-2.4.3-linux-x64.tar.gz` | Extract anywhere, install the packages listed in `usr/share/junction/ubuntu-packages.txt` (`sudo apt install $(cat usr/share/junction/ubuntu-packages.txt)`), run `usr/bin/junction`. |

## 2.4.2 (2026-12-13)

Crash fixes from the reports 2.4.0 and 2.4.1 sent in, the web-only tools moved
into the desktop app, and upstream KiCad merged through December.

### Crash fixes
- macOS: no more crash at start-up when junctioneda.com offers a newer board
  engine. The server also stops offering engines to 2.4.0 and 2.4.1, which
  crash on one.
- macOS 26: New Project no longer crashes after the template is chosen. macOS
  26 runs save panels out of process, and every file dialog (new project,
  embed file, new library, import) now copes with that.
- Pasting a copied symbol always gives it and its pins new ids, which fixes
  "Duplicate connectivity source identity" errors.
- Linux: the tarball brings fallback copies of the libraries it was built
  with, and the launcher uses only the ones the system lacks, so newer
  distributions such as Ubuntu 26.04 no longer abort loading the 3D viewer.
- Windows: crash reports carry each module's build stamp, so they can be
  matched to the exact build.
- Opening a library with an unreadable footprint, exporting STEP with a
  degenerate B-spline, and a zone fill deadlock on tied legacy zones no longer
  crash or hang.

### Desktop
- Tools that were browser-only now have native dialogs: Inspect > Power
  Integrity, Thermal Map, Signal Integrity (waveform, eye, DDR timing), AC
  power impedance and EM Simulation; manufacturing checks, clearance matrix,
  off-grid items and reliability; Constraint Manager and Requirements; design
  rule sets, library drift, live DRC; Tune Match Group; Fanout BGA, Retrace and
  Assign Net by Clicking; 3D Body Clearance; Part Libraries and the vendor BOM.
- Route > Autoroute in the desktop app, on the same C++ router as the browser.
- ActiveRoute and Route Multiple Tracks, Sketch Route, Route Bus and Sketch
  Placement, Route Planner and Main Path View.
- Symbol and footprint from a datasheet, Enclosure from Board, panels of
  different boards, 3D thermal simulation, Reuse Past Layout.
- Choose Symbol shows a vendor part's details next to the footprint preview,
  streams each vendor's results as they arrive and lists recently used parts.
- Stock KiCad 10 can join a Junction project live through a plugin.
- Junction's own help links, names and title block where KiCad was left over;
  the setup wizard's welcome text is no longer cut off.
- About 30 bugs from KiCad's own tracker fixed, plus upstream KiCad's fixes
  (Altium 3D bodies, Allegro and CADSTAR import, fields tables, router, DRC).

### Web
- The board is drawn with WebGL2: smoother pan and zoom on large boards, and
  the 3D viewer opens at once.
- Analysis inputs (part power, rail currents, DDR rates) are filled in from
  the design and the parts' datasheets.
- Layout Candidates, design assertions, the part price chip on the canvas, and
  the design blocks Library with a Community browser.
- Autorouter: supply tracks sized from their current, ground and power pours
  designed for high-current boards, and live progress with stop and cancel.

### Downloads

| Platform | File | Notes |
|---|---|---|
| macOS (Apple Silicon, macOS 15+) | `Junction-2.4.2-macos.dmg` | Ad-hoc signed: first launch is right-click, Open. Replace the old app in Applications. |
| Windows x64 | `Junction-2.4.2-windows-x64.exe` | Installer; upgrades earlier versions in place. |
| Linux x64 (Ubuntu 24.04 LTS) | `Junction-2.4.2-linux-x64.tar.gz` | Extract anywhere, install the packages listed in `usr/share/junction/ubuntu-packages.txt` (`sudo apt install $(cat usr/share/junction/ubuntu-packages.txt)`), run `usr/bin/junction`. |

## 2.4.1 (2026-12-02)

Vendor parts in the desktop choosers, and a fix-up for 2.4.0 found by the new
start-up tests that open demo boards on every platform.

### Desktop
- Place Symbols and Place Footprints list LCSC, Mouser, DigiKey and Farnell
  parts as a "Vendors" group of the chooser itself, as the browser does,
  instead of a separate table. Every row carries a colored tag saying where it
  comes from (LCSC, Mouser, DigiKey, Farnell, KiCad, Project, Database). The
  footprint preview draws a vendor part's footprint, and placing it keeps the
  part in the project's vendor library.
- No more "can't open file ... settings.json" error box at start-up: the
  crash-report setting was read before it had ever been saved.

Also in 2.4.0 but missing from its notes:
- Crash reports: when Junction crashes or an error escapes an action, a short
  report (the error, the recent actions, version and system; never your
  designs) is kept and sent to junctioneda.com on the next start. Turn it off
  in Preferences > Packages and Updates. An error inside an action no longer
  ends the program; the editor tells you and keeps running so you can save.
- Fixed a crash while a board opens on Linux (a background tick of the live
  collaboration tool read the board being replaced) and a crash at start-up
  on macOS when junctioneda.com offers a newer engine.

### Downloads

| Platform | File | Notes |
|---|---|---|
| macOS (Apple Silicon, macOS 15+) | `Junction-2.4.1-macos.dmg` | Ad-hoc signed: first launch is right-click, Open. Replace the old app in Applications. |
| Windows x64 | `Junction-2.4.1-windows-x64.exe` | Installer; upgrades earlier versions in place. |
| Linux x64 (Ubuntu 24.04 LTS) | `Junction-2.4.1-linux-x64.tar.gz` | Extract anywhere, install the packages listed in `usr/share/junction/ubuntu-packages.txt` (`sudo apt install $(cat usr/share/junction/ubuntu-packages.txt)`), run `usr/bin/junction`. |

## 2.4.0 (2026-12-01)

Comes after the desktop loads the same KiCad engine as the browser. 2.2.3 and
2.3.0 were built but never published; their changes are part of this release.

### Desktop
- Engine fixes reach the desktop without a reinstall. At start-up the desktop
  asks junctioneda.com for a newer build of KiCad's engine (the same build the
  web editor runs); when there is one, it is downloaded, its signature and
  files are checked, it is tried on a test board, and from then on the design
  rules check and Fill All Zones run on it in `junction-engine-host`, a
  sandboxed WebAssembly runner (wasmtime) that sees no disk and no network.
  If a newer engine fails it is set aside and the built-in engine takes over
  at once. Preferences > Packages and Updates shows the engine in use and can
  turn this off; Help > About names it too.
- KiCad's C++ is now one shared engine for the desktop and the browser. The
  web editor's DRC, zone fill, push and shove router, exporters, importers,
  netlisting and Update PCB from Schematic run the desktop's own code as
  WebAssembly (preview, behind Preferences > PCB Editor > KiCad Engine), and
  on the demo projects they give byte-identical output to this build and to
  `kicad-cli`. The router is repeatable: the same board and commands give the
  same tracks every time.
- `kicad-cli gerber convert pcb FILES -o board.kicad_pcb` turns a set of
  Gerber files into an editable board: layers from the X2 file function,
  KiCad's or Protel's names, and nets from an IPC-D-356 netlist
  (`--netlist`). The server uses it for Gerber import in the browser.
- WRL 3D models with no STEP equivalent can be converted to STEP: the
  board-load notice names them and Convert to STEP converts a same-named .wrl
  in the project folder. `kicad-cli pcb convert-model IN.wrl -o OUT.step` does
  the same from the command line, and the server uses it for the browser.
- Hidden net labels: a local, global or hierarchical label marked hidden is
  saved as hidden, drawn only under Show Hidden Fields and left out of plots.
- Named differential pairs live in the project file and show in Board Setup.
- GenCAD, PDF, DXF, schematic plot and netlist output no longer depends on the
  compiler or memory layout, and matched-length and diff pair DRC items are
  reported in board order.
- Page settings and the title block sync with everyone in the project, like
  the rest of the design. Change the paper size, title, revision, company or
  comments in Page Settings (or undo it) and the other desktop and web editors
  update live, and an edit from them reaches you the same way. A title changed
  online or pulled from GitHub is no longer left stale in a schematic or board
  that was closed at the time.
- `kicad-cli sch erc` takes `--show-all-errors` (every pin that needs a driver,
  as the ERC dialog's Show all errors) and `--progress` (each test phase as it
  starts), and the JSON report lists every item a violation names.

### Online and GitHub
- The browser editor can run KiCad's engine (above), and the MCP tools and
  Python harness reach it too: `run_checks` engine "kicad", `kicad_export`,
  `project.kicad_export()`.
- Import Gerber files as an editable board in the browser (File > Import >
  Gerber Files, MCP `import_gerbers`), and Replace converts leftover WRL models to STEP
  (with a server on this release's `kicad-cli`).
- Many new web editor and server features since 2.2.2, among them smart
  guides, rotate view, fabrication and assembly drawings, board thermal map,
  signal integrity waveforms and eyes, multi-board systems, pin planning from
  a pinout CSV, embedded components and cavities, every fab's stackups in
  Board Setup, Git sync with any host, public design blocks, the ideas board
  and docs at /docs with Cmd/Ctrl+K search.
- Signal harnesses: named bundles of nets on KiCad bus aliases, nesting, a
  Harness Connector that breaks a harness out on any sheet (Tools > Signal
  Harnesses..., Place > Harness Connector).
- Database libraries in the browser: the server connects to the parts database
  a project's .kicad_dbl names (PostgreSQL, MySQL/MariaDB, SQL Server, SQLite,
  ODBC on servers built with it) and its parts show in Add Symbol and Add
  Footprint. Passwords live in encrypted Project Secrets. MCP tool
  database_libraries.
- PLM webhooks: each release and release state change is posted to the
  project's webhooks, signed with HMAC-SHA256 (File > PLM Webhooks...; MCP
  releases webhook actions).
- AR Inspect: the board drawn over the live camera, with part and net search,
  flip and freeze (Inspect > AR Inspect).
- Printed electronics crossover check with dielectric patches, and Simulink
  (.m) export from the simulator.
- Plugin dialogs in the web editor draw their main button (Run, OK, and the
  like) in the editor's own primary style in both light and dark themes. In
  the dark theme it was a light grey block with white text, so the label was
  nearly invisible. A disabled main button now looks like any other disabled
  button.
- The plugin catalog keeps showing KiCad's plugins when KiCad's repository is
  down. The server keeps the last list it read in the database, so it survives
  restarts, tries a failing download again before giving up, and refreshes in
  the background with a growing pause. While the repository is not answering,
  the catalog says so and shows when its list was last updated.
- Pushing to GitHub writes `.kicad_sch` and `.kicad_pcb` files laid out the way
  KiCad saves them. They were a single line before, so diffs and merges on
  GitHub were useless. Projects already linked show those files as changed
  once, until the next push.

### Downloads

| Platform | File | Notes |
|---|---|---|
| macOS (Apple Silicon, macOS 15+) | `Junction-2.4.0-macos.dmg` | Ad-hoc signed: first launch is right-click, Open. Replace the old app in Applications. |
| Windows x64 | `Junction-2.4.0-windows-x64.exe` | Installer; upgrades earlier versions in place. |
| Linux x64 (Ubuntu 24.04 LTS) | `Junction-2.4.0-linux-x64.tar.gz` | Extract anywhere, install the packages listed in `usr/share/junction/ubuntu-packages.txt` (`sudo apt install $(cat usr/share/junction/ubuntu-packages.txt)`), run `usr/bin/junction`. |

## 2.2.2 (2026-11-22)

### Desktop
- Choose Symbol finds vendor parts. Type an LCSC number (C1550762), a
  manufacturer part number or words, and the LCSC, Mouser and DigiKey parts
  that match are listed under the libraries, as in the web editor. Pick one to
  see its symbol; placing it keeps the symbol and its footprint in the
  project (`collab-libs/LCSC.kicad_sym` and `LCSC.pretty`, added to the
  project's library tables) with its LCSC, MPN and Manufacturer fields, so
  Update PCB finds the footprint. Needs signing in to Junction.
- The unconnected-pin circle goes away as soon as a wire reaches the pin, and
  comes back as soon as the wire is removed or undone, on every symbol
  including power symbols. Before, the old circle stayed until the symbol was
  selected (the same bug upstream KiCad fixed on 2026-11-20), and edits from
  collaborators never repainted it at all.
- About and Help say Junction: Help, About Junction; the About tab describes
  Junction, based on KiCad 10 (KiCad's credits are kept), with links to
  junctioneda.com and the source on GitHub. Report Bug opens Junction's issue
  tracker, and KiCad's Donate entries are gone.
- File, Start Collaboration Session is now **Add Collaborators...**: on a
  project that is not shared yet it puts it online, on a shared one it copies
  an invite link. Copy Share Link is now Copy Invite Link. The web editor's
  menus say the same.

### Downloads

| Platform | File | Notes |
|---|---|---|
| macOS (Apple Silicon, macOS 15+) | `Junction-2.2.2-macos.dmg` | Ad-hoc signed: first launch is right-click, Open. Replace the old app in Applications. |
| Windows x64 | `Junction-2.2.2-windows-x64.exe` | Installer; upgrades earlier versions in place. |
| Linux x64 (Ubuntu 24.04 LTS) | `Junction-2.2.2-linux-x64.tar.gz` | Extract anywhere, install the packages listed in `usr/share/junction/ubuntu-packages.txt` (`sudo apt install $(cat usr/share/junction/ubuntu-packages.txt)`), run `usr/bin/junction`. |

## 2.2.1 (2026-11-17)

### Import from another EDA
- EasyEDA Pro 2.x projects saved as `.eprj` open like `.epro`, with every
  sheet, the board's layer stack and names, footprints, tracks, vias and
  zones.
- EasyEDA Standard schematics keep their reference designators (U8, R11 ...)
  instead of showing "U", "R", and Standard backup zips import the schematic
  as well as the board.
- On EasyEDA Pro boards the outline layer is named for EasyEDA's board
  outline, not "Multi-Layer".
- Imported multi-sheet schematics link their sheets by file name, so the
  hierarchy (and its netlist) opens in KiCad; they used to point back to
  the folder the design was imported from.
- EasyEDA Pro net names on wires connect across every sheet, as in EasyEDA,
  so the schematic's nets match the board's.
- `kicad-cli import` takes an Altium project (`.PrjPcb`): all its schematic
  sheets come in as one design, together with its board. The web's "Import
  from another EDA" uses it for Altium designs with several sheets.

### Downloads

| Platform | File | Notes |
|---|---|---|
| macOS (Apple Silicon, macOS 15+) | `Junction-2.2.1-macos.dmg` | Ad-hoc signed: first launch is right-click, Open. Replace the old app in Applications. |
| Windows x64 | `Junction-2.2.1-windows-x64.exe` | Installer; upgrades earlier versions in place. |
| Linux x64 (Ubuntu 24.04 LTS) | `Junction-2.2.1-linux-x64.tar.gz` | Extract anywhere, install the packages listed in `usr/share/junction/ubuntu-packages.txt` (`sudo apt install $(cat usr/share/junction/ubuntu-packages.txt)`), run `usr/bin/junction`. |

## 2.2.0 (2026-11-17)

### Desktop
- Up to date with upstream KiCad master (merged 2026-11-17): every editor
  carries KiCad's latest fixes and features, built and tested on all three
  systems before it landed.
- Collaborators' cursors move live: presence takes a fast lane through the
  server and is sent every frame, and each peer's pointer is replayed at the
  pace it actually moved, so it no longer jumps or lags behind.
- Junction tells you when a newer version is out. At start-up it asks
  junctioneda.com for the newest release, and if it is later than yours a
  notice offers Download (straight to the file for your system), View
  Details, Remind Me Later and Skip This Version. Turn it off in
  Preferences, Packages and Updates, or in the first-run wizard, whose
  update checkbox now does what it says.

### Downloads

| Platform | File | Notes |
|---|---|---|
| macOS (Apple Silicon, macOS 15+) | `Junction-2.2.0-macos.dmg` | Ad-hoc signed: first launch is right-click, Open. Replace the old app in Applications. |
| Windows x64 | `Junction-2.2.0-windows-x64.exe` | Installer; upgrades earlier versions in place. |
| Linux x64 (Ubuntu 24.04 LTS) | `Junction-2.2.0-linux-x64.tar.gz` | Extract anywhere, install the packages listed in `usr/share/junction/ubuntu-packages.txt` (`sudo apt install $(cat usr/share/junction/ubuntu-packages.txt)`), run `usr/bin/junction`. |

## 2.1.4 (2026-11-15)

### Desktop
- The library download says what it is fetching, how much of the whole it
  has and how long it still takes ("Downloading symbols: 21 of 61 MB, about
  40 s left"), short enough to read in the editors' status bar too.
- No more "Error loading library ... not found" warnings for standard
  libraries that are not on the computer yet: while they can be downloaded
  or are downloading nothing is reported, and warnings shown before are
  cleared when the download starts and when it ends. The symbols and
  footprints are downloaded first, the project templates last.
- A 3D model fetched for the viewer is kept for good: it is saved into the
  library folder on this computer (3dmodels/<Library>.3dshapes, beside the
  downloaded symbols and footprints), so it is downloaded once and is there
  for every project afterwards. Models fetched by earlier versions are moved
  over the first time they are used.
- The editors' status bar gives a background job's text room for a full
  line, so the download progress is readable there too.
- Downloaded standard libraries are also registered when the library table
  already lists libraries of your own (they are added beside them).
- A "download again" that is cut short continues at the next start, like a
  first download.

### Downloads

| Platform | File | Notes |
|---|---|---|
| macOS (Apple Silicon, macOS 15+) | `Junction-2.1.4-macos.dmg` | Ad-hoc signed: first launch is right-click, Open. Replace the old app in Applications. |
| Windows x64 | `Junction-2.1.4-windows-x64.exe` | Installer; upgrades earlier versions in place. |
| Linux x64 (Ubuntu 24.04 LTS) | `Junction-2.1.4-linux-x64.tar.gz` | Extract anywhere, install the packages listed in `usr/share/junction/ubuntu-packages.txt` (`sudo apt install $(cat usr/share/junction/ubuntu-packages.txt)`), run `usr/bin/junction`. |

## 2.1.3 (2026-11-15)

### Desktop
- Works on a computer with no KiCad installed: when no symbol or footprint
  libraries are found, Junction offers to download the standard KiCad
  libraries and project templates (about 60 MB) and uses them at once, without a restart.
  Preferences, Download Standard Libraries does the same later.
  The archives come from the Junction server (checked against their
  SHA-256, and continued in the middle of a file after an interruption) and
  from the KiCad library repositories when it cannot deliver.
  A download cut short by closing Junction, sleep or a lost connection
  continues at the next start from what it already has; a failed connection
  is retried by itself until it works (waiting up to a minute between
  tries).
  The download runs in the background, so you keep working while it runs:
  the status bar of the project manager and of the editors shows how far it
  is, the notifications say when it starts and when the libraries are ready,
  and Preferences, Download Standard Libraries shows the progress with Try
  Now and Stop Download. Until the download has finished its symbols and
  footprints are not in the choosers (the editor says so), and they appear
  there by themselves afterwards.
- The project manager program itself is named Junction on every system
  (Junction inside the Mac app, junction.exe on Windows, Junction on Linux
  with a Junction desktop entry and icon), so Activity Monitor, Task Manager
  and system messages say Junction instead of kicad. Settings stay where
  they were.
- Changes an assistant proposes through the MCP server now show in the board
  and schematic editors: a bar names the proposal with Show (draws it over the
  design), Details, Accept and Reject, and File, Proposed Changes brings it
  back. An accepted proposal lands as one edit that undo takes back.
- An assistant's highlight shows its note under its name tag.
- A project that came online without its footprint library folders gets them
  written back from its boards when it is opened, the way Export Footprints to
  Library does, so the rules check no longer warns "footprint not found in
  library" for every part. The next sync stores them with the project.
- 3D viewer: standard library models that are not on this computer are
  fetched several at a time before the board's parts are loaded, instead of
  one by one. A cached file that is not a model is fetched again.
- Publishing a project that is larger than an online project can hold says so
  before anything is sent.
- The message that a local copy went to Junction's own data folder has a
  button that shows the folder.

### Web
- 3D viewer: the parts named in the status line (closest model used, plain
  shape) are links that select the part on the board.
- Footprint editor, Footprint Properties, 3D Models: Use Closest Library Model
  finds the model in KiCad's 3D library that comes closest to the footprint.
- Vendor parts: stock and price say which vendor they are from.
- Opening a schematic no longer raises a page error that stopped the other
  sheets' nets from being read.
- Upload: when a project names libraries or 3D models of its own that were
  not among the uploaded files, the upload dialog lists them and takes the
  missing files or the project folder to add them.
- One file of an online project can now be 200 MB (was 30 MB) and a project
  500 MB (was 100 MB). Uploads are written to disk as they arrive instead of
  being held in memory. A file or project over the limit is refused before
  the upload starts, with its size and the limit; saving a document that
  large no longer fails at 50 MB.

### Checks
- A "Loads in desktop" run on every server change makes a blank project,
  every template, and demo projects downloaded with rebuilt libraries and
  after edits, and opens each file with the desktop's own reader.

### Downloads

| Platform | File | Notes |
|---|---|---|
| macOS (Apple Silicon, macOS 15+) | `Junction-2.1.3-macos.dmg` | Ad-hoc signed: first launch is right-click, Open. Replace the old app in Applications. |
| Windows x64 | `Junction-2.1.3-windows-x64.exe` | Installer; upgrades earlier versions in place. |
| Linux x64 (Ubuntu 24.04 LTS) | `Junction-2.1.3-linux-x64.tar.gz` | Extract anywhere, install the packages listed in `usr/share/junction/ubuntu-packages.txt` (`sudo apt install $(cat usr/share/junction/ubuntu-packages.txt)`), run `usr/bin/junction`. |

## 2.1.2 (2026-11-15)

Desktop fixes found by opening online projects end to end, and 3D models that
show without a KiCad installation.

### Desktop
- 3D viewer: a standard library model that is not on this computer is fetched
  from the server once and kept in the user cache, so boards show their parts
  without KiCad's 3D library installed. When KiCad's library has no model
  under that name, the closest one is used. A part whose model cannot be had
  at all is drawn as a generic box instead of bare pads.
- An online project whose footprint library table names an empty project
  library no longer reports "Footprint library ... not found" on every open.
- A project that was uploaded without its project symbol library gets the
  library written back from the schematic's own copies of the symbols when it
  is downloaded.
- When the projects folder cannot be written (macOS not allowing Documents),
  the local copy of an online project goes to Junction's own data folder and a
  message says where, instead of the download failing.
- The browser page shown after signing in has Junction's look and a button to
  close the tab.
- A font whose licence forbids embedding is reported once per project, not on
  every open.
- When the server refuses an upload (a file over the size limit), the message
  says why.

### Web and assistant
- The 3D view shows the closest library model for a part whose own model is
  missing, looks up a model by the footprint's name when the footprint names
  none, and says in the status bar which parts were replaced.
- New edit `assign_models` and harness call `board.assign_models()` write the
  closest model into the footprint.

### Downloads

| Platform | File | Notes |
|---|---|---|
| macOS (Apple Silicon, macOS 15+) | `Junction-2.1.2-macos.dmg` | Ad-hoc signed: first launch is right-click, Open. Replace the old app in Applications. |
| Windows x64 | `Junction-2.1.2-windows-x64.exe` | Installer; upgrades earlier versions in place. |
| Linux x64 (Ubuntu 24.04 LTS) | `Junction-2.1.2-linux-x64.tar.gz` | Extract anywhere, install the packages listed in `usr/share/junction/ubuntu-packages.txt` (`sudo apt install $(cat usr/share/junction/ubuntu-packages.txt)`), run `usr/bin/junction`. |

Symbol and footprint libraries are not bundled; point the library tables at an existing KiCad 10 install.

## 2.1.1 (2026-11-15)

A small desktop fix on top of 2.1.0.

### Desktop
- Opening an online project into a folder Junction may not write to (for
  example Documents on macOS before you allow it) now stops with one message
  that names the folder and says how to allow it. Before, the download left an
  empty folder and a list of "can't open file" errors.

### Downloads

| Platform | File | Notes |
|---|---|---|
| macOS (Apple Silicon, macOS 15+) | `Junction-2.1.1-macos.dmg` | Ad-hoc signed: first launch is right-click, Open. Replace the old app in Applications. |
| Windows x64 | `Junction-2.1.1-windows-x64.exe` | Installer; upgrades earlier versions in place. |
| Linux x64 (Ubuntu 24.04 LTS) | `Junction-2.1.1-linux-x64.tar.gz` | Extract anywhere, install the packages listed in `usr/share/junction/ubuntu-packages.txt` (`sudo apt install $(cat usr/share/junction/ubuntu-packages.txt)`), run `usr/bin/junction`. |

Symbol and footprint libraries are not bundled; point the library tables at an existing KiCad 10 install.

## 2.1.0 (2026-11-14)

A desktop update with new features since 2.0.0. It reads and writes the same
files as 2.0.0, so people in a project can update one at a time.

### Desktop
- Online Projects is a docked pane in the project manager instead of a modal
  dialog: shown by default, toggled from the left toolbar, View > Panels and
  File > Online Projects. A This Project card says whether the open project is
  local only or synced, with its live session state.
- WakaTime: the editors send heartbeats like WakaTime's own plugins, set up in
  Preferences > Common > WakaTime. Works with WakaTime, Hackatime, Wakapi or any
  WakaTime-API server, reads and keeps `~/.wakatime.cfg`, and uses wakatime-cli
  when it is installed.
- Fonts: every Google Font is in the font list and downloads when picked; a
  font missing on this computer is fetched while the app runs and the text is
  redrawn without a restart. Fonts only you have are shared with the project so
  collaborators draw the same letters, and stored glyph outlines are kept on
  load and on copy.
- Collaborator cursors are bigger, with a filled name tag.

### Files
- Saving keeps KiCad 9 and 10 boards and schematics readable by KiCad 9 and 10.
  Fixed: boards with a layer stackup were raised to a newer format, KiCad 9
  boards were written with nets by name, zones lost their fill thickness flag,
  teardrops lost their ids and old plot layer selections were renumbered.
- A file stamped by a newer KiCad opens when everything in it is known; an
  unknown construct still stops the load, so nothing is dropped silently.
- No more notice when an older KiCad file opens, since it is saved back at its
  own version.

### Web editor and server (already live)
- Many more KiCad dialogs and tools in the browser: Board Setup with an editable
  stackup, Zone Manager, Teardrops, Cleanup Graphics, Remove Unused Pads,
  Geographical Reannotate, Repair Board, Net Inspector, hierarchy-wide ERC,
  inter-sheet references, KiCad's menu bars, mouse and touchpad preferences.
- WakaTime heartbeats from the browser editor, GitHub sync through the
  "KiCAD Junction" GitHub App, and router and placement improvements for
  AI-designed boards.

### Packaging
- The macOS DMG is now built in CI with Windows and Linux, and every release
  run installs and launches all three builds on clean machines before it
  publishes.
- The Linux tarball runs from wherever it is extracted (2.0.0 looked for its
  libraries and data under /usr), and lists the Ubuntu packages it needs in
  `usr/share/junction/ubuntu-packages.txt`.

### Downloads

| Platform | File | Notes |
|---|---|---|
| macOS (Apple Silicon, macOS 15+) | `Junction-2.1.0-macos.dmg` | Ad-hoc signed: first launch is right-click, Open. Replace the old app in Applications. |
| Windows x64 | `Junction-2.1.0-windows-x64.exe` | Installer; upgrades 2.0.0 or KiCad Collaborative in place. |
| Linux x64 (Ubuntu 24.04 LTS) | `Junction-2.1.0-linux-x64.tar.gz` | Extract anywhere, install the packages listed in `usr/share/junction/ubuntu-packages.txt` (`sudo apt install $(cat usr/share/junction/ubuntu-packages.txt)`), run `usr/bin/junction`. |

Symbol and footprint libraries are not bundled; point the library tables at an existing KiCad 10 install.

## 2.0.0 (2026-11-12)

First release since 1.0.9. It is a major version because the desktop app is
now built on a much newer KiCad (2782 upstream commits, through 2026-11-10),
so a 2.0 client can write things into a shared project that a 1.0.9 client
cannot read. Everyone in a project should update together. Files you open
still keep the format version they came with unless an edit needs a newer one.

### New name
- KiCad Collaborative is now Junction. The app, the installers, the web editor
  and the repository (github.com/notaroomba/junction) carry the new name. Your
  settings, sign-in, online projects and the kicad-collab:// links are unchanged.

### Web editor
- The browser editor went from a viewer to a full editor that follows KiCad's
  own tools and dialogs: schematic and board editing, the interactive router
  (drag, differential pairs, length tuning), zones and zone fill,
  DRC and ERC, custom rules, Properties panel, context menus and hotkeys.
- Symbol Editor and Footprint Editor, with library management, the Footprint
  Wizard and KiCad library access (Choose Symbol / Choose Footprint).
- Fabrication outputs from the browser: Gerbers, drill files, placement, BOM
  and plots, checked against kicad-cli on the demo boards.
- 3D viewer, SPICE simulation with ngspice, and the Simulation Model Editor.
- Board autorouter (Route > Autoroute) with differential pairs, impedance from
  the stackup, length matching, signal domains and ground via fences.
- Vendor parts: search LCSC, Mouser and DigiKey and place the symbol and
  footprint, with saved part libraries.
- Plugins: a Plugin Manager with one catalog for built-in, KiCad and community
  plugins, sandboxed and permissioned, including KiCad IPC and Python plugins.

### Projects, sharing and history
- Stored online projects with a web home: blank projects, starter templates,
  stars, Trash and public projects.
- Roles and sharing: a comment-only role, view and comment links that open
  without an account, and per-project permissions.
- Version history and branches on the server, and a visual compare of versions.
- Design review: comment threads pinned to parts and nets.
- GitHub repository sync for online projects: connect, import, push, pull and
  an item-level merge that shows what changed inside each file.

### Desktop
- Merged upstream KiCad master. About says "based on KiCad 10".
- Keep working offline and merge when the connection comes back.
- The History panel lists versions and follows them live, and File has
  Compare Versions.
- Comment threads carry their part or net and their pins follow it.
- Presence carries each selected item's anchor, so a peer's drag is ghosted at
  the exact offset.
- One folder syncs with one online project.
- Fixed two crashes when a tuning pattern is regenerated.

### AI and scripting
- MCP server: any AI model or service that speaks MCP can open, read and edit
  your online projects, with consent and the project's roles enforced.
- Python harness: design by script (`run_python` over MCP) with live drawing,
  schematic blocks drawn like a datasheet application circuit, board routing,
  zones, keepouts and layout checks.
- The in-editor chat is gone. An assistant works on a project through MCP.

### Packaging
- Windows and Linux builds need glslang, spirv-tools, the Vulkan headers and
  SQLite now (upstream's new renderer and database library backend). macOS
  also needs spirv-cross.

## 1.0.9 (2026-09-19)

Wires, symbols and fields sync and preview correctly between two desktop
clients. See the GitHub release for the full notes.
