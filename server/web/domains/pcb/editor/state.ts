// editor — GENERATED SOURCE MODULE (split from the former static/app.js; static/dist/editor.js is the esbuild output of web/domains/pcb/editor/index.ts — edit these modules, not the bundle).
/** The editor's mutable state — every former top-level `let` of the original script, referenced as E.<name>. */
export const E: any = {
  toastN: 0,
  ws: null,
  retries: 0,
  canJoin: false,
  viewOnly: false,
  canComment: false,   // commenter or editor, and signed in (server/src/access.rs decides; this is what the interface offers)
  overrideLocks: false,   // the aux bar's "Override locks": locked board items may be moved, turned, flipped and deleted
  myClientId: "",
  wsToken: "",
  IU: 1e6,
  vbPerMm: 1,
  DOC_TYPE: "kicad_pcb",
  ITEM_TYPE: "FOOTPRINT",
  sheets: [],
  vb: [0, 0, 297, 210],
  items: [],
  selected: null,
  drag: null,
  pan: null,
  zoom: 1,
  panX: 0,
  panY: 0,
  tool: "select",
  editsSeen: 0,
  opN: 0,
  lastPresence: 0,
  lastPresenceMm: null,
  presenceTimer: 0,
  // Ops we have applied locally and sent (or made offline) that the server has not acked yet;
  // clientOpId -> {docId, changes}.  Replayed on every (re)join — see net.ts replayPending.
  pendingOps: new Map(),
  joinedDocId: null,
  lastSeq: 0,
  // the text the open document was parsed from and the op counter at that moment, until the live session's
  // first snapshot arrives (net.ts: an identical snapshot is not parsed again)
  loadedText: null,
  loadedOpN: 0,
  loadedSeq: 0,   // the seq the loaded document stands at: the snapshot's, or the last edit openDoc applied on top

  resyncAt: 0,
  applyFailed: false,
  lastLiveMove: 0,
  followPeer: null,
  /** a collaborator to follow as soon as they appear in the document being opened (Collaborators' Go to) */
  pendingFollow: null as string | null,
  followCursor: false,
  followPresentation: false,
  presenting: false,
  suppressBreakout: false,
  peerState: {},
  comments: [],
  projectComments: [],   // the threads about the project as a whole, on no document (comments.ts)
  openThread: null,
  pendingThread: null,
  chatSay: null,   // what this person is saying at their cursor (chat.ts cursor chat), sent with presence as `say`   // a thread to open once its document has loaded (comments.ts)
  layers: {},
  renderTimer: 0,
  renderDirtySince: 0,
  baseVersion: 0,
  kdoc: null,
  hiddenLayers: new Set(),
  layersSeeded: false,
  gridOn: true,
  snapOn: true,
  gridPitch: 1.27,
  localOrigin: [0, 0],
  lastCursorMm: [0, 0],
  lastClient: null,   // the pointer's last client position over the canvas (where a Clarify Selection popup opens)
  hooks: {},          // candidatesAt / clarify / handoffDrag / selectionKeys (menu-actions.ts: ids + picked pads) for the tool modules' hover selection (contextmenu.ts, gestures.ts)
  polarCoords: false,
  crosshairMode: "small",
  renderOpts: {},
  measure: null,
  measureCursor: null,   // MeasureTool's resolved (snapped) cursor, forced as the crosshair position
  measureSnap: null,     // the anchor it snapped to: { p, t } for the snap indicator
  zoomRect: null,
  activeLayer: "",
  markers: [],
  proSettings: null,
  druText: null,
  selection: new Set(),
  selMode: "rect",
  boxSel: null,
  highlightIds: null,
  sharedNetHighlight: null,
  escClearsHighlight: true,     // PCBNEW_SETTINGS m_ESCClearsNetHighlight (Preferences > PCB Editor > Editing Options)
  ctrlClickHighlight: false,    // PCBNEW_SETTINGS m_CtrlClickHighlight: Ctrl+click highlights the net instead of toggling the selection
  selField: null,
  selFields: [],  // more schematic fields picked with E.selField by Shift / Ctrl+click ({id, name}); only read while selField is set
  selPins: [],    // bare symbol pins [{id, number}] (SCH_PIN_T selected on their own; Shift / Ctrl+click adds and toggles)
  fdrag: null,
  renderReq: 0,
  lastStageW: 0,
  viewTouched: false,
  lastFpHit: null,
  connectGen: 0,
  panes: {},
  units: "mm",
  lastImperial: "mil",   // COMMON_TOOLS::m_imperialUnit: Ctrl+U returns to it, metric lists show it second
};
((typeof window !== "undefined" ? window : globalThis) as unknown as { CollabEditor: unknown })["CollabEditor"] = E;
