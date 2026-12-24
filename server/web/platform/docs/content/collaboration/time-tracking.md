---
title: Time tracking (WakaTime)
summary: Send heartbeats to WakaTime, Hackatime or Wakapi and see the time spent on each project.
section: collab
order: 7
new: true
where: Preferences → Common → WakaTime, and the Time page
keywords: [wakatime, hackatime, wakapi, time, hours, heartbeat, tracking, coding time]
---
Junction can send your editing time to WakaTime, or to a WakaTime-compatible server such as Hackatime or Wakapi.

![The Time spent page](collab-time.webp)

1. Open **Preferences → Common → WakaTime** (or the **Time** page from the Junction menu).
2. Paste your API key. For Hackatime or Wakapi also set the API URL.
3. Press **Send test heartbeat** to check it works.

Junction counts time while you edit or move around a design, not while a tab sits idle. The **Time** page shows the hours per project and per person, from every client, browser or desktop.

The desktop app reads and writes the same `~/.wakatime.cfg` as other editors and uses `wakatime-cli` if it is installed.
