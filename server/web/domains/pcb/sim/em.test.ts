// em.test.ts — the openEMS result helpers (em-result.ts) and value reading (em-model.ts): `npm run test:em`.
// The L-match it suggests must actually bring the simulated impedance to 50 ohm once built from its E24 parts,
// and the verdict must say a well matched antenna is matched and a missed one is not.
import { lMatch, partValue, emVerdict, type EmResult } from "./em-result";
import { parseValue } from "./em-model";
import { solveFeed } from "./em-line";

declare const process: { exit(code: number): void };
let fails = 0;
const check = (what: string, ok: boolean, info?: unknown) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : ` ${JSON.stringify(info)}`}`); if (!ok) fails++; };

check("values are read like KiCad writes them", Math.abs(parseValue("2.2pF", "C")! - 2.2e-12) < 1e-18 && parseValue("3n9", "L")! > 3.89e-9 && parseValue("3n9", "L")! < 3.91e-9 && parseValue("0R", "R") === 0 && parseValue("DNP", "C") === null, [parseValue("2.2pF", "C"), parseValue("3n9", "L"), parseValue("0R", "R"), parseValue("DNP", "C")]);
check("part values round to E24", partValue(2.27e-12, "F") === "2.2 pF" && partValue(3.95e-9, "H") === "3.9 nH" && partValue(1.0e-9, "H") === "1 nH", [partValue(2.27e-12, "F"), partValue(3.95e-9, "H"), partValue(1.0e-9, "H")]);

// Build each suggested network from its rounded parts and see where it puts the load.
const num = (t: string): number => { const m = /([\d.]+) ([fpnum]?)([FH])/.exec(t)!; return Number(m[1]) * ({ f: 1e-15, p: 1e-12, n: 1e-9, u: 1e-6, m: 1e-3, "": 1 } as Record<string, number>)[m[2]]; };
type C = [number, number];
const add = (a: C, b: C): C => [a[0] + b[0], a[1] + b[1]];
const inv = (a: C): C => { const d = a[0] * a[0] + a[1] * a[1]; return [a[0] / d, -a[1] / d]; };
const x = (t: string, w: number): number => (/ L /.test(` ${t} `) || /\bL\b/.test(t) ? w * num(t) : -1 / (w * num(t)));
function built(z: C, parts: string[], f: number): C {
  const w = 2 * Math.PI * f; const el = parts.map((p) => ({ shunt: p.startsWith("shunt"), x: /no shunt|0 ohm/.test(p) ? null : x(p, w) }));
  const order = [el[1], el[0]];  // both topologies list the part at the antenna last
  let zz = z;
  for (const e of order) { if (e.x === null) continue; zz = e.shunt ? inv(add(inv(zz), inv([0, e.x]))) : add(zz, [0, e.x]); }
  return zz;
}
const gamma = (z: C): number => { const n = [z[0] - 50, z[1]], d = [z[0] + 50, z[1]]; return Math.hypot(n[0], n[1]) / Math.hypot(d[0], d[1]); };
for (const z of [[20, 15], [120, -40], [35, -60], [200, 90]] as C[]) {
  const nets = lMatch(z[0], z[1], 50, 2.44e9);
  const worst = Math.max(...nets.map((n) => gamma(built(z, n.parts, 2.44e9))));
  check(`the L-match brings ${z[0]}${z[1] < 0 ? "-" : "+"}j${Math.abs(z[1])} ohm near 50 ohm (|G| ${worst.toFixed(3)})`, nets.length > 0 && worst < 0.2, nets);
}

const sweep = (dip: number, at: number): EmResult => {
  const f: number[] = [], s: number[] = [];
  for (let i = 0; i <= 100; i++) { const fi = 1.6e9 + i * 1.8e7; f.push(fi); s.push(-1 - (dip - 1) * Math.exp(-(((fi - at) / 1.5e8) ** 2))); }
  return { f, s11_db: s, zin_re: f.map(() => 50), zin_im: f.map(() => 0), summary: { band_hz: [2.4e9, 2.4835e9], best_db: -dip, best_hz: at, worst_in_band_db: Math.max(...s.filter((_, i) => f[i] >= 2.4e9 && f[i] <= 2.4835e9)), centre_db: -dip, zin_centre: [48, 3], vswr_centre: 1.1 } as never, info: { mode: "antenna" } };
};
check("a resonance in the band is called matched", emVerdict(sweep(22, 2.44e9), "antenna").ok);
check("a resonance far from the band is not", !emVerdict(sweep(22, 2.0e9), "antenna").ok);
// the feed as transmission lines: a 50 ohm line between 50 ohm ports passes everything; a 25 ohm one reflects as
// a quarter-wave transformer would (|G| = (50 - 12.5) / (50 + 12.5) = 0.6 where it is a quarter wave long)
const line = (w: number, len: number) => ({ kind: "line" as const, len, w, layer: "F.Cu", section: null, er: 4.5, tand: 0, h: 1.6 });
const matched = solveFeed({ elements: [line(2.95, 20)], z0: 50, ends: ["a", "b"], notes: [] }, 1e9, 4e9, [2.4e9, 2.4835e9], 61).result;
check("a 50 ohm microstrip between 50 ohm ports is matched", Math.max(...matched.s11_db) < -25 && Math.min(...matched.s21_db!) > -0.1, [Math.max(...matched.s11_db)]);
const low = solveFeed({ elements: [line(7.6, 16.9)], z0: 50, ends: ["a", "b"], notes: [] }, 1e9, 4e9, [2.4e9, 2.4835e9], 301).result;
check("a 25 ohm quarter wave reflects 0.6 at its frequency", Math.abs(10 ** (Math.max(...low.s11_db) / 20) - 0.6) < 0.05, [Math.max(...low.s11_db)]);
const cap = solveFeed({ elements: [{ kind: "series", ref: "C1", C: 1e-12 }], z0: 50, ends: ["a", "b"], notes: [] }, 2.44e9, 2.45e9, [2.44e9, 2.45e9], 3).result;
const xc = 1 / (2 * Math.PI * 2.44e9 * 1e-12), want = 20 * Math.log10(xc / Math.hypot(100, xc));
check("a series 1 pF reflects as its reactance says", Math.abs(cap.s11_db[0] - want) < 0.05, [cap.s11_db[0], want]);
if (fails) { console.log(`${fails} failed`); process.exit(1); }
