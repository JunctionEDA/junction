// datasheet-fixture.cjs — a small datasheet PDF for the datasheet wizard's test (static/tests/datasheet.test.js) and its
// documentation picture (docs-shots): a title page, a pin table (17 pins with the exposed pad) and a QFN-16 dimension
// table, as text in Flate streams.  Made here, so no vendor's datasheet is copied into the repository.
"use strict";
const zlib = require("zlib");
function pdfOf(pages) {
  const objs = []; const add = (s) => { objs.push(s); return objs.length; };
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const pagesId = objs.length + 1 + pages.length * 2; const kids = [];
  for (const lines of pages) {
    let s = "BT /F1 9 Tf\n"; for (const [x, y, t, sz] of lines) s += `/F1 ${sz || 9} Tf 1 0 0 1 ${x} ${y} Tm (${t.replace(/[()\\]/g, "\\$&")}) Tj\n`; s += "ET";
    const data = zlib.deflateSync(Buffer.from(s, "latin1"));
    const c = add(`<< /Length ${data.length} /Filter /FlateDecode >>\nstream\n${data.toString("latin1")}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`));
  }
  add(`<< /Type /Pages /Kids [${kids.map((k) => k + " 0 R").join(" ")}] /Count ${kids.length} >>`);
  const cat = add(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  let out = "%PDF-1.4\n"; const off = [];
  objs.forEach((o, i) => { off.push(Buffer.byteLength(out, "latin1")); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + off.map((o) => String(o).padStart(10, "0") + " 00000 n \n").join("");
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${cat} 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
const PINS = [["1","SDA","I/O","Serial data"],["2","SCL","I","Serial clock"],["3","INT","O","Interrupt output, open drain"],["4","GND","G","Ground"],["5","NC","-","Not connected"],["6","VDD","P","Supply voltage"],["7","CS","I","Chip select"],["8","SDO","O","Serial data out"],
  ["9","GND","G","Ground"],["10","GPIO1","I/O","General purpose I/O 1"],["11","GPIO2","I/O","General purpose I/O 2"],["12","VDDIO","P","I/O supply"],["13","EN","I","Enable"],["14","AIN0","A","Analog input 0"],["15","AIN1","A","Analog input 1"],["16","RST","I","Reset, active low"],["EP","GND","G","Exposed pad, connect to ground"]];
const p1 = [[72, 720, "XYZ1234", 20], [72, 690, "Tiny Sensor Interface", 12], [72, 660, "Package: QFN-16 (3 mm x 3 mm)"]];
const p2 = [[72, 720, "4 Pin Configuration and Functions", 12], [72, 690, "Table 1. Pin Functions"], [72, 670, "PIN"], [130, 670, "NAME"], [210, 670, "TYPE"], [270, 670, "DESCRIPTION"]];
PINS.forEach((p, i) => { const y = 652 - i * 16; p2.push([72, y, p[0]], [130, y, p[1]], [210, y, p[2]], [270, y, p[3]]); });
const DIMS = [["A","0.80","0.90","1.00"],["A1","0.00","0.02","0.05"],["b","0.18","0.25","0.30"],["D","2.90","3.00","3.10"],["D2","1.55","1.70","1.80"],["E","2.90","3.00","3.10"],["E2","1.55","1.70","1.80"],["e","","0.50",""],["L","0.30","0.40","0.50"]];
const p3 = [[72, 720, "9 Package Information", 12], [72, 690, "QFN-16 3 mm x 3 mm package outline"], [72, 670, "SYMBOL"], [150, 670, "MIN"], [210, 670, "NOM"], [270, 670, "MAX"]];
DIMS.forEach((d, i) => { const y = 652 - i * 16; p3.push([72, y, d[0]]); if (d[1]) p3.push([150, y, d[1]]); p3.push([210, y, d[2]]); if (d[3]) p3.push([270, y, d[3]]); });
p3.push([72, 480, "All dimensions are in millimeters."]);
function mkPdf() { return pdfOf([p1, p2, p3]); }
module.exports = { mkPdf, PINS, DIMS };
