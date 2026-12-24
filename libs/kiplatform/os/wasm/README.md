# KIPLATFORM for WebAssembly

The browser's implementation of `kiplatform` (application, drivers, environment, io, policy, printing, secrets,
sysinfo, ui), used by the wasm engine in `pcbnew/wasm_engine` and built by `tools/wasm-engine/link.sh`. The
native builds do not compile this folder.

All files except `junction_extra.cpp` come from pcbjam's `wasm/kiplatform`
(https://github.com/atopile/pcbjam, forked from emergence-engineering/pcbjam, commit 01b3403f), which is
licensed under the GNU General Public License version 3, the same licence as KiCad and this repository.
`junction_extra.cpp` adds the functions Junction's sources call that pcbjam's KiCad did not have.
