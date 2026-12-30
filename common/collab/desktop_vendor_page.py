"""Embed the built Vendor Parts page as UTF-8 byte strings small enough for MSVC."""
import sys
from pathlib import Path


data = Path(sys.argv[1]).read_bytes()
# Fixed-width octal escapes cannot swallow a following digit, even in minified JS.
escaped = [chr(i) if 32 <= i < 127 and i not in (34, 63, 92) else f"\\{i:03o}" for i in range(256)]
with Path(sys.argv[2]).open("w", encoding="ascii") as out:
    out.write("static const char* const DESKTOP_VENDOR_HTML[] = {\n")
    for start in range(0, len(data), 4096):
        out.write('    "' + "".join(escaped[b] for b in data[start:start + 4096]) + '",\n')
    out.write("};\n")
