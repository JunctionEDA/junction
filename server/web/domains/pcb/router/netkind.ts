// router/netkind — what a net carries, from its name: a supply, an RF feed, a fast line, an analog node, a switch
// node, or plain logic; and the two nets of a differential pair.  Kept apart from the router (route.ts re-exports
// them) so the checks that only need the names (sim/si-check.ts) do not pull the router in.
import { usualImpedance, RF_CONTROL } from "./impedance";

export const isSupply = (net: string): boolean => /^\/?(.*\/)?(A|D|P)?(GND|VSS|VEE)\w*$|^\/?(.*\/)?[+-]?\d+(V\d*|\.\d+V)\w*$|^\/?(.*\/)?(VCC|VDD|VBUS|VBAT|VIN|VSYS|VPP|VAA|VREF|VOUT|VTT|V\d+V\d*|PWR|\+BATT|-BATT)\w*$/i.test(net) && !/(_|\b)(EN|SENSE|SNS|FB|PG|OK|DET|MON|ADC)\w*$/i.test(net);
/** What a net carries, as far as its neighbours are concerned. */
export type NetKind = "analog" | "rf" | "switching" | "fast" | "digital" | "supply";
/** A net's kind from its name.  Analog: ADC and DAC inputs, references, audio, sense and feedback lines, crystals.
 *  RF: antenna and RF feeds.  Switching: a converter's switch node, bootstrap and gate drives.  Fast: clocks and
 *  differential pairs.  Supply: rails and ground.  Everything else is digital, and so is a general-purpose pin
 *  (GPIO26_ADC0), whatever its second function.  A net KiCad named after a pin
 *  (Net-(U3-SW)) is judged by the pin's name. */
export function netKind(net: string, paired = /(\+|-|_P|_N)\)?$/.test(net)): NetKind {
  if (isSupply(net)) return "supply";
  const m = /^Net-\((.+)-([^-]+)\)$/.exec(net); const n = m ? m[2] : net.replace(/^.*\//, ""); const auto = !!m;
  // a net KiCad named after a supply pin (Net-(U3-VCC_RF), a GPS module's antenna supply output) is a supply
  if (auto && isSupply(n)) return "supply";
  if (auto && /^(Pad)?\d+$/i.test(n)) return "digital";
  if (/^(GPIO|GP|IO|P[A-Z]?)_?\d+([_.\-]|$)/i.test(n)) return "digital";   // a general-purpose pin broken out, whatever else it can do
  if (usualImpedance(net, false) || (/^(ANT\d*|RF\w*|ANTENNA)$/i.test(n) && !RF_CONTROL.test(n)) || (m && /^(AE|ANT)\d+$/i.test(m[1]))) return "rf";
  if (/(^|[_\-.])(SW|LX|PHASE|PH|BST|SWN|GATE|HG|LG|HDRV|LDRV|UGATE|LGATE)\d*([_\-.]|$)/i.test(n) && !/SW(D|O|CLK|DIO)/i.test(n) && (auto || !/^SW\d+$/i.test(n))) return "switching";
  if (auto && /^(BOOT|CB|BS)$/i.test(n)) return "switching";
  if (/(^|[_\-.])(AIN|ADC|DAC|VREF|AREF|REF|MIC|AUDIO|AUD|LINE_?IN|LINE_?OUT|HP_?[LR]|SENSE|SNS|ISENSE|ISNS|VSENSE|THERM|NTC|XTAL|XIN|XOUT|XI|XO|XC|XL|OSC_?IN|OSC_?OUT|OSCI|OSCO|COMP|FB|VFB|ANALOG|ANA)[A-Z]?\d*([_\-.+]|$)/i.test(n)) return "analog";
  if ((paired && pairName(net)) || /(CLK|SCK|LRCK|CLOCK)\d*(_\w+)?$/i.test(n) || /(^|[_\-.])CK\d*$/i.test(n)) return "fast";
  return "digital";
}
/** The two nets of a differential pair, by name: D+/D-, X_P/X_N, DP/DM, TXP/TXN. */
export function pairName(net: string): { base: string; pol: 1 | -1 } | null {
  const m = /^(.*?)(\+|-|_P|_N|DP|DM|P|N)(\)?)$/.exec(net); if (!m || !m[1] || isSupply(net) || /(^|[\/_(])V$/i.test(m[1])) return null;
  const t = m[2]; if ((t === "P" || t === "N") && !/[A-Z0-9]$/.test(m[1])) return null;
  return { base: m[1] + (t.length === 2 && t[0] === "D" ? "D" : "") + "~" + m[3], pol: t === "+" || t === "_P" || t === "DP" || t === "P" ? 1 : -1 };
}
