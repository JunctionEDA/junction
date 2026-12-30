"""A stand-in for Autodesk's `adsk`, for tests: see _strict.py.  It is nothing of Autodesk's, only the same names."""

from . import _strict
from . import core, fusion, cam  # noqa: F401


def doEvents():
    """The manual: not for long loops, it may crash Fusion.  Counted, so that a test can tell."""
    _strict.guard("adsk", "doEvents", None)
    _strict.RIG.pumped += 1


def autoTerminate(value):
    _strict.guard("adsk", "autoTerminate", None)


def terminate():
    _strict.guard("adsk", "terminate", None)
