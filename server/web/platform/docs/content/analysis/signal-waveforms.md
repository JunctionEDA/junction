---
title: Waveforms, eyes and DDR timing
summary: Simulate a net's waveform with reflections and crosstalk, see the eye of a serial link, check DDR flight times and skew, and export Touchstone files.
section: analysis
order: 3
new: true
where: Inspect → Signal Integrity... → Waveform, Eye / Channel, DDR Timing
keywords: [signal integrity, waveform, reflection, ringing, overshoot, crosstalk, ibis, ami, eye diagram, channel, equalization, ffe, ctle, dfe, ddr, flight time, skew, setup, hold, touchstone, s-parameters, snp]
---
These pages sit next to the plane and via checks in **Inspect → Signal Integrity...**. They read the routed board and its physical stackup: no extra setup is needed for common interfaces.

## Waveform

Pick a net and see the voltage at the driver and at every receiver.

![The Waveform tab: the SPI clock ICM_SCK from the STM32 to the IMU, with clean edges](an-si-waveform.webp)

- Each track is a transmission line with the impedance and delay of its width, layer and stackup. Vias, series resistors and termination are part of the net.
- The driver and receivers use the part's **IBIS** model when a `.ibs` file sits next to the project. Without one, Junction uses a model for the interface it recognises from the net name (USB, Ethernet, DDR, 3.3 V CMOS and so on).
- You get the delay to each receiver, overshoot, undershoot and ringback, against the receiver's thresholds.
- **Crosstalk:** neighbouring tracks that run alongside are switched too, and the noise they put on the net is shown.

## Eye / Channel

For a serial link (USB, PCIe, HDMI, SATA, Ethernet, MIPI, LVDS...) Junction builds the channel from the routed pair, sends a long random bit pattern through it and draws the **eye diagram**, with its height, width and the loss at half the bit rate.

![The Eye / Channel tab: the USB pair DP/DN at 0.48 Gb/s, passing the mask](an-si-eye.webp)

- The rate comes from the interface. For a net it does not recognise, give the rate.
- Equalization: transmitter FFE taps, a CTLE and DFE taps, or the parameters of an IBIS-AMI model.
- The eye is checked against the interface's mask.

## DDR timing

Junction finds the DDR bus by its net names (DQ, DQS, DM, address, command, clock) and works out each signal's flight time with the reference-load method, including fly-by and VTT termination. It reports the skew within each byte lane, address and command against the clock, and the setup and hold margins.


## Touchstone

**simulate_em** (and the harness's `board.em(touchstone=...)`) can save the result as a Touchstone `.sNp` file in the project. The channel page reads `.sNp` files too.

## From the AI assistant and scripts

- MCP: `check_signal_integrity` with `mode` `waveform`, `channel` or `ddr`.
- Python harness: `board.si_waveform()`, `board.eye()`, `board.ddr_timing()`.

> [!tip]
> Put the vendor's `.ibs` and `.ami` files next to the project for the most accurate waveforms and eyes.
