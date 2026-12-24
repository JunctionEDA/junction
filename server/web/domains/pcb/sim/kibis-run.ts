// kibis-run — one of KIBIS's KU / KD decks through ngspice, as KIBIS_PIN::getKuKdFromFile runs it: a simulator of its
// own (SIMULATOR::CreateInstance( "ng-kibis" ), NGSPICE::Init's "set noaskquit" / "set nomoremode"), the deck loaded
// as a circuit whose control block then runs (NGSPICE::LoadNetlist, ngSpice_Circ: here `source`, the same
// inp_spsource reading), and the file its `write` leaves read back.  The deck ends with `quit`, which ends that
// ngspice: the run is over when the file is there (ngspice writes it in one step, before it quits) or when ngspice
// asks for its next command without having written it (a deck it could not run).
import { KIBIS_OUTPUT_FILE } from "./kibis";

/** What the run needs of an ngspice session (plugins/spice.ts SpiceSession or WorkerSpiceSession). */
export interface KibisSession {
  exec(commands: string[]): Promise<unknown>;
  write(path: string, data: string): void;
  read(path: string): Uint8Array | null | Promise<Uint8Array | null>;
}
/** Where the deck is put for `source`. */
const DECK_FILE = "/ibis/kibis.cir";

/** Run `deck` in `session` (a fresh one: the deck's `quit` ends it) and give the text of KIBIS_OUTPUT_FILE, or null. */
export async function runKibisDeck(session: KibisSession, deck: string, pollMs = 20): Promise<string | null> {
  await session.exec(["set noaskquit", "set nomoremode"]);
  session.write(DECK_FILE, deck);
  let stop = false;
  const ran = session.exec([`source ${DECK_FILE}`]).then(() => undefined, () => undefined);
  const written = (async (): Promise<Uint8Array | null> => {
    for (;;) {
      const d = await session.read(KIBIS_OUTPUT_FILE);
      if (d || stop) return d;
      await new Promise((go) => setTimeout(go, pollMs));
    }
  })();
  const first = await Promise.race([written, ran.then(() => "ran" as const)]);
  let data: Uint8Array | null;
  if (first === "ran") { stop = true; data = await written; }
  else data = first;
  return data ? new TextDecoder().decode(data) : null;
}
