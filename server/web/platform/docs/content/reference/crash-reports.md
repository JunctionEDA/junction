---
title: Crash reports
summary: When the desktop app crashes or runs into an internal error, it saves a short report and sends it so the bug can be fixed. What a report holds and how to turn sending off.
section: reference
order: 8
new: true
where: Preferences > Packages and Updates > Send crash reports to junctioneda.com
keywords: [crash, crash report, quit unexpectedly, error, bug, internal error, diagnostics, privacy, telemetry]
---
When the Junction desktop app crashes, or an error inside the editor would have closed it, it writes a **crash report** so the problem can be found and fixed.

## An error no longer closes the editor

Most errors happen inside one action, such as a click in a dialog. Junction now records the error, tells you once with an **internal error** message, and **keeps running**, so you can save your work. Save soon after you see that message, and if something looks wrong, reopen the board.

A real crash (the operating system stops the program) still closes it. The report is written before it closes.

## What a report holds

- What went wrong: the error's type and text, or the signal for a crash.
- For a crash, the stack: the functions that were running.
- The last actions you ran, by name (tools, dialogs opened, editors loaded).
- The Junction version, build, operating system and which editor it was.

A report never holds your schematics, boards, libraries or project files. An error's text can name a file it was reading.

Reports are kept in the `crash-reports` folder of Junction's cache folder (for example `~/Library/Caches/kicad/10.99/crash-reports` on macOS, `~/.cache/kicad/10.99/crash-reports` on Linux and `%LOCALAPPDATA%\kicad\10.99\crash-reports` on Windows). Each is a text file you can read.

## Sending

On its next start the app sends the waiting reports to junctioneda.com, without your sign-in, and deletes each one it sent. Reports older than 30 days are deleted unsent.

To stop sending, open **Preferences > Packages and Updates** and untick **Send crash reports to junctioneda.com**. Reports are still saved on your computer.

> [!note]
> The maintainers read the reports on the server's admin page and with the MCP `crash_reports` tool, which marks each bug open, fixed (with the version the fix ships in) or ignored. A bug marked fixed opens again if a report arrives from that version or a later one.
