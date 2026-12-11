"""Just enough of KiCad's s-expression format to find a board's items and the few things the sync needs from
them (id, kind, net, pad nets, group members).  Items are never rewritten here: their text travels as it is."""

import re

STAMPS = ("version", "generator", "generator_version")


def _skip_string(text, i):
    i += 1
    n = len(text)
    while i < n and text[i] != '"':
        i += 2 if text[i] == "\\" else 1
    return i + 1


def element_end(text, i):
    """End (exclusive) of the element starting at i: a list, a quoted string or a bare atom."""
    n = len(text)
    c = text[i]
    if c == '"':
        return _skip_string(text, i)
    if c != "(":
        while i < n and text[i] not in " \t\r\n()":
            i += 1
        return i
    depth = 0
    while i < n:
        ch = text[i]
        if ch == '"':
            i = _skip_string(text, i)
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    raise ValueError("unbalanced s-expression")


def children(text):
    """The direct children of the list `text`, as strings."""
    i = text.index("(") + 1
    n = len(text)
    while i < n and text[i] not in " \t\r\n()\"":
        i += 1
    out = []
    while i < n:
        c = text[i]
        if c in " \t\r\n":
            i += 1
            continue
        if c == ")":
            break
        e = element_end(text, i)
        out.append(text[i:e])
        i = e
    return out


def head(text):
    m = re.match(r'\s*\(\s*([^\s()"]+)', text)
    return m.group(1) if m else ""


def unquote(s):
    if s.startswith('"') and s.endswith('"') and len(s) >= 2:
        return s[1:-1].replace('\\"', '"').replace("\\\\", "\\")
    return s


def args(text):
    """Atoms of a list (its non-list children), unquoted."""
    return [unquote(c) for c in children(text) if not c.startswith("(")]


def child(text, name):
    for c in children(text):
        if c.startswith("(") and head(c) == name:
            return c
    return None


def kids(text, name):
    return [c for c in children(text) if c.startswith("(") and head(c) == name]


FILL_HEADS = ("filled_polygon", "filled_polygons", "fill_segments")


def without_fill(text):
    """A zone's text without its computed fill, whitespace squeezed: two zones that differ only in fill match."""
    if head(text) != "zone":
        return " ".join(text.split())
    keep = [c for c in children(text) if not (c.startswith("(") and head(c) in FILL_HEADS)]
    return " ".join(("(zone " + " ".join(keep) + ")").split())


_RECT = re.compile(r'\((fp_rect|gr_rect)\(start (\S+?) (\S+?)\)\(end (\S+?) (\S+?)\)')


def _rect(m):
    x0, y0, x1, y1 = (float(v) for v in m.group(2, 3, 4, 5))
    return "(%s(start %r %r)(end %r %r)" % (m.group(1), min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))


def canonical(text):
    """The item written one way, for telling whether two texts are the same item: KiCad's own save and the
    server's copy differ in line breaks, in the file stamps KiCad puts in a footprint, and in which corner of a
    rectangle comes first."""
    t = re.sub(r"\s+", " ", text)
    t = re.sub(r"\s*\)\s*", ")", t)
    t = re.sub(r"\s*\(\s*", "(", t)
    t = re.sub(r'\((version \d+|generator "[^"]*"|generator_version "[^"]*")\)', "", t)
    return _RECT.sub(_rect, t)


def uuid_of(text):
    for name in ("uuid", "tstamp"):
        c = child(text, name)
        if c:
            a = args(c)
            if a:
                return a[0]
    return None


def version_of(doc):
    m = re.match(r'\s*\(kicad_pcb\s*\(version\s+(\d+)\)', doc)
    return int(m.group(1)) if m else 0


class Board(object):
    """A board file split into its header (everything that is not an item) and its items by id."""

    def __init__(self, text):
        self.version = version_of(text)
        self.header_parts = []
        self.items = {}
        self.order = []
        for c in children(text):
            if not c.startswith("("):
                continue
            h = head(c)
            if h in STAMPS:
                continue
            u = uuid_of(c)
            if u and h not in ("net", "property"):
                self.items[u] = c
                self.order.append(u)
            else:
                self.header_parts.append(c)

    def header(self, with_nets=True):
        if with_nets:
            return "\n".join(self.header_parts)
        return "\n".join(p for p in self.header_parts if head(p) != "net")


def fragment_items(sexpr):
    """The items in one change's payload: `(kicad_pcb (version V) ... item)` -> (V, [item, ...]).  A bare
    footprint (old desktop clients) counts as the current version."""
    sexpr = sexpr.strip()
    if head(sexpr) != "kicad_pcb":
        return 0, [sexpr]
    b = Board(sexpr)
    return b.version, [b.items[u] for u in b.order]


def wrap(version, item):
    return '(kicad_pcb (version %d) (generator "pcbnew") %s)' % (version, item)


def net_name(item):
    """The net an item is on, by name, from (net "name"), (net N "name") or (net N)(net_name "name")."""
    nn = child(item, "net_name")
    if nn:
        a = args(nn)
        return a[0] if a else ""
    n = child(item, "net")
    if not n:
        return None
    a = args(n)
    if not a:
        return None
    if len(a) >= 2:
        return a[1]
    return a[0] if not a[0].isdigit() else None


def pad_nets(footprint):
    out = {}
    for p in kids(footprint, "pad"):
        a = args(p)
        if not a:
            continue
        name = net_name(p)
        if name:
            out[a[0]] = name
    return out


def group_members(group):
    m = child(group, "members")
    return args(m) if m else []


TYPE_NAMES = {
    "segment": "PCB_TRACK", "arc": "PCB_ARC", "via": "PCB_VIA", "footprint": "FOOTPRINT", "zone": "ZONE",
    "gr_line": "PCB_SHAPE", "gr_rect": "PCB_SHAPE", "gr_circle": "PCB_SHAPE", "gr_arc": "PCB_SHAPE",
    "gr_poly": "PCB_SHAPE", "gr_curve": "PCB_SHAPE", "gr_bbox": "PCB_SHAPE", "gr_text": "PCB_TEXT",
    "gr_text_box": "PCB_TEXTBOX", "group": "PCB_GROUP", "image": "PCB_REFERENCE_IMAGE", "table": "PCB_TABLE",
    "barcode": "BARCODE", "point": "PCB_POINT", "target": "PCB_TARGET", "generated": "PCB_GENERATOR",
}
DIM_TYPES = {"aligned": "PCB_DIM_ALIGNED", "orthogonal": "PCB_DIM_ORTHOGONAL", "radial": "PCB_DIM_RADIAL",
             "leader": "PCB_DIM_LEADER", "center": "PCB_DIM_CENTER"}


def type_name(item):
    h = head(item)
    if h == "dimension":
        t = child(item, "type")
        return DIM_TYPES.get(args(t)[0] if t else "", "PCB_DIM_ALIGNED")
    return TYPE_NAMES.get(h, "PCB_SHAPE")


# Item kinds stock KiCad's IPC API can make (the rest stay in the document and are just not shown there).
API_KINDS = {"segment", "arc", "via", "footprint", "zone", "gr_line", "gr_rect", "gr_circle", "gr_arc", "gr_poly",
             "gr_curve", "gr_bbox", "gr_text", "gr_text_box", "group", "image", "table", "barcode", "point",
             "dimension"}


def api_can_make(item):
    return head(item) in API_KINDS
