#!/bin/bash
# start.sh <name> <freecad binary> <display> [mod folder]: a FreeCAD on its own screen (Xvfb), with its own home and
# this worktree's add-in linked into its Mod folder, listening to rig.py through bridge.py.  Prints its pid.
set -e
here=$(cd "$(dirname "$0")" && pwd); mcad=$(cd "$here/../.." && pwd)
n=$1; bin=$2; d=$3; rig=${FCRIG:-/tmp/fcrig-fc}; export HOME=$rig/home/$n FCRIG_DIR=$rig/$n DISPLAY=:$d PYTHONDONTWRITEBYTECODE=1
mkdir -p "$HOME"; echo 'import FreeCAD; print("DIR=" + FreeCAD.getUserAppDataDir())' > "$rig/dir-$n.py"
dir=$("$(dirname "$bin")/freecadcmd" "$rig/dir-$n.py" </dev/null 2>/dev/null | sed -n 's/^DIR=//p')   # FreeCAD 1.1 and later: a folder of their own version
mod=${dir}Mod/Junction
rm -rf "$FCRIG_DIR" "$mod"; mkdir -p "$FCRIG_DIR/in" "$FCRIG_DIR/out" "$rig/shots" "$mod"
for f in "$mcad"/freecad/Junction/*; do [ "$(basename "$f")" = __pycache__ ] || ln -s "$f" "$mod/"; done
ln -s "${JUNCTION_MCAD:-$mcad/junction_mcad}" "$mod/junction_mcad"
pgrep -f "Xvfb :$d " >/dev/null || { Xvfb :$d -screen 0 1500x950x24 +extension GLX >"$rig/xvfb$d.log" 2>&1 & sleep 1; openbox >/dev/null 2>&1 & }
export LIBGL_ALWAYS_SOFTWARE=1 QT_QPA_PLATFORM=xcb XDG_RUNTIME_DIR=$FCRIG_DIR BROWSER="$here/browser.sh $rig %s &"
export PATH="$PATH"
nohup "$bin" "$here/bridge.py" >"$rig/$n.log" 2>&1 &
echo $!
