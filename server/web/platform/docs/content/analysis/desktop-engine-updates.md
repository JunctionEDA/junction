---
title: Engine updates on the desktop
summary: The desktop app fetches newer builds of KiCad's engine at start-up and runs the design rules check and zone fills on them, so engine fixes reach you without a reinstall.
section: analysis
order: 9
new: true
where: Preferences > Packages and Updates; Help > About; Inspect > Design Rules Checker; Edit > Fill All Zones
keywords: [engine, wasm, webassembly, update, desktop, drc, zone fill, wasmtime, bundle, signature, rollback, built-in engine]
---

The web editor and the desktop app run the same C++ engine for the design rules check, zone fills, the router and the exporters (see [KiCad's engine in the browser](/docs/analysis/kicad-engine)). The browser always gets the newest build of it. The desktop app now does too: when junctioneda.com has a build of the engine that is newer than the one your desktop app was installed with, the app downloads it at start-up and runs its checks and fills on it. A fix to the engine reaches the desktop the same day it reaches the browser, without a new installer.

There is nothing to switch on. When there is no newer engine, the desktop keeps using its own, which is the fastest.

## What runs on a newer engine

| Command | What runs on the newer engine |
| --- | --- |
| Inspect > Design Rules Checker | Every test except Schematic Parity and the footprint library checks, which need your schematic and your libraries and run on the built-in engine as before. The markers, their places, the rule they name and their exclusions are the same as the built-in engine would make. |
| Edit > Fill All Zones (and Refill zones before DRC) | The zone fill, with the teardrops rebuilt first. The result is one undo step, as before. |

The engine runs on the board as it is in the editor, including changes you have not saved, with your project's rules and custom rules file.

## How it is kept safe

- **Signed.** Every engine build is signed by junctioneda.com. The app checks the signature against a key built into it, and checks every file of the download against the signed list. A download that does not match is thrown away.
- **Checked before use.** A new build is tried on a small test board right after it is downloaded. It is only used if it answers with the interface your app speaks and finds the errors it must find.
- **Sandboxed.** The engine runs in a separate program (`junction-engine-host`) inside a WebAssembly sandbox. It cannot see your disk or the network: the board and its settings are handed to it, and the results come back to the editor.
- **Rolled back on failure.** If a newer engine stops, crashes or cannot read a board, the app sets it aside and goes back to its built-in engine straight away, and the check or fill you asked for runs on the built-in engine instead. A build that was set aside is never used again; a later build is tried when it comes out.

## Preferences

**Preferences > Packages and Updates > Use newer engines from junctioneda.com** turns this off. The line under it says which engine is in use and, when one was set aside, why. **Help > About > Copy Version Info** also names the engine in use.

Engine builds are kept in your user cache folder, under `engine`. Deleting that folder is safe: the app goes back to its built-in engine and fetches the newest build again at the next start.

## For AI tools

The MCP's `run_checks` (with `engine: "kicad"`) and `kicad_export` answer with `engine_build`, the build of the engine that ran on the server. It is the same build a desktop app fetches, so its results are what an up-to-date desktop reports.

## Speed

The newer engine runs as WebAssembly, which is slower than the built-in engine compiled for your computer, and it takes about 0.7 seconds to start for each check. The first start of a newly downloaded build also compiles it once, which takes about a minute in the background at start-up. Measured on KiCad's demo boards:

| Board | DRC, built-in | DRC, newer engine | Fill, built-in | Fill, newer engine |
| --- | --- | --- | --- | --- |
| pic_programmer | 0.15 s | 1.0 s | 0.23 s | 1.1 s |
| CM5 Minima | 0.9 s | 2.8 s | 2.5 s | 4.9 s |
| video | 0.6 s | 2.7 s | 3.3 s | 6.3 s |
| Tiny Tapeout demo | 1.7 s | 4.5 s | 1.9 s | 4.5 s |
| Jetson AGX Thor baseboard | 11 s | 29 s | 24 s | 46 s |
| vme-wren | 17 s | 39 s | 41 s | 71 s |

Large boards take about two to three times as long. The built-in engine is used whenever it is as new as the fetched one.
