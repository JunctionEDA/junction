"""Junction's starter design blocks: each one a schematic and its placed, routed board layout.

Run from the repository (needs the harness: pip install -e server/harness, and npm run build:harness):

    python3 server/library/starter/blocks.py /tmp/starter-out        # designs every block into /tmp/starter-out/<slug>
    python3 server/library/starter/pack.py /tmp/starter-out           # writes server/library/starter-blocks.json

Rules (the project's design rules): TI parts for power, 0402 passives, decoupling beside the pins, 0.5/0.2 mm vias,
short routes.  A net named in PORTS leaves the block: the schematic gives it a label and the board leaves it as
ratsnest, so the block's layout drops into any board and the connections out of it are made there.
"""
import sys, json, os, shutil, time
import kicad_harness as kh

R0402, C0402, C0603, C0805 = ("Resistor_SMD:R_0402_1005Metric", "Capacitor_SMD:C_0402_1005Metric",
                              "Capacitor_SMD:C_0603_1608Metric", "Capacitor_SMD:C_0805_2012Metric")
USBC = "Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12"


def R(v): return {"lib": "Device:R", "value": v, "footprint": R0402}
def C(v, fp=C0402): return {"lib": "Device:C", "value": v, "footprint": fp}


BLOCKS = [
    {
        "slug": "usb-c-power", "id": "6a1e7f0c-0b5e-4d1e-9c11-000000000001", "name": "USB-C 5V Power Input",
        "category": "Power", "keywords": "usb type-c sink vbus 5v power input connector cc",
        "description": "USB-C receptacle as a 5 V sink: 5.1k pull-downs on CC1 and CC2 so any USB-C charger gives 5 V, and 10 uF bulk on VBUS. Up to 3 A with a proper cable. Ports: VBUS, GND.",
        "parts": {"J1": {"lib": "Connector:USB_C_Receptacle_USB2.0_16P", "value": "USB-C", "footprint": USBC},
                  "R1": R("5.1k"), "R2": R("5.1k"), "C1": C("10uF", C0805)},
        "nets": {"VBUS": "J1.A4 J1.A9 J1.B4 J1.B9 C1.1", "GND": "J1.A1 J1.A12 J1.B1 J1.B12 J1.SH R1.2 R2.2 C1.2",
                 "CC1": "J1.A5 R1.1", "CC2": "J1.B5 R2.1"},
        "nc": "J1.A6 J1.A7 J1.B6 J1.B7 J1.A8 J1.B8", "size": (12, 11), "fixed": {"J1": (6, 2.5, 180)},
        "fields": {"J1": ("HRO", "TYPE-C-31-M-12")},
    },
    {
        "slug": "usb-c-data-esd", "id": "6a1e7f0c-0b5e-4d1e-9c11-000000000002", "name": "USB-C USB 2.0 with ESD",
        "category": "Interface", "keywords": "usb type-c usb2 data esd tvs usblc6 d+ d- connector",
        "description": "USB-C receptacle for USB 2.0 devices: both D+/D- pairs joined, USBLC6-2SC6 ESD protection on the data lines and VBUS, 5.1k CC pull-downs (5 V sink), 10 uF on VBUS. Route USB_DP/USB_DM as a 90 ohm pair. Ports: VBUS, GND, USB_DP, USB_DM.",
        "parts": {"J1": {"lib": "Connector:USB_C_Receptacle_USB2.0_16P", "value": "USB-C", "footprint": USBC},
                  "U1": {"lib": "Power_Protection:USBLC6-2SC6", "value": "USBLC6-2SC6", "footprint": "Package_TO_SOT_SMD:SOT-23-6"},
                  "R1": R("5.1k"), "R2": R("5.1k"), "C1": C("10uF", C0805)},
        "nets": {"VBUS": "J1.A4 J1.A9 J1.B4 J1.B9 U1.5 C1.1", "GND": "J1.A1 J1.A12 J1.B1 J1.B12 J1.SH U1.2 R1.2 R2.2 C1.2",
                 "CC1": "J1.A5 R1.1", "CC2": "J1.B5 R2.1", "USB_DP": "J1.A6 J1.B6 U1.1 U1.6", "USB_DM": "J1.A7 J1.B7 U1.3 U1.4"},
        "nc": "J1.A8 J1.B8", "size": (13, 13), "fixed": {"J1": (6.5, 2.5, 180)},
        "fields": {"J1": ("HRO", "TYPE-C-31-M-12"), "U1": ("STMicroelectronics", "USBLC6-2SC6")},
    },
    {
        "slug": "ldo-3v3", "id": "6a1e7f0c-0b5e-4d1e-9c11-000000000003", "name": "3.3V LDO TLV755",
        "category": "Power", "keywords": "ldo linear regulator 3.3v 3v3 tlv755 tlv75533 ti 500ma",
        "description": "TI TLV75533 low-dropout regulator, 3.3 V at up to 500 mA from 3.6 to 5.5 V, enabled from its input. 1 uF in and out, right at the pins. Ports: VIN, +3V3, GND.",
        "parts": {"U1": {"lib": "Regulator_Linear:TLV75533PDBV", "value": "TLV75533PDBV", "footprint": "Package_TO_SOT_SMD:SOT-23-5"},
                  "C1": C("1uF"), "C2": C("1uF")},
        "nets": {"VIN": "U1.1 U1.3 C1.1", "+3V3": "U1.5 C2.1", "GND": "U1.2 C1.2 C2.2"},
        "nc": "U1.4", "size": (7, 6), "fields": {"U1": ("Texas Instruments", "TLV75533PDBVR")},
    },
    {
        "slug": "buck-3v3", "id": "6a1e7f0c-0b5e-4d1e-9c11-000000000004", "name": "3.3V Buck TPS563201",
        "category": "Power", "keywords": "buck dc-dc switching regulator step-down 3.3v 3v3 tps563201 ti 3a",
        "description": "TI TPS563201 synchronous buck, 4.5 to 17 V in, 3.3 V out at up to 3 A. 33.2k/10k feedback sets 3.32 V; 2.2 uH inductor, 10 uF in, 2x 22 uF out, 100 nF bootstrap. The input capacitor and the SW node are kept tight. Ports: VIN, +3V3, GND.",
        "parts": {"U1": {"lib": "Regulator_Switching:TPS563201", "value": "TPS563201", "footprint": "Package_TO_SOT_SMD:SOT-23-6"},
                  "L1": {"lib": "Device:L", "value": "2.2uH", "footprint": "Inductor_SMD:L_Taiyo-Yuden_NR-40xx"},
                  "C1": C("10uF", C0805), "C2": C("22uF", C0805), "C3": C("22uF", C0805), "C4": C("100nF"),
                  "R1": R("33.2k"), "R2": R("10k"), "R3": R("100k")},
        "nets": {"VIN": "U1.3 C1.1 R3.1", "EN": "U1.5 R3.2", "SW": "U1.2 L1.1 C4.2", "BST": "U1.6 C4.1",
                 "+3V3": "L1.2 C2.1 C3.1 R1.1", "FB": "U1.4 R1.2 R2.1", "GND": "U1.1 C1.2 C2.2 C3.2 R2.2"},
        "size": (14, 10), "fields": {"U1": ("Texas Instruments", "TPS563201DDCR")},
    },
    {
        "slug": "lipo-charger", "id": "6a1e7f0c-0b5e-4d1e-9c11-000000000005", "name": "LiPo Charger BQ21040",
        "category": "Power", "keywords": "lipo li-ion battery charger bq21040 ti single cell 500ma usb",
        "description": "TI BQ21040 single-cell Li-ion/LiPo linear charger: 4.2 V, 500 mA charge set by the 1.07k ISET resistor, charge LED on CHG, TS tied to a 10k (use the battery's NTC instead where it has one). 1 uF in and out. Ports: VIN (USB 5 V), VBAT, GND.",
        "parts": {"U1": {"lib": "Battery_Management:BQ21040DBV", "value": "BQ21040", "footprint": "Package_TO_SOT_SMD:SOT-23-6"},
                  "C1": C("1uF"), "C2": C("1uF"), "R1": R("1.07k"), "R2": R("10k"), "R3": R("1k"),
                  "D1": {"lib": "Device:LED", "value": "CHG", "footprint": "LED_SMD:LED_0603_1608Metric"}},
        "nets": {"VIN": "U1.6 C1.1 D1.2", "VBAT": "U1.2 C2.1", "GND": "U1.5 C1.2 C2.2 R1.2 R2.2",
                 "ISET": "U1.4 R1.1", "TS": "U1.1 R2.1", "CHG": "U1.3 R3.1", "CHG_LED": "R3.2 D1.1"},
        "size": (10, 8), "fields": {"U1": ("Texas Instruments", "BQ21040DBVR")},
    },
    {
        "slug": "ch340c-uart", "id": "6a1e7f0c-0b5e-4d1e-9c11-000000000006", "name": "USB-UART CH340C",
        "category": "Interface", "keywords": "usb uart serial ch340 ch340c bridge programmer ttl",
        "description": "WCH CH340C USB to UART bridge with its internal oscillator (no crystal), run from 5 V with 100 nF on VCC and on V3. DTR and RTS come out for an auto-reset circuit. Ports: +5V, GND, USB_DP, USB_DM, TXD, RXD, DTR, RTS.",
        "parts": {"U1": {"lib": "Interface_USB:CH340C", "value": "CH340C", "footprint": "Package_SO:SOIC-16_3.9x9.9mm_P1.27mm"},
                  "C1": C("100nF"), "C2": C("100nF")},
        "nets": {"+5V": "U1.16 C1.1", "V3": "U1.4 C2.1", "GND": "U1.1 C1.2 C2.2", "USB_DP": "U1.5", "USB_DM": "U1.6",
                 "TXD": "U1.2", "RXD": "U1.3", "DTR": "U1.13", "RTS": "U1.14"},
        "nc": "U1.7 U1.8 U1.9 U1.10 U1.11 U1.12 U1.15", "size": (9, 12), "fields": {"U1": ("WCH", "CH340C")},
    },
    {
        "slug": "crystal-8mhz", "id": "6a1e7f0c-0b5e-4d1e-9c11-000000000007", "name": "Crystal 8MHz",
        "category": "Clock", "keywords": "crystal oscillator hse 8mhz xtal load capacitors 3225",
        "description": "8 MHz crystal in a 3.2 x 2.5 mm package with its two 12 pF load capacitors (for a 9 pF crystal with about 3 pF of board). Place it right beside the MCU's OSC pins. Ports: OSC_IN, OSC_OUT, GND.",
        "parts": {"Y1": {"lib": "Device:Crystal_GND24", "value": "8MHz", "footprint": "Crystal:Crystal_SMD_3225-4Pin_3.2x2.5mm"},
                  "C1": C("12pF"), "C2": C("12pF")},
        "nets": {"OSC_IN": "Y1.1 C1.1", "OSC_OUT": "Y1.3 C2.1", "GND": "Y1.2 Y1.4 C1.2 C2.2"},
        "size": (7, 6),
    },
    {
        "slug": "reset-boot-buttons", "id": "6a1e7f0c-0b5e-4d1e-9c11-000000000008", "name": "Reset and Boot Buttons",
        "category": "Control", "keywords": "reset boot button switch en rc pull-up esp32 stm32 rp2040",
        "description": "Two buttons to ground: RESET on an RC (10k up, 1 uF down) for a clean power-on reset, and BOOT with its own 10k pull-up. Fits ESP32 (EN, IO9), RP2040 (RUN) and STM32 (NRST). Ports: +3V3, GND, RESET, BOOT.",
        "parts": {"SW1": {"lib": "Switch:SW_Push", "value": "RESET", "footprint": "Button_Switch_SMD:SW_Push_SPST_NO_Alps_SKRK"},
                  "SW2": {"lib": "Switch:SW_Push", "value": "BOOT", "footprint": "Button_Switch_SMD:SW_Push_SPST_NO_Alps_SKRK"},
                  "R1": R("10k"), "R2": R("10k"), "C1": C("1uF")},
        "nets": {"+3V3": "R1.1 R2.1", "RESET": "R1.2 C1.1 SW1.1", "BOOT": "R2.2 SW2.1", "GND": "C1.2 SW1.2 SW2.2"},
        "size": (12, 8),
    },
    {
        "slug": "status-led", "id": "6a1e7f0c-0b5e-4d1e-9c11-000000000009", "name": "Status LED",
        "category": "Indicator", "keywords": "led indicator status resistor gpio",
        "description": "A 0603 LED with a 1k series resistor, about 1 mA from a 3.3 V GPIO: bright enough indoors, light on the pin. Ports: LED (the GPIO), GND.",
        "parts": {"D1": {"lib": "Device:LED", "value": "LED", "footprint": "LED_SMD:LED_0603_1608Metric"}, "R1": R("1k")},
        "nets": {"LED": "R1.1", "LED_A": "R1.2 D1.2", "GND": "D1.1"},
        "size": (5, 4),
    },
    {
        "slug": "i2c-pullups", "id": "6a1e7f0c-0b5e-4d1e-9c11-000000000010", "name": "I2C Pull-ups",
        "category": "Interface", "keywords": "i2c pull-up resistors sda scl 4.7k bus",
        "description": "4.7k pull-ups on SDA and SCL to 3.3 V, right for a 100/400 kHz bus with a few devices. Use one set per bus. Ports: +3V3, SDA, SCL.",
        "parts": {"R1": R("4.7k"), "R2": R("4.7k")},
        "nets": {"+3V3": "R1.1 R2.1", "SDA": "R1.2", "SCL": "R2.2"},
        "size": (4, 4),
    },
    {
        "slug": "swd-header", "id": "6a1e7f0c-0b5e-4d1e-9c11-000000000011", "name": "SWD Header 10-pin",
        "category": "Debug", "keywords": "swd jtag debug header cortex arm 10-pin 1.27mm programmer",
        "description": "The standard ARM Cortex 10-pin 1.27 mm debug header: SWDIO, SWCLK, SWO, NRESET and VTref, with a 100 nF on VTref. Plugs into a J-Link, ST-Link V3 or a Pico probe adapter. Ports: +3V3, GND, SWDIO, SWCLK, SWO, NRST.",
        "parts": {"J1": {"lib": "Connector_Generic:Conn_02x05_Odd_Even", "value": "SWD", "footprint": "Connector_PinHeader_1.27mm:PinHeader_2x05_P1.27mm_Vertical_SMD"},
                  "C1": C("100nF")},
        "nets": {"+3V3": "J1.1 C1.1", "SWDIO": "J1.2", "GND": "J1.3 J1.5 J1.9 C1.2", "SWCLK": "J1.4", "SWO": "J1.6", "NRST": "J1.10"},
        "nc": "J1.7 J1.8", "size": (9, 9),
    },
    {
        "slug": "stm32g031-min", "id": "6a1e7f0c-0b5e-4d1e-9c11-000000000012", "name": "STM32G031 Minimum System",
        "category": "MCU", "keywords": "stm32 stm32g0 stm32g031 mcu microcontroller minimum arm cortex-m0+ lqfp32",
        "description": "STM32G031K8 in LQFP-32 with what it needs to run from its internal oscillator: 100 nF + 4.7 uF on VDD beside the pin, 100 nF on NRST. SWD on PA13/PA14. Add the Crystal, SWD Header and Reset blocks as needed. Ports: +3V3, GND, NRST, SWDIO, SWCLK and the GPIOs.",
        "parts": {"U1": {"lib": "MCU_ST_STM32G0:STM32G031K8Tx", "value": "STM32G031K8T6", "footprint": "Package_QFP:LQFP-32_7x7mm_P0.8mm"},
                  "C1": C("100nF"), "C2": C("4.7uF", C0603), "C3": C("100nF")},
        "nets": {"+3V3": "U1.4 C1.1 C2.1", "GND": "U1.5 C1.2 C2.2 C3.2", "NRST": "U1.6 C3.1", "SWDIO": "U1.24", "SWCLK": "U1.25"},
        "size": (13, 13), "fields": {"U1": ("STMicroelectronics", "STM32G031K8T6")},
    },
    {
        "slug": "esp32c3-module", "id": "6a1e7f0c-0b5e-4d1e-9c11-000000000013", "name": "ESP32-C3 Module",
        "category": "MCU", "keywords": "esp32 esp32-c3 wroom wifi bluetooth ble module mcu risc-v",
        "description": "ESP32-C3-WROOM-02 Wi-Fi + BLE module with 10 uF + 100 nF on 3V3, the EN RC delay (10k, 1 uF) and pull-ups on the IO2, IO8 and IO9 strapping pins so it boots from flash. Keep copper away from the antenna end; it belongs on the board edge. Ports: +3V3, GND, EN, IO9 (BOOT), TXD, RXD and the GPIOs.",
        "parts": {"U1": {"lib": "RF_Module:ESP32-C3-WROOM-02", "value": "ESP32-C3-WROOM-02", "footprint": "RF_Module:ESP32-C3-WROOM-02"},
                  "C1": C("10uF", C0805), "C2": C("100nF"), "C3": C("1uF"), "R1": R("10k"), "R2": R("10k"), "R3": R("10k"), "R4": R("10k")},
        "nets": {"+3V3": "U1.1 C1.1 C2.1 R1.1 R2.1 R3.1 R4.1", "GND": "U1.9 U1.19 C1.2 C2.2 C3.2", "EN": "U1.2 R1.2 C3.1",
                 "IO9": "U1.8 R2.2", "IO8": "U1.7 R3.2", "IO2": "U1.16 R4.2", "TXD": "U1.12", "RXD": "U1.11"},
        "size": (22, 22), "fields": {"U1": ("Espressif", "ESP32-C3-WROOM-02-N4")},
    },
]


def board_has_zone(board):
    try:
        return bool(board.geometry().get("zones"))
    except Exception:
        return False


def ports(block):
    """The nets that leave the block, as its description lists them after "Ports:"."""
    tail = block["description"].split("Ports:")[1]
    names = [w.strip(" .") for w in tail.replace(" and the GPIOs", "").replace(" (the GPIO)", "").replace(" (USB 5 V)", "").replace(" (BOOT)", "").split(",")]
    return [n for n in names if n in block["nets"]]


def design_once(block, out, grow):
    folder = os.path.join(out, block["slug"])
    shutil.rmtree(folder, ignore_errors=True)
    project = kh.new(folder, block["slug"])
    sch = project.schematic()
    nets = {k: v.split() for k, v in block["nets"].items()}
    built = sch.build(block["parts"], nets, {block["name"]: list(block["parts"].keys())},
                      no_connect=block.get("nc", "").split(), labels=ports(block), notes={block["name"]: block["description"].split(" Ports:")[0]})
    for ref, (mfr, mpn) in block.get("fields", {}).items():
        sch.set(ref, MFR=mfr, MPN=mpn)
    sch.title(block["name"], rev="1")
    board = project.board()
    board.sync()
    W, H = block["size"][0] + grow, block["size"][1] + grow
    board.outline(0, 0, W, H)
    board.rules(clearance=0.2, track_width=0.2, min_track_width=0.15, min_clearance=0.2, edge_clearance=0.3)
    fixed = {r: (x + grow / 2, y, a) for r, (x, y, a) in block.get("fixed", {}).items()}
    board.autoplace(outline=(0, 0, W, H), fixed=fixed or None)
    # ground goes down to a pour on the back through vias beside the pads, as it will on the board the block lands
    # on; the pour itself is not part of the block (pack.py drops it), the vias are
    if "GND" in block["nets"]:
        board.zone("GND", layer="B.Cu")
    res = board.route(fill=True, time_s=60)
    board.cleanup()
    drc = board.check()
    project.save()
    return {"slug": block["slug"], "erc": sch.check().get("errors"), "drc": drc.get("errors"), "drc_kinds": drc.get("by_kind"),
            "left": res.get("left"), "vias": res.get("vias"), "size": [W, H], "problems": built.get("problems")}


def design(block, out):
    best = None
    for grow in (0, 2, 4, 7):
        r = design_once(block, out, grow)
        if not r["left"] and not r["drc"]:
            return r
        if best is None or (len(r["left"] or {}), r["drc"]) < (len(best[1]["left"] or {}), best[1]["drc"]):
            best = (grow, r)
    return design_once(block, out, best[0])


if __name__ == "__main__":
    out = sys.argv[1] if len(sys.argv) > 1 else "/tmp/starter-out"
    only = set(sys.argv[2:])
    os.makedirs(out, exist_ok=True)
    report = []
    for b in BLOCKS:
        if only and b["slug"] not in only:
            continue
        t = time.time()
        try:
            r = design(b, out)
        except Exception as e:
            r = {"slug": b["slug"], "error": str(e)}
        r["seconds"] = round(time.time() - t, 1)
        print(json.dumps(r), flush=True)
        report.append(r)
    with open(os.path.join(out, "report.json"), "w") as f:
        json.dump(report, f, indent=1)
