# Test only: lets rig.py run Python inside the FreeCAD that opened this file, also while a dialog is open.
import contextlib
import glob
import io
import os
import traceback

import FreeCAD
import FreeCADGui
from PySide import QtCore

D = os.environ["FCRIG_DIR"]
NS = {"FreeCAD": FreeCAD, "FreeCADGui": FreeCADGui}


def tick():
    for f in sorted(glob.glob(os.path.join(D, "in", "*.py"))):
        try:
            with open(f) as h:
                code = h.read()
            os.remove(f)
        except OSError:
            continue
        buf = io.StringIO()
        try:
            with contextlib.redirect_stdout(buf):
                exec(compile(code, f, "exec"), NS)
        except Exception:
            buf.write("ERR " + traceback.format_exc())
        out = os.path.join(D, "out", os.path.basename(f))
        with open(out + ".tmp", "w") as h:
            h.write(buf.getvalue())
        os.replace(out + ".tmp", out)


FreeCAD._rig_timer = t = QtCore.QTimer()
t.timeout.connect(tick)
t.start(40)
