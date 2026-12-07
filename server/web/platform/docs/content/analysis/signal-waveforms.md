---
title: Waveforms, eyes and DDR timing
summary: Simulate a net's waveform with reflections and crosstalk, see the eye of a serial link, check DDR flight times and skew, and export Touchstone files.
section: analysis
order: 3
new: true
where: Inspect → Signal Integrity... → Waveform, Eye / Channel, DDR Timing
keywords: [signal integrity, waveform, reflection, ringing, overshoot, crosstalk, ibis, ami, eye diagram, channel, equalization, ffe, ctle, dfe, ddr, flight time, skew, setup, hold, touchstone, s-parameters, snp, desktop]
---
These pages sit next to the plane and via checks in **Inspect → Signal Integrity...**. They read the routed board and its physical stackup: no extra setup is needed for common interfaces.

## Waveform

Pick a net and see the voltage at the driver and at every receiver.

![The Waveform tab: the SPI clock ICM_SCK from the STM32 to the IMU, with clean edges](an-si-waveform.webp)

- Each track is a transmission line with the impedance and delay of its width, layer and stackup. Vias, series resistors and termination are part of the net.
- **Sections** lists the net as the signal meets it, from the driver to each receiver and then the side branches and stubs: each run of track (layer, length, width), each via and each series part, with its impedance, the step from the section before it (more than 10 % is marked), its delay and where it starts and ends. Click a row to see it on the board. The Eye / Channel page has the same list.
- The driver and receivers use the part's **IBIS** model when a `.ibs` file sits next to the project. Without one, Junction uses a model for the interface it recognises from the net name (USB, Ethernet, DDR, 3.3 V CMOS and so on).
- You get the delay to each receiver, overshoot, undershoot and ringback, against the receiver's thresholds.
- **Crosstalk:** neighbouring tracks that run alongside are switched too, and the noise they put on the net is shown.

## Eye / Channel

For a serial link (USB, PCIe, HDMI, SATA, Ethernet, MIPI, LVDS...) Junction builds the channel from the routed pair, sends a long random bit pattern through it and draws the **eye diagram**, with its height, width and the loss at half the bit rate.

![The Eye / Channel tab: the USB pair DP/DN at 0.48 Gb/s, passing the mask](an-si-eye.webp)

- The rate comes from the interface. For a net it does not recognise, give the rate.
- Equalization: transmitter FFE taps, a CTLE and DFE taps, or the parameters of an IBIS-AMI model.
- The eye is checked against the interface's mask.
- The plot reads like KiCad's simulator and a sampling scope: the traces of every bit in one colour, darker where more bits pass; time in ps from the bit centre; the voltage at the receiver (a pair round 0 V); the reference level dashed; the mask in red; thin markers for the eye's height and width at the target BER. The two lines above it name the net and receiver, the rate, interface, termination and equalisation, the eye size and the mask result with its margin.
- The receiver's termination is part of the channel. A DDR data line gets the memory's on-die termination (60 Ω to VTT for DDR3, 48 Ω to VDDQ for DDR4) unless you set `odt` and `odt_to` in the pin models; `odt` 0 takes it off. The eye is drawn at the voltage the termination holds the line at, so a DDR3 eye sits round VTT.
- The plot names the net, both ends, the rate, the pin model and the termination. Time runs in picoseconds from the bit's centre, voltage is at the receiver's die, and the eye's height and width at the target bit error ratio are marked beside the mask and the verdict.

## DDR timing

Junction finds the DDR bus by its net names (DQ, DQS, DM, address, command, clock) and works out each signal's flight time with the reference-load method, including fly-by and VTT termination. It reports the skew within each byte lane, address and command against the clock, and the setup and hold margins.


## Touchstone

**simulate_em** (and the harness's `board.em(touchstone=...)`) can save the result as a Touchstone `.sNp` file in the project. The channel page reads `.sNp` files too.

## In the desktop app

**Inspect → Signal Integrity...** in the desktop board editor has the same pages: **Waveform**, **Eye / Channel** and **DDR Timing**, beside the return path and stub checks. They run the browser's simulators, ported to C++ and checked against them on real boards, so both give the same numbers.

- **Waveform:** type or pick the net and press **Run**. The driver and every receiver are plotted against VIH and VIL, each receiver's delay, overshoot, ringback and settling time are listed, and the coupled tracks are listed with their crosstalk and its waveform at the receiver. Click a coupled run to go to it on the board.
- **Eye / Channel:** pick the net, or a Touchstone file from the project. The eye is drawn as a density plot with the interface's mask.
- **DDR Timing:** finds the bus, lists every timing check with its margin (failures first) and each net's flight time to every memory.

The pages read the `.ibs`, `.ami` and `.sNp` files in the project folder and the two folders under it. Findings with a place are marked on the board while the page is shown. The dialog stays open while you edit, so you can change the routing and run again.

## From the AI assistant and scripts

- MCP: `check_signal_integrity` with `mode` `waveform`, `channel` or `ddr`.
- Python harness: `board.si_waveform()`, `board.eye()`, `board.ddr_timing()`.

> [!tip]
> Put the vendor's `.ibs` and `.ami` files next to the project for the most accurate waveforms and eyes.
