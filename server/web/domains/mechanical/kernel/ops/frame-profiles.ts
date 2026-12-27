// frame-profiles.ts — the frame profile library as data: every family (a shape) and its sizes, each with its
// dimensions in millimetres.  Metric sizes are the European ones (EN 10219 / EN 10210 hollow sections, EN 10255
// tubes, EN 10056 angles, DIN 1026 UPN and UPE channels, IPE, HEA and HEB beams, EN 10058 / 10060 bars); inch
// sizes are the AISC ones (HSS, schedule 40 pipe, L, C, W and S shapes); T-slot extrusions are the 20, 30, 40
// and 45 mm series and the 1 in and 1.5 in series, drawn to their nominal slot (not any one maker's section).
//
// Sections are drawn with sharp corners: no root or toe radii, no corner radii on hollow sections, no taper on
// the flanges of UPN and S shapes (their mean flange thickness is used).  Mass in a cut list comes from the
// part's own volume, so it is a few per cent off the handbook's for a rolled section.
//
// A size's text is what documents store (`<family>:<size>`) and what the cut list prints: never rename one.

const IN = 25.4;
const inch = (...v: number[]): number[] => v.map((x) => Math.round(x * IN * 1000) / 1000);

export interface Family {
  id: string; label: string;
  /** how a size's numbers are read */
  shape: "box" | "ring" | "angle" | "channel" | "beam" | "tslot" | "flat" | "disc";
  /** g/cm³ of what it is usually made of: steel, or aluminium for extrusions */
  density: number;
  sizes: { [size: string]: number[] };
}

/** box: width, height, wall */
const boxes = (list: string[]): { [s: string]: number[] } => Object.fromEntries(list.map((s) => [s, s.split("x").map(Number)]));

export const LIBRARY: Family[] = [
  {
    id: "square-tube", label: "Square tube", shape: "box", density: 7.85,
    sizes: {
      ...boxes(["20x20x2", "25x25x2", "30x30x3", "40x40x3", "50x50x4", "30x30x2", "40x40x2", "40x40x4", "50x50x3", "50x50x5", "60x60x3", "60x60x4", "60x60x5", "80x80x4", "80x80x5", "100x100x4", "100x100x5", "100x100x6", "120x120x5", "150x150x6"]),
      "HSS1x1x1/8": inch(1, 1, 0.125), "HSS1-1/2x1-1/2x1/8": inch(1.5, 1.5, 0.125), "HSS2x2x1/8": inch(2, 2, 0.125), "HSS2x2x3/16": inch(2, 2, 0.1875), "HSS2x2x1/4": inch(2, 2, 0.25),
      "HSS3x3x3/16": inch(3, 3, 0.1875), "HSS3x3x1/4": inch(3, 3, 0.25), "HSS4x4x3/16": inch(4, 4, 0.1875), "HSS4x4x1/4": inch(4, 4, 0.25), "HSS4x4x3/8": inch(4, 4, 0.375), "HSS6x6x1/4": inch(6, 6, 0.25), "HSS6x6x3/8": inch(6, 6, 0.375),
    },
  },
  {
    id: "rect-tube", label: "Rectangular tube", shape: "box", density: 7.85,
    sizes: {
      ...boxes(["40x20x2", "50x30x3", "60x40x3", "80x40x4", "50x25x2", "60x30x3", "60x40x4", "80x40x3", "80x60x4", "100x50x4", "100x60x4", "120x60x5", "120x80x5", "150x100x6", "200x100x6"]),
      "HSS2x1x1/8": inch(2, 1, 0.125), "HSS3x2x3/16": inch(3, 2, 0.1875), "HSS4x2x3/16": inch(4, 2, 0.1875), "HSS4x2x1/4": inch(4, 2, 0.25), "HSS4x3x1/4": inch(4, 3, 0.25), "HSS6x2x1/4": inch(6, 2, 0.25), "HSS6x4x1/4": inch(6, 4, 0.25), "HSS8x4x1/4": inch(8, 4, 0.25),
    },
  },
  {
    // ring: outside diameter, wall
    id: "round-tube", label: "Round tube", shape: "ring", density: 7.85,
    sizes: {
      ...boxes(["21.3x2.3", "26.9x2.6", "33.7x3.2", "42.4x3.2", "48.3x3.6", "60.3x4", "76.1x4", "88.9x4", "114.3x4.5", "139.7x5", "168.3x6"]),
      "Pipe1/2SCH40": inch(0.84, 0.109), "Pipe3/4SCH40": inch(1.05, 0.113), "Pipe1SCH40": inch(1.315, 0.133), "Pipe1-1/4SCH40": inch(1.66, 0.14), "Pipe1-1/2SCH40": inch(1.9, 0.145),
      "Pipe2SCH40": inch(2.375, 0.154), "Pipe2-1/2SCH40": inch(2.875, 0.203), "Pipe3SCH40": inch(3.5, 0.216), "Pipe4SCH40": inch(4.5, 0.237),
    },
  },
  {
    // angle: leg a (across), leg b (up), thickness
    id: "angle", label: "Angle", shape: "angle", density: 7.85,
    sizes: {
      ...boxes(["20x20x3", "30x30x3", "40x40x4", "50x50x5", "25x25x3", "35x35x4", "45x45x5", "60x60x6", "70x70x7", "80x80x8", "100x100x10", "40x25x4", "60x40x5", "80x60x7", "100x50x8", "100x75x8"]),
      "L1x1x1/8": inch(1, 1, 0.125), "L1-1/2x1-1/2x1/8": inch(1.5, 1.5, 0.125), "L2x2x1/8": inch(2, 2, 0.125), "L2x2x1/4": inch(2, 2, 0.25), "L3x3x1/4": inch(3, 3, 0.25), "L4x4x1/4": inch(4, 4, 0.25), "L4x4x3/8": inch(4, 4, 0.375),
      "L3x2x1/4": inch(2, 3, 0.25), "L4x3x1/4": inch(3, 4, 0.25),
    },
  },
  {
    // channel: depth, flange width, web, flange
    id: "channel", label: "Channel", shape: "channel", density: 7.85,
    sizes: {
      UPN50: [50, 38, 5, 7], UPN80: [80, 45, 6, 8], UPN100: [100, 50, 6, 8.5], UPN65: [65, 42, 5.5, 7.5], UPN120: [120, 55, 7, 9], UPN140: [140, 60, 7, 10], UPN160: [160, 65, 7.5, 10.5], UPN180: [180, 70, 8, 11], UPN200: [200, 75, 8.5, 11.5],
      UPE80: [80, 50, 4, 7], UPE100: [100, 55, 4.5, 7.5], UPE120: [120, 60, 5, 8], UPE140: [140, 65, 5, 9], UPE160: [160, 70, 5.5, 9.5], UPE200: [200, 80, 6, 11],
      "C3x4.1": inch(3, 1.41, 0.17, 0.273), "C4x5.4": inch(4, 1.58, 0.184, 0.296), "C5x6.7": inch(5, 1.75, 0.19, 0.32), "C6x8.2": inch(6, 1.92, 0.2, 0.343), "C8x11.5": inch(8, 2.26, 0.22, 0.39),
    },
  },
  {
    // beam: depth, flange width, web, flange
    id: "i-beam", label: "I-beam", shape: "beam", density: 7.85,
    sizes: {
      IPE80: [80, 46, 3.8, 5.2], IPE100: [100, 55, 4.1, 5.7], IPE120: [120, 64, 4.4, 6.3], IPE160: [160, 82, 5, 7.4], IPE140: [140, 73, 4.7, 6.9], IPE180: [180, 91, 5.3, 8], IPE200: [200, 100, 5.6, 8.5], IPE240: [240, 120, 6.2, 9.8], IPE300: [300, 150, 7.1, 10.7],
      HEA100: [96, 100, 5, 8], HEA120: [114, 120, 5, 8], HEA140: [133, 140, 5.5, 8.5], HEA160: [152, 160, 6, 9], HEA200: [190, 200, 6.5, 10],
      HEB100: [100, 100, 6, 10], HEB120: [120, 120, 6.5, 11], HEB140: [140, 140, 7, 12], HEB160: [160, 160, 8, 13], HEB200: [200, 200, 9, 15],
      W4x13: inch(4.16, 4.06, 0.28, 0.345), W6x9: inch(5.9, 3.94, 0.17, 0.215), W6x15: inch(5.99, 5.99, 0.23, 0.26), W8x10: inch(7.89, 3.94, 0.17, 0.205), W8x18: inch(8.14, 5.25, 0.23, 0.33), W10x12: inch(9.87, 3.96, 0.19, 0.21),
      "S3x5.7": inch(3, 2.33, 0.17, 0.26), "S4x7.7": inch(4, 2.66, 0.193, 0.293),
    },
  },
  {
    // tslot: module (the side of one square), slot opening, lip, cavity width, cavity depth, centre bore, modules across, modules up
    id: "t-slot", label: "T-slot", shape: "tslot", density: 2.7,
    sizes: {
      "20": [20, 6.2, 1.8, 11, 4.3, 4.2, 1, 1], "30": [30, 8.2, 2.2, 16.5, 6.5, 6.8, 1, 1], "40": [40, 8.2, 4.3, 20, 8, 10, 1, 1], "45": [45, 10.2, 4.5, 20, 10, 10, 1, 1],
      "20x40": [20, 6.2, 1.8, 11, 4.3, 4.2, 1, 2], "30x60": [30, 8.2, 2.2, 16.5, 6.5, 6.8, 1, 2], "40x80": [40, 8.2, 4.3, 20, 8, 10, 1, 2], "45x90": [45, 10.2, 4.5, 20, 10, 10, 1, 2],
      "1010": [25.4, 6.5, 2.3, 14.5, 6, 5.2, 1, 1], "1020": [25.4, 6.5, 2.3, 14.5, 6, 5.2, 1, 2], "1515": [38.1, 8.13, 4.1, 20.6, 8.5, 6.6, 1, 1], "1530": [38.1, 8.13, 4.1, 20.6, 8.5, 6.6, 1, 2],
    },
  },
  // flat: width, thickness
  { id: "flat-bar", label: "Flat bar", shape: "flat", density: 7.85, sizes: boxes(["20x3", "25x5", "30x5", "40x5", "40x8", "50x5", "50x10", "60x8", "80x10", "100x10"]) },
  // disc: diameter
  { id: "round-bar", label: "Round bar", shape: "disc", density: 7.85, sizes: boxes(["6", "8", "10", "12", "16", "20", "25", "30", "40", "50"]) },
  // flat again: side, side
  { id: "square-bar", label: "Square bar", shape: "flat", density: 7.85, sizes: boxes(["10x10", "12x12", "16x16", "20x20", "25x25", "30x30", "40x40"]) },
];

/** What a size is called in a list and in the cut list. */
export function sizeLabel(family: Family, size: string): string {
  if (family.id === "t-slot") return /^\d\d\d\d$/.test(size) ? `T-slot ${size} (inch series)` : `T-slot ${size.replace("x", "×")} series`;
  if (/^(HSS|Pipe|L|C|W|S)\d/.test(size)) return size.replace(/^HSS/, "HSS ").replace(/^Pipe(.*)SCH40$/, "Pipe $1 SCH 40").replace(/x/g, "×");
  return `${family.label} ${size.replace(/x/g, "×")}`;
}
/** Which standard a size is from, for the list a person picks from. */
export const sizeGroup = (family: Family, size: string): string => (/^(HSS|Pipe|L\d|C\d|W\d|S\d)/.test(size) || /^1[05]\d\d$/.test(size) ? "inch" : "metric");
