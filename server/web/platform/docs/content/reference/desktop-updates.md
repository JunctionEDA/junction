---
title: Desktop app updates
summary: The desktop app downloads each new release while you work, checks it and installs it when you quit. What you see, what happens when an update does not install, and how to turn it off.
section: reference
order: 7
new: true
where: Help > Check for Updates...; Preferences > Packages and Updates
keywords: [update, auto update, automatic updates, check for updates, upgrade, new version, install, restart now, skip this version, release, download, permission]
---
The Junction desktop app keeps itself up to date. It downloads a new release while you work and installs it when you quit, so you do not have to visit the downloads page for it.

## What you see

Junction looks for a new release when the project manager opens, and once a day while it stays open. It downloads the release, checks it and gets it ready in the background. Then a bar at the top of the project manager tells you. Nothing opens over your work.

| The bar says | What you can do |
|---|---|
| **Junction X is ready. It installs when you quit.** | Nothing, or **Restart Now** to install it straight away. **What's New** opens the release notes. |
| **Junction was updated to X.** | **What's New** opens the release notes. |
| **Junction X is out. You have Y.** | [Junction does not install this one by itself](/docs/reference/desktop-updates#when-junction-does-not-install-by-itself). Choose **Install** or **Download**, or **Skip This Version** to hear no more about it. |
| **Junction X could not be installed**, and why | **Restart Now** tries again, and so does the next time you quit. After two failed tries the bar has **Try Again** instead. **Download** gets the file to [install by hand](/docs/reference/desktop-updates#when-an-update-does-not-install). |

You can close the bar. An update that is ready still installs when you quit.

**Help > Check for Updates...** looks right away and always answers, also when you have the newest version or junctioneda.com cannot be reached. It shows a version you skipped too.

## When it installs

- **When you quit**, the update goes in after Junction has closed. The next time you open Junction, it is the new version.
- **Restart Now** closes Junction, installs the update and opens Junction again. You are asked about unsaved work first, as on any quit. If you cancel there, nothing is restarted and the update installs the next time you quit.
- On Windows nothing is installed while the computer shuts down or you sign out. The update waits for the next time you quit.

| System | What happens |
|---|---|
| macOS | The new **Junction.app** takes the place of the old one. |
| Windows | Windows asks for permission, as for any installer, and a small window shows the progress. If you answer **No**, nothing is changed. |
| Linux | The new **usr** folder takes the place of the old one, in the folder you extracted Junction to. |

### With more than one window open

An update never installs under a running program. When a second Junction window, an editor you opened on its own or `kicad-cli` is still running, **Restart Now** tells you which one and changes nothing. If you quit with one open, the update waits for the next time you quit with nothing else open.

## When an update does not install

You keep the version you have. The new version is started once as a test before it takes the old one's place, and if anything goes wrong after that, the old version is put back. If the installer on Windows is cut off half-way, Junction offers to run it again.

The bar tells you why the next time you open Junction, and Junction tries again when you quit. After two failed installs it stops trying that release by itself (answering **No** to Windows counts as one). **Try Again** in the bar has another go. To install it by hand, get it from [junctioneda.com/download](https://junctioneda.com/download) and install it over the version you have, as you did the first time.

What the last install did is in the file `install.log`, in the `desktop-update` folder of Junction's cache folder: `~/Library/Caches/kicad/10.99/desktop-update` on macOS, `%LOCALAPPDATA%\kicad\10.99\desktop-update` on Windows and `~/.cache/kicad/10.99/desktop-update` on Linux.

## When Junction does not install by itself

Junction tells you about a release and leaves the rest to you when:

- the background download is turned off (below). **Install** in the bar then gets that one release and installs it when you quit.
- it runs from its disk image, or was not moved since it was downloaded (macOS then runs a temporary copy of it). Drag **Junction.app** to **Applications**.
- your account cannot change the folder it is in, such as a copy an administrator installed for everyone on macOS or Linux.
- you built it yourself.
- automatic updates are paused on our side, because a release turned out to have a problem. An update that is already downloaded then waits too.

## Turning it off

Open **Preferences > Packages and Updates**:

- **Download updates in the background and install them when Junction quits**: without it, Junction only tells you that a release is out.
- **Check for Junction updates automatically**: without it, only **Help > Check for Updates...** looks for a new release.

**Use newer engines from junctioneda.com**, on the same page, is separate: it updates the [engine for checks and zone fills](/docs/analysis/desktop-engine-updates) between releases.

## Your own files

An update replaces Junction's own folder as a whole: **Junction.app** on macOS, the install folder on Windows (usually `C:\Program Files\Junction`) and **usr** on Linux. Files you added inside it are not kept.

Projects, settings and libraries that are outside that folder are not touched. Keep your own symbols, footprints, 3D models, templates and plugins in your documents, such as `Documents/KiCad/10.99` on macOS and Windows and `~/.local/share/kicad/10.99` on Linux.

## What is sent and what is checked

The check asks junctioneda.com for the newest release. It sends your system and its version, the type of processor and the version of Junction, and nothing about you or your designs. The release itself is downloaded from GitHub.

junctioneda.com signs the size and SHA-256 of each release file. Before Junction uses a file, it checks the signature with a key built into the app and the file against what was signed. A file that does not match is never installed.

> [!note]
> Releases before 2.4.5 only show a message that a new version is out. Install 2.4.5 or newer once by hand, and updates come by themselves from then on.
