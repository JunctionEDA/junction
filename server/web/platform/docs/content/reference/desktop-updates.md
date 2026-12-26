---
title: Desktop app updates
summary: The desktop app downloads each new release in the background, checks it, and installs it when you quit. Restart Now installs it straight away. How it works and how to turn it off.
section: reference
order: 7
new: true
where: Preferences > Packages and Updates > Download updates in the background and install them when Junction quits
keywords: [update, auto update, automatic updates, upgrade, new version, install, restart, release, download]
---
The Junction desktop app keeps itself up to date. When a new release is out, it downloads it while you work and installs it the next time you quit, so menus, dialogs and every other part of the app reach you without visiting the downloads page.

## What you see

1. At start-up Junction asks junctioneda.com whether there is a newer release. The download runs in the background; its progress shows in the status bar's background jobs.
2. When the download has been checked, a message says **Junction X is ready to install**.
   - **Restart Now** quits Junction, installs the update and opens Junction again. Unsaved work is asked about first, as on any quit; cancelling that also cancels the restart.
   - **Later** keeps working. The update installs when you quit Junction, and you are not asked again for that version.
3. The next time Junction opens, it is the new version.

| System | What the install does |
|---|---|
| macOS | Puts the new **Junction.app** in place of the one you run, usually in Applications. |
| Windows | Runs the new installer silently into the same folder. Windows asks for administrator permission, as it does for any install. |
| Linux | Replaces the **usr** folder of the extracted release tarball with the new one. |

## Safety

A download is only installed after it passes a check: junctioneda.com signs a description of each release file (its name, size and SHA-256 as GitHub reports them), and the app checks that signature against a key built into it and the file against the description. A file that fails is deleted and never run. If an install fails twice, Junction stops trying and shows the usual **new version** message with a link to the downloads page.

## When it does not install by itself

Junction falls back to the **new version** message, with a link to download the release yourself, when:

- the update setting is off (below),
- Junction runs from its disk image or from a folder your account cannot change, such as a system-wide Linux install,
- it is a build you made yourself rather than a release,
- you chose **Skip this version** on that message for that release.

## Turning it off

Open **Preferences > Packages and Updates**:

- **Check for Junction updates on startup** turns the check off altogether.
- **Download updates in the background and install them when Junction quits** turns off the automatic download and install, and keeps the message that a new version is out.

> [!note]
> Releases before 2.4.5 only show the message. Install 2.4.5 or newer once by hand, and updates come by themselves from then on.

**Use newer engines from junctioneda.com**, on the same page, is separate: it updates the desktop's checks and zone fills without a new release.
