// ai/interfaces — the fast interfaces a board's nets belong to, told from their names, and what each asks of the
// layout: impedance, skew within a pair and across a bus, longest run, vias; and the line rate (Gb/s per lane) the
// signal integrity checks (sim/si-check.ts) size via stubs and return paths for.  review-physics.ts re-exports these.

export const INTERFACES: Record<string, { z: number | null; zd: number | null; skew: number | null; bus: number | null; max: number | null; vias: number | null }> = {
  usb2: { z: 45, zd: 90, skew: 1.27, bus: null, max: 300, vias: 4 }, usb3: { z: 45, zd: 90, skew: 0.13, bus: null, max: 140, vias: 2 },
  hdmi: { z: 50, zd: 100, skew: 0.13, bus: 2.5, max: 100, vias: 2 }, displayport: { z: 50, zd: 100, skew: 0.13, bus: 2.5, max: 150, vias: 2 },
  ethernet: { z: 50, zd: 100, skew: 1.27, bus: 2.5, max: 100, vias: 2 }, pcie: { z: 42.5, zd: 85, skew: 0.13, bus: null, max: 250, vias: 2 },
  sata: { z: 50, zd: 100, skew: 0.13, bus: null, max: 140, vias: 2 }, mipi: { z: 50, zd: 100, skew: 0.13, bus: 1.0, max: 250, vias: 2 },
  lvds: { z: 50, zd: 100, skew: 0.25, bus: 2.5, max: 300, vias: 2 }, can: { z: null, zd: 120, skew: null, bus: null, max: null, vias: null }, rs485: { z: null, zd: 120, skew: null, bus: null, max: null, vias: null },
  sdram: { z: 50, zd: null, skew: null, bus: 10, max: 150, vias: 2 }, ddr1: { z: 50, zd: 100, skew: 0.65, bus: 1.27, max: 150, vias: 2 }, ddr2: { z: 50, zd: 100, skew: 0.25, bus: 0.65, max: 125, vias: 2 },
  ddr3: { z: 40, zd: 80, skew: 0.13, bus: 0.5, max: 100, vias: 2 }, ddr4: { z: 40, zd: 80, skew: 0.13, bus: 0.25, max: 100, vias: 2 }, ddr5: { z: 40, zd: 75, skew: 0.13, bus: 0.13, max: 75, vias: 2 },
  lpddr4: { z: 40, zd: 80, skew: 0.13, bus: 0.25, max: 50, vias: 2 }, emmc: { z: 50, zd: null, skew: null, bus: 2.5, max: 100, vias: 2 }, sd: { z: 50, zd: null, skew: null, bus: 2.5, max: 100, vias: 2 },
  qspi: { z: 50, zd: null, skew: null, bus: 2.5, max: 50, vias: 2 }, spi: { z: null, zd: null, skew: null, bus: null, max: 150, vias: null }, i2c: { z: null, zd: null, skew: null, bus: null, max: null, vias: null },
  i2s: { z: null, zd: null, skew: null, bus: 5, max: 150, vias: null }, jtag: { z: null, zd: null, skew: null, bus: null, max: 150, vias: null }, rf: { z: 50, zd: null, skew: null, bus: null, max: null, vias: 0 },
};
/** The interface a differential pair belongs to, from its name; "" when the name does not say. */
export function pairInterface(name: string): string {
  const n = name.toUpperCase();
  if (/SS[TR]X|USB3|USB_?SS/.test(n)) return "usb3";
  if (/HDMI|TMDS/.test(n)) return "hdmi";
  if (/(^|_)E?DP\d?_?(ML|LANE|AUX|TX)|DISPLAYPORT/.test(n)) return "displayport";
  if (/PCIE|PEX|(^|_)PE[TR]|SGMII/.test(n)) return "pcie";
  if (/SATA/.test(n)) return "sata";
  if (/CSI|DSI|MIPI/.test(n)) return "mipi";
  if (/LVDS/.test(n)) return "lvds";
  if (/MDI|ETH|ENET|(^|_)T[RD]D?\d?_?$|(^|_)RD\d?_?$|PHY_?[TR]X/.test(n)) return "ethernet";
  if (/DQS|(^|_)CK\d?_?$|DDR|MEM_?CLK/.test(n)) return "ddr3";
  if (/USB|(^|_)U?D_?$|(^|_)D[PM]?_?$/.test(n)) return "usb2";
  return "";
}

/** The line rate of one lane in Gb/s, the fastest common speed grade of each interface (a via stub is judged at it:
 *  sim/si-check.ts).  USB 2.0 high speed 0.48, USB 3.2 Gen 2 10, HDMI 2.0 6, DisplayPort HBR3 8.1, PCIe Gen 4 16,
 *  SATA III 6, gigabit Ethernet's RGMII 0.25 per line (1000BASE-T MDI 0.125 Mbaud x 2 bits), MIPI D-PHY 2.5, LVDS 1,
 *  DDR3-1600 1.6, DDR4-3200 3.2, DDR5-6400 6.4, LPDDR4-4266 4.27, eMMC HS400 0.4, SD UHS-I 0.21, QSPI 0.27. */
export const LINE_RATE_GBPS: Record<string, number> = {
  usb2: 0.48, usb3: 10, hdmi: 6, displayport: 8.1, pcie: 16, sata: 6, ethernet: 0.25, mipi: 2.5, lvds: 1,
  ddr1: 0.4, ddr2: 0.8, ddr3: 1.6, ddr4: 3.2, ddr5: 6.4, lpddr4: 4.27, sdram: 0.2, emmc: 0.4, sd: 0.21, qspi: 0.27,
};
