# The FreeCAD add-in, tested in a real FreeCAD

Two tests. Both work with every FreeCAD the add-in supports.

**The model side, without a screen** (about 10 seconds): the board built and read back, updated under an enclosure,
edited, undone, saved and opened again.

    freecadcmd server/mcad/tests/freecad_geometry.py        # exit code 1 when a check fails; ONLY=undo,keep picks tests

**Real clicks** (about 3 minutes): sign in, pull, move, push, review, pull again, two boards, an enclosure, broken
connections, missing rights, and a picture of every window in the light and the dark theme. It needs Xvfb, openbox,
xdotool, scrot, Playwright's Chromium, and a Junction server on a test database (as `scripts/collab-e2e.mjs` starts it).

    export E2E_BASE=http://127.0.0.1:8099 E2E_PG_URL=postgres://... E2E_JWT_SECRET=testsecret
    export FCRIG=/tmp/fcrig                                  # homes, logs and pictures (FCRIG/shots) go here
    export FCRIG_VERSIONS='{"v11": [62, "/opt/freecad-1.1/bin/freecad"]}'     # name -> display, program
    python3 clicks.py v11 --start                            # starts FreeCAD with this worktree's add-in, then all parts
    python3 clicks.py v11 edit undo                          # single parts in the one that runs (each needs `pull` first)

`rig.py` has the helpers (the mouse, the open window's text, the Junction side, a proxy that breaks the connection),
`bridge.py` runs inside FreeCAD, `start.sh` gives it a screen and a home of its own, and `browser.sh` with
`signin.cjs` is the person's browser. FreeCAD greys Junction's commands while a sketch is open: close it first.
