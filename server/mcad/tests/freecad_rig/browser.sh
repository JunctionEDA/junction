#!/bin/bash
# the person's browser for the rig: BROWSER points here; signin.cjs does what the file <rig>/browser.mode says
rig=$1; shift
echo "$(date +%s.%N) $1" >> "$rig/browser.urls"
exec env -u LD_LIBRARY_PATH -u LIBGL_ALWAYS_SOFTWARE HOME="${RIG_HOME:-/root}" node "$(dirname "$0")/signin.cjs" "$rig" "$1" >> "$rig/browser.log" 2>&1
