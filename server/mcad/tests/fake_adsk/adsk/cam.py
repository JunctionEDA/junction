"""adsk.cam: only so much that the Manufacture workspace can be in front."""

from ._strict import REF
from . import core

REF["cam.CAM"] = dict(REF["core.Product"], page="cam_CAM")


class CAM(core.Product):
    pass
