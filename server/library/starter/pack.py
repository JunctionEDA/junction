"""Pack the starter blocks designed by blocks.py into server/library/starter-blocks.json (served by src/public_blocks.rs).

    python3 server/library/starter/pack.py /tmp/starter-out

The schematic goes in as KiCad wrote it.  The board loses its outline (Edge.Cuts) and its ground pour: the block lands
on a board that has its own, and its ground vias reach that board's pour.
"""
import json, os, re, sys

sys.path.insert(0, os.path.dirname(__file__))
from blocks import BLOCKS  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "starter-blocks.json")


def top_items(text):
    """The kicad_pcb's top-level items as (start, end) spans, strings respected."""
    i = text.index("(", 1)
    spans, depth, start, in_str, esc = [], 0, None, False, False
    for j in range(i, len(text)):
        c = text[j]
        if in_str:
            if esc: esc = False
            elif c == "\\": esc = True
            elif c == '"': in_str = False
            continue
        if c == '"': in_str = True
        elif c == "(":
            if depth == 0: start = j
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0: spans.append((start, j + 1))
            if depth < 0: break
    return spans


def block_board(text):
    keep, last = [], 0
    for a, b in top_items(text):
        item = text[a:b]
        head = re.match(r"\(\s*([a-z_]+)", item).group(1)
        drop = head == "zone" or (head.startswith("gr_") and re.search(r'\(layer\s+"?Edge\.Cuts"?\)', item))
        keep.append(text[last:a])
        if not drop:
            keep.append(item)
        last = b
    keep.append(text[last:])
    out = "".join(keep)
    return re.sub(r"\n\s*\n+", "\n", out)


def block_schematic(text):
    """The sheet without what build() drew outside the block's frame: the PWR_FLAG markers it adds for ERC and the
    supply symbols and wires that carry them, which would only clutter the sheet the block is placed on."""
    spans = top_items(text)
    frame = None
    for a, b in spans:
        m = re.match(r"\(rectangle \(start ([-\d.]+) ([-\d.]+)\) \(end ([-\d.]+) ([-\d.]+)\)", text[a:b])
        if m:
            x0, y0, x1, y1 = map(float, m.groups())
            frame = (min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))
    if not frame:
        return text
    keep, last = [], 0
    for a, b in spans:
        item = text[a:b]
        head = re.match(r"\(\s*([a-z_]+)", item).group(1)
        drop = False
        if head in ("symbol", "wire", "junction", "label", "global_label", "no_connect", "text"):
            if head == "symbol":
                m = re.search(r"\(at ([-\d.]+) ([-\d.]+)", item); pts = [(float(m.group(1)), float(m.group(2)))] if m else []
            else:
                pts = [(float(x), float(y)) for x, y in re.findall(r"\((?:xy|at) ([-\d.]+) ([-\d.]+)", item)[:4]]
            drop = bool(pts) and all(not (frame[0] - 1 <= x <= frame[2] + 1 and frame[1] - 1 <= y <= frame[3] + 1) for x, y in pts)
            drop = drop or 'lib_id "power:PWR_FLAG"' in item
        keep.append(text[last:a])
        if not drop:
            keep.append(item)
        last = b
    keep.append(text[last:])
    return "".join(keep)


def parts_of(sch):
    return len([m for m in re.finditer(r'\(property "Reference" "([^"]+)"', sch) if not m.group(1).startswith("#")])


def main(folder):
    out = []
    for b in BLOCKS:
        d = os.path.join(folder, b["slug"])
        sch_path, pcb_path = os.path.join(d, b["slug"] + ".kicad_sch"), os.path.join(d, b["slug"] + ".kicad_pcb")
        if not (os.path.exists(sch_path) and os.path.exists(pcb_path)):
            print("missing", b["slug"]); continue
        sch = block_schematic(open(sch_path).read())
        pcb = block_board(open(pcb_path).read())
        meta = json.dumps({"description": b["description"], "keywords": b["keywords"], "fields": {"Category": b["category"]}})
        # a block's lib-symbol and footprint instances keep their own ids; the parts count is the symbols with a reference
        # (the placed block's power symbols have "#" references and are not counted)
        sym_parts = len(set(m.group(1) for m in re.finditer(r'\(reference "([^"#][^"]*)"', sch))) or parts_of(sch)
        out.append({"id": b["id"], "name": b["name"], "description": b["description"], "keywords": b["keywords"],
                    "category": b["category"], "sch": sch, "pcb": pcb, "meta": meta, "parts": sym_parts})
        print(b["slug"], len(sch), len(pcb), sym_parts)
    with open(OUT, "w") as f:
        json.dump(out, f, indent=0)
        f.write("\n")
    print("wrote", os.path.normpath(OUT), len(out), "blocks")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "/tmp/starter-out")
