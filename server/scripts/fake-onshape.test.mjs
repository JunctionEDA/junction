// Tests of the stand-in Onshape itself (fake-onshape.mjs): that it is as strict as the real one, that its model gives
// the read-backs of server/onshape/test/fixtures, and that its STEP files are real ones.
//
//   node --test scripts/fake-onshape.test.mjs         (from server/; ONSHAPE_FIXTURES=<folder with compare-read.mjs> when not merged yet)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildModel, readBack, readFeatureStudio, startFake } from './fake-onshape.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url)), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const JSON_TYPE = 'application/json;charset=UTF-8; qs=0.09', basic = (k) => 'Basic ' + Buffer.from(k).toString('base64'), ADA = basic('fakeAccessAda:fakeSecretAda'), FRED = basic('fakeAccessFred:fakeSecretFred');
const DATA = { format: 'junction-board/1', seq: 12, board: 'demo', origin: [100, 92], pcb: { key: 'BOARD', t: 1.6, edge: [[40, 0], [40, 30], [3, 30], [0, 27, 0.8787, 29.1213], [0, 0]] }, cutouts: [], holes: [{ key: 'h1#1', name: 'H1', x: 3.5, y: 3.5, d: 3.2, plated: false }],
  parts: [{ key: 'u1', name: 'U1', x: 20, y: 15, rot: 30, side: 'top', h: 1.6, edge: [[-2, -2], [2, -2], [2, 2], [-2, 2]] }], keepouts: [], notes: [] };
const FS = (n, eid, mv) => `FeatureScript ${n};
import(path : "onshape/std/common.fs", version : "${n}.0");
BoardData::import(path : "${eid}", version : "${mv}");
// export const notMe = defineFeature(function() {});
annotation { "Feature Type Name" : "Junction board" }
export const junctionBoard = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Parts", "Default" : true }
        definition.parts is boolean;
        annotation { "Name" : "Clearance" }
        isLength(definition.clearance, NONNEGATIVE_LENGTH_BOUNDS);
    }
    { const data = BoardData::BLOB_DATA.jsonData; });
`;
const SCRIPT = 'function(context is Context, queries) { return "junction"; }';

/** Calls as the Junction server makes them. */
const client = (f, auth = ADA) => async (method, p, body, headers = {}) => {
  const form = body instanceof FormData, r = await fetch(f.url + p, { method, redirect: 'manual', headers: { ...(auth ? { authorization: auth } : {}), accept: JSON_TYPE, ...(body && !form ? { 'content-type': JSON_TYPE } : {}), ...headers }, body: body === undefined ? undefined : form ? body : typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch { /* not JSON */ } return { status: r.status, j, text, headers: r.headers };
};
const file = (o, field = 'file') => { const x = new FormData(); x.append(field, new Blob([typeof o === 'string' ? o : JSON.stringify(o)], { type: 'application/json' }), 'demo data.json'); x.append('encodedFilename', 'demo data.json'); x.append('storeInDocument', 'true'); return x; };
const PARAMS = [{ btType: 'BTMParameterBoolean-144', parameterId: 'parts', value: true }, { btType: 'BTMParameterQuantity-147', parameterId: 'clearance', expression: '0 mm' }];
/** The tabs and the feature of a link, made call by call. */
async function link(f, call = client(f), o = {}) {
  const doc = await call('POST', '/api/v6/documents', { name: 'Demo', isPublic: !!o.isPublic }); assert.equal(doc.status, 200, doc.text); const d = doc.j.id, w = doc.j.defaultWorkspace.id, dw = `d/${d}/w/${w}`;
  const blob = await call('POST', `/api/v6/blobelements/${dw}`, file(DATA)); assert.equal(blob.status, 200, blob.text);
  const st = await call('POST', `/api/v6/featurestudios/${dw}`, { name: 'Junction features' }), cur = await call('GET', `/api/v6/featurestudios/${dw}/e/${st.j.id}`), n = /^FeatureScript (\d+);/.exec(cur.j.contents)[1];
  const put = await call('POST', `/api/v6/featurestudios/${dw}/e/${st.j.id}`, { contents: FS(n, blob.j.id, blob.j.microversionId), serializationVersion: cur.j.serializationVersion, sourceMicroversion: cur.j.sourceMicroversion, rejectMicroversionSkew: false }); assert.equal(put.status, 200, put.text);
  const specs = await call('GET', `/api/v6/featurestudios/${dw}/e/${st.j.id}/featurespecs`), ps = await call('POST', `/api/v9/partstudios/${dw}`, { name: 'Demo' });
  const feature = { btType: 'BTMFeature-134', featureType: 'junctionBoard', namespace: specs.j.featureSpecs[0].namespace, name: 'Junction board', suppressed: false, parameters: PARAMS };
  const add = (x = {}) => call('POST', `/api/v9/partstudios/${dw}/e/${ps.j.id}/features`, { btType: 'BTFeatureDefinitionCall-1406', feature: { ...feature, ...x } });
  const L = { d, w, dw, blob: blob.j.id, fs: st.j.id, ps: ps.j.id, call, add, read: async () => { const r = await call('POST', `/api/v6/partstudios/${dw}/e/${ps.j.id}/featurescript`, { script: SCRIPT, queries: {} }); assert.equal(r.status, 200, r.text); return r.j.result ? JSON.parse(r.j.result.value) : r.j; }, write: (o2) => call('POST', `/api/v6/blobelements/${dw}/e/${blob.j.id}`, file(o2)) };
  if (o.feature !== false) { const r = await add(); assert.equal(r.j.featureState.featureStatus, 'OK', r.text); } return L;
}
const withFake = (name, opts, fn) => test(name, async () => { const f = await startFake({ port: 0, ...opts }); try { await fn(f); } finally { await f.close(); } });

withFake('a link: tabs, feature, read-back, and the feature follows the data tab', {}, async (f) => {
  const L = await link(f); let r = await L.read(); assert.equal(r.seq, 12); assert.equal(r.status, 'ok'); assert.deepEqual(r.parts, [['u1', 0]]); assert.equal(r.pcb.n, 1); assert.equal(r.pcb.top.filter((e) => e[0] === 'A').length, 1);
  const before = (await L.call('GET', `/api/v6/documents/${L.dw}/elements`)).j; await L.write({ ...DATA, seq: 13 }); const after = (await L.call('GET', `/api/v6/documents/${L.dw}/elements`)).j;
  assert.deepEqual(after.map((t) => t.elementType), ['PARTSTUDIO', 'ASSEMBLY', 'BLOB', 'FEATURESTUDIO', 'PARTSTUDIO']); assert.equal(after[2].dataType, 'application/json');
  for (const id of [L.blob, L.fs, L.ps]) assert.notEqual(before.find((t) => t.id === id).microversionId, after.find((t) => t.id === id).microversionId, 'a new microversion for every tab the write reaches');
  assert.equal((await L.read()).seq, 13); const src = (await L.call('GET', `/api/v6/featurestudios/${L.dw}/e/${L.fs}`)).j.contents; assert.match(src, new RegExp(after[2].microversionId));
  const list = (await L.call('GET', `/api/v9/partstudios/${L.dw}/e/${L.ps}/features`)).j; assert.equal(list.features[0].namespace, `e${L.fs}::m${after[3].microversionId}`); assert.equal(list.featureStates[list.features[0].featureId].featureStatus, 'OK');
});

withFake('--stale-imports: the old data stays until the import line is changed', { staleImports: true }, async (f) => {
  const L = await link(f), up = await L.write({ ...DATA, seq: 13 }); assert.equal((await L.read()).seq, 12);
  const cur = (await L.call('GET', `/api/v6/featurestudios/${L.dw}/e/${L.fs}`)).j; await L.call('POST', `/api/v6/featurestudios/${L.dw}/e/${L.fs}`, { contents: cur.contents.replace(/(BoardData::import\(path : "\w+", version : ")\w+/, `$1${up.j.microversionId}`) }); assert.equal((await L.read()).seq, 13);
});

withFake('what Onshape refuses is refused', {}, async (f) => {
  const L = await link(f, client(f), { feature: false }), c = L.call, is = async (p, status, re) => { const r = await p; assert.equal(r.status, status, r.text); if (re) assert.match(r.text, re); if (status >= 400) assert.deepEqual(Object.keys(r.j).sort(), ['code', 'message', 'moreInfoUrl', 'status']); };
  await is(client(f, null)('GET', '/api/v6/documents'), 401); await is(client(f, basic('fakeAccessAda:wrong'))('GET', '/api/v6/users/sessioninfo'), 401); assert.equal((await client(f, null)('GET', '/api/v6/users/sessioninfo')).status, 204);
  await is(c('GET', '/api/documents'), 404); await is(c('GET', '/api/v99/documents'), 404); await is(c('GET', '/api/v6/nothing'), 404); await is(c('PUT', '/api/v6/documents'), 405); await is(c('GET', '/api/v6/documents/000000000000000000000000'), 404);
  await is(c('POST', '/api/v6/documents', '{"name":"x"', { 'content-type': JSON_TYPE }), 400); await is(c('POST', '/api/v6/documents', '{"name":"x"}', { 'content-type': 'text/plain' }), 415); await is(c('GET', '/api/v6/documents', undefined, { accept: 'image/png' }), 406);
  const run = (b) => c('POST', `/api/v6/partstudios/${L.dw}/e/${L.ps}/featurescript`, b); await is(run({ script: SCRIPT, queries: [] }), 400, /LinkedHashMap/); await is(run({ queries: {} }), 400); assert.equal((await run({ script: SCRIPT })).status, 200, 'both open-source clients leave queries out');
  for (const script of ['return 1;', `import(path : "x", version : "1");\n${SCRIPT}`]) { const r = await run({ script, queries: {} }); assert.equal(r.status, 200); assert.equal(r.j.result, null); assert.ok(r.j.notices[0].message); }
  await is(c('POST', `/api/v6/blobelements/${L.dw}`, file(DATA, 'data')), 400, /form field/); await is(c('POST', `/api/v6/blobelements/${L.dw}`, DATA), 415); await is(c('POST', `/api/v6/blobelements/${L.dw}/e/${L.fs}`, file(DATA)), 400, /not a Blob/);
  await is(L.add({ btType: undefined }), 400, /Feature has invalid type/); const st = async (x) => (await L.add(x)).j.featureState.featureStatus;
  assert.equal(await st({ parameters: PARAMS.slice(1) }), 'ERROR', 'a parameter left out'); assert.equal(await st({ parameters: [PARAMS[0], { ...PARAMS[1], btType: 'BTMParameterString-149', value: '0 mm' }] }), 'ERROR'); assert.equal(await st({ namespace: '' }), 'ERROR'); assert.equal(await st({ featureType: 'other' }), 'ERROR'); assert.equal(await st({}), 'OK');
  await is(client(f, FRED)('GET', `/api/v6/documents/${L.dw}/elements`), 403); f.controls.document({ doc: L.d, do: 'share', user: 'fred', role: 'READ' }); assert.equal((await client(f, FRED)('GET', `/api/v6/documents/${L.dw}/elements`)).status, 200); await is(client(f, FRED)('POST', `/api/v6/blobelements/${L.dw}`, file(DATA)), 403);
  await is(client(f, basic('fakeAccessRita:fakeSecretRita'))('POST', '/api/v6/documents', { name: 'x' }), 403); f.controls.document({ doc: L.d, do: 'delete' }); await is(c('GET', `/api/v6/documents/${L.dw}/elements`), 404);
});

withFake('plans, the yearly limit, rate limits, lost connections, keys taken away', { limit: 3 }, async (f) => {
  const c = client(f), fred = client(f, FRED); let r = await fred('POST', '/api/v6/documents', { name: 'x', isPublic: false }); assert.equal(r.status, 409); assert.equal((await fred('POST', '/api/v6/documents', { name: 'x', isPublic: true })).status, 200);
  for (let i = 0; i < 3; i++) assert.equal((await c('GET', '/api/v6/documents')).status, 200); assert.equal((await c('GET', '/api/v6/documents')).status, 402); assert.equal(f.controls.user({ login: 'ada' }).used, 3, 'an error is not counted'); f.controls.user({ login: 'ada', limit: 5000 });
  f.controls.next({ status: 429, retryAfter: 2 }); r = await c('GET', '/api/v6/documents'); assert.equal(r.status, 429); assert.equal(r.headers.get('retry-after'), '2'); assert.equal((await c('GET', '/api/v6/documents')).status, 200);
  f.controls.next({ drop: true }); await assert.rejects(c('GET', '/api/v6/documents')); const n = f.state.docs.size; f.controls.next({ drop: 'after', match: '^POST' }); await assert.rejects(c('POST', '/api/v6/documents', { name: 'lost' })); assert.equal(f.state.docs.size, n + 1, 'made, though the answer got lost');
  f.controls.revoke({ login: 'ada' }); assert.equal((await c('GET', '/api/v6/documents')).status, 401); assert.equal(f.controls.calls().filter((x) => x.counted && x.user === 'ada').length, f.controls.user({ login: 'ada' }).used);
});

/** Somebody who listens to webhooks. */
async function listener(answer = () => 200) { const got = [], s = http.createServer(async (q, a) => { let t = ''; for await (const c of q) t += c; const m = JSON.parse(t); got.push({ ...m, path: q.url }); a.writeHead(answer(m)).end(); }); await new Promise((r) => s.listen(0, '127.0.0.1', r)); return { got, url: `http://127.0.0.1:${s.address().port}/hook`, close: () => s.close() }; }
withFake('webhooks: register first, then one event for a burst, twice and out of order on request', {}, async (f) => {
  const L = await link(f), l = await listener(), body = { events: ['onshape.model.lifecycle.changed'], options: { collapseEvents: true }, url: l.url, documentId: L.d, isTransient: false, name: 'Junction' }; const r = await L.call('POST', '/api/v6/webhooks', body); assert.equal(r.status, 200); assert.equal(l.got[0].event, 'webhook.register', 'it arrives before the answer');
  assert.equal(r.j.isTransient, false); await L.write({ ...DATA, seq: 13 }); await L.write({ ...DATA, seq: 14 }); await sleep(400); assert.equal(l.got.length, 2); assert.deepEqual([l.got[1].event, l.got[1].documentId, l.got[1].webhookId], ['onshape.model.lifecycle.changed', L.d, r.j.id]);
  f.controls.webhooks({ mode: 'twice' }); f.controls.edit({ op: 'transform', key: 'U1', dx: 2 }); await sleep(400); assert.equal(l.got.length, 4); assert.equal(l.got[2].messageId, l.got[3].messageId);
  f.controls.webhooks({ mode: 'shuffle' }); f.controls.edit({ op: 'transform', key: 'U1', dx: 2 }); await sleep(250); f.controls.edit({ op: 'transform', key: 'U1', dx: 2 }); await sleep(500); assert.equal(l.got.length, 6); assert.ok(l.got[4].timestamp > l.got[5].timestamp, 'the newer one came first');
  assert.equal((await L.call('GET', '/api/v6/webhooks')).j.items.length, 1); assert.equal((await L.call('DELETE', `/api/v6/webhooks/${r.j.id}`)).status, 204); await sleep(60); assert.equal(l.got[6].event, 'webhook.unregister'); assert.equal((await L.call('DELETE', `/api/v6/webhooks/${r.j.id}`)).status, 404); l.close();
  const no = await listener(() => 404), q = await L.call('POST', '/api/v6/webhooks', { ...body, url: no.url }); assert.equal(q.status, 200); assert.equal((await L.call('GET', `/api/v6/webhooks/${q.j.id}`)).status, 404, 'cancelled without a word'); no.close();
  assert.equal((await L.call('POST', '/api/v6/webhooks', { ...body, events: ['x'] })).status, 400); assert.equal((await L.call('POST', '/api/v6/webhooks', { ...body, documentId: undefined })).status, 400);
});

withFake('OAuth: allow, deny, one use of each code and refresh token, an expired token', {}, async (f) => {
  const back = 'http://127.0.0.1:1/cb', go = (q) => fetch(`${f.url}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: 'cid', redirect_uri: back, state: 's 1', ...q })}`, { redirect: 'manual' }), form = (o) => fetch(`${f.url}/oauth/token`, { method: 'POST', body: new URLSearchParams({ client_id: 'cid', client_secret: 'sec', ...o }) });
  const u = new URL((await go()).headers.get('location')); assert.equal(u.searchParams.get('state'), 's 1'); const code = u.searchParams.get('code'); assert.equal((await form({ grant_type: 'authorization_code', code, redirect_uri: 'http://else' })).status, 400);
  const code2 = new URL((await go()).headers.get('location')).searchParams.get('code'), t = await (await form({ grant_type: 'authorization_code', code: code2, redirect_uri: back })).json(); assert.equal(t.token_type, 'bearer'); assert.equal((await client(f, `Bearer ${t.access_token}`)('GET', '/api/v6/users/sessioninfo')).j.name, 'Ada Lovelace'); assert.equal(f.controls.state().appCalls, 1, "charged to the app, not to Ada"); assert.equal(f.controls.user({ login: 'ada' }).used, 0);
  const t2 = await (await form({ grant_type: 'refresh_token', refresh_token: t.refresh_token })).json(); assert.notEqual(t2.refresh_token, t.refresh_token); const again = await form({ grant_type: 'refresh_token', refresh_token: t.refresh_token }); assert.equal(again.status, 400); assert.deepEqual(await again.json(), { error: 'invalid_grant' });
  f.controls.oauth({ expireTokens: true }); assert.equal((await client(f, `Bearer ${t2.access_token}`)('GET', '/api/v6/users/sessioninfo')).status, 401); f.controls.oauth({ mode: 'deny' }); assert.equal(new URL((await go()).headers.get('location')).searchParams.get('error'), 'access_denied'); f.controls.oauth({ mode: 'page' }); assert.match(await (await go()).text(), /id="allow"/);
});

let ocp; const kernel = () => (ocp ||= (async () => { const dist = path.join(HERE, '..', 'node_modules', 'replicad-opencascadejs', 'dist'), init = (await import(pathToFileURL(path.join(dist, 'replicad_single.js')).href)).default; return init({ wasmBinary: fs.readFileSync(path.join(dist, 'replicad_single.wasm')) }); })());
/** Bodies and volume (mm3) of a STEP file, read by OpenCascade. */
async function solids(step) { const oc = await kernel(); oc.FS.writeFile('/a.step', step); const r = new oc.STEPControl_Reader(); assert.equal(r.ReadFile('/a.step'), 'IFSelect_RetDone'); r.TransferRoots(new oc.Message_ProgressRange()); const s = r.OneShape(), p = new oc.GProp_GProps(); oc.BRepGProp.VolumeProperties(s, p, false, false, false); let n = 0; for (const e = new oc.TopExp_Explorer(s, oc.TopAbs_ShapeEnum.TopAbs_SOLID, oc.TopAbs_ShapeEnum.TopAbs_SHAPE); e.More(); e.Next()) n++; const c = p.CentreOfMass(); return { n, volume: p.Mass(), at: [c.X(), c.Y(), c.Z()], valid: new oc.BRepCheck_Analyzer(s, true, false, false).IsValid() }; }
withFake('STEP: polls, the parts asked for, metres, a storage address that refuses our key, a failure', {}, async (f) => {
  const L = await link(f); f.controls.edit({ op: 'prism', name: 'Case', poly: [[-2, -2], [42, -2], [42, 32], [-2, 32]], holes: [[[0, 0], [40, 0], [40, 30], [0, 30]]], z0: -4, z1: 8 }); const others = (await L.read()).others; assert.equal(others.length, 1); assert.equal(others[0].name, 'Case');
  const exp = async (o = {}, kind = 'partstudios', tab = L.ps) => { let j = (await L.call('POST', `/api/v6/${kind}/${L.dw}/e/${tab}/translations`, { formatName: 'STEP', storeInDocument: false, flattenAssemblies: false, ...o })).j, polls = 0; assert.equal(j.requestState, 'ACTIVE'); while (j.requestState === 'ACTIVE') { j = (await L.call('GET', `/api/v6/translations/${j.id}`)).j; polls++; } return { ...j, polls }; };
  const get = (j, h = {}) => L.call('GET', `/api/v6/documents/d/${L.d}/externaldata/${j.resultExternalDataIds[0]}`, undefined, { accept: '*/*', ...h }); let j = await exp({ partIds: others[0].id }); assert.equal(j.polls, 2); let s = await solids((await get(j)).text); assert.equal(s.n, 1); assert.ok(s.valid); assert.ok(Math.abs(s.volume - (44 * 34 - 40 * 30) * 12) < 0.01, String(s.volume)); assert.equal((await get(j, { accept: JSON_TYPE })).status, 406);
  f.controls.translations({ unit: 'm', redirect: true, polls: 1 }); j = await exp({ partIds: others[0].id }); const r = await get(j); assert.equal(r.status, 307); const at = r.headers.get('location'); assert.equal((await fetch(at, { headers: { authorization: ADA } })).status, 400); const text = await (await fetch(at)).text(); assert.match(text, /SI_UNIT\(\$,\.METRE\.\)/); s = await solids(text); assert.ok(Math.abs(s.volume - (44 * 34 - 40 * 30) * 12) < 0.01, 'metres in the file, the same body');
  f.controls.translations({ redirect: false, unit: 'mm' }); const all = await solids((await get(await exp())).text); assert.equal(all.n, 3); assert.ok(all.valid); const asm = (await L.call('GET', `/api/v6/documents/${L.dw}/elements?elementType=ASSEMBLY`)).j[0].id; assert.equal((await solids((await get(await exp({}, 'assemblies', asm))).text)).n, 3);
  const inside = async () => (await L.call('GET', `/api/v6/assemblies/${L.dw}/e/${asm}?includeMateFeatures=false`)).j, plain = await inside(); assert.equal(plain.rootAssembly.instances.length, 3); assert.deepEqual(plain.rootAssembly.occurrences[0].transform, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]); assert.ok(plain.rootAssembly.instances.some((i) => i.partId === others[0].id && i.elementId === L.ps && i.name === 'Case <1>'));
  f.controls.assemble({ studio: L.ps, x: 100, z: 5, rotZ: 90 }); const put = await inside(), T = put.rootAssembly.occurrences[0].transform.map((v) => +v.toFixed(9) + 0); assert.equal(put.rootAssembly.instances.length, 3); assert.deepEqual(put.rootAssembly.occurrences.map((o) => o.path[0]), put.rootAssembly.instances.map((i) => i.id)); assert.deepEqual(T, [0, -1, 0, 0.1, 1, 0, 0, 0, 0, 0, 1, 0.005, 0, 0, 0, 1]);
  const moved = await solids((await get(await exp({}, 'assemblies', asm))).text); assert.ok(Math.abs(moved.volume - all.volume) < 0.01); [100 - all.at[1], all.at[0], all.at[2] + 5].forEach((v, i) => assert.ok(Math.abs(v - moved.at[i]) < 1e-4, `${moved.at}`));
  assert.equal((await L.call('POST', `/api/v6/partstudios/${L.dw}/e/${L.ps}/translations`, { formatName: 'STEP', storeInDocument: false, partIds: 'XXX' })).status, 400); f.controls.translations({ fail: 'The model is broken' }); j = await exp(); assert.equal(j.requestState, 'FAILED'); assert.equal(j.failureReason, 'The model is broken');
});

test('a Feature Studio is read for its features, parameters and imports', () => {
  const s = readFeatureStudio(FS(2960, 'a'.repeat(24), 'b'.repeat(24))); assert.deepEqual(s.errors, []); assert.deepEqual(s.imports, [{ ns: 'BoardData', eid: 'a'.repeat(24), mv: 'b'.repeat(24) }]); assert.equal(s.features.length, 1, 'what is in a comment is not a feature'); assert.deepEqual([...s.features[0].params].map(([id, p]) => [id, p.kind]), [['parts', 'boolean'], ['clearance', 'quantity']]);
  assert.ok(readFeatureStudio(FS('{{STD}}', 'a', 'b')).errors.length, 'placeholders left in'); assert.ok(readFeatureStudio('import(path : "onshape/std/common.fs", version : "2960.0");').errors.length);
});

const FIX = [process.env.ONSHAPE_FIXTURES, path.join(HERE, '..', 'onshape', 'test')].find((d) => d && fs.existsSync(path.join(d, 'compare-read.mjs')));
test('the read-backs of server/onshape/test/fixtures', { skip: !FIX && 'the fixtures are not here (set ONSHAPE_FIXTURES)' }, async () => {
  const { fixtures, sameRead } = await import(pathToFileURL(path.join(FIX, 'compare-read.mjs')).href), all = fixtures(); assert.ok(all.length >= 30);
  for (const x of all) assert.deepEqual(sameRead(x.read, readBack(buildModel(x.data, x.edits)), x), [], x.name);
});

const RUN = FIX && path.join(FIX, 'fs-run.mjs'), noRun = !RUN || !fs.existsSync(RUN) ? 'onshape/test/fs-run.mjs is not here' : await (await import(pathToFileURL(RUN).href)).missing();
test('the real FeatureScript and the model of it read the same', { skip: noRun || false }, async (t) => {
  const { fixtures, sameRead } = await import(pathToFileURL(path.join(FIX, 'compare-read.mjs')).href), all = fixtures().filter((x) => ['corner-cut', 'part-flipped', 'part-round-sides', 'keepout-made', 'round-board', 'many-changes'].includes(x.name)); assert.equal(all.length, 6);
  const { evaluate } = await import(pathToFileURL(RUN).href); for (const x of all) await t.test(x.name, async () => { const r = await evaluate({ json: x.data, edits: x.edits }); assert.ok(r.result, JSON.stringify(r.notices)); assert.deepEqual(sameRead(JSON.parse(r.result), readBack(buildModel(x.data, x.edits)), x), []); });
});

test('the geometry: arcs cut by arcs, holes over the edge, edges that touch, a hole inside a cut', () => {
  const B = (edits, more = {}) => readBack(buildModel({ ...DATA, holes: [], parts: [], ...more }, edits)).pcb, count = (p, k) => p.top.filter((e) => e[0] === k).length; 
  let p = B([{ op: 'cut', circle: [40, 15, 5] }]); assert.deepEqual([count(p, 'A'), count(p, 'L'), p.n], [2, 5, 1]); p = B([{ op: 'cut', circle: [0, 30, 3] }]); assert.deepEqual([count(p, 'A'), count(p, 'L')], [1, 4], 'the round corner cut away by a circle round it');
  p = B([{ op: 'cut', rect: [10, 10, 20, 20] }, { op: 'cut', circle: [15, 15, 2] }]); assert.equal(count(p, 'C'), 0, 'a hole in a hole is nothing'); p = B([{ op: 'cut', rect: [10, 10, 20, 20] }, { op: 'cut', rect: [20, 10, 25, 20] }]); assert.equal(count(p, 'L'), 4 + 6, 'two cuts side by side are one'); p = B([{ op: 'add', rect: [40, 10, 45, 20] }]); assert.deepEqual([p.n, count(p, 'L')], [1, 8]);
  p = B([{ op: 'add', circle: [60, 15, 3] }]); assert.equal(p.n, 2); p = B([{ op: 'cut', rect: [-1, -1, 41, 31] }]); assert.deepEqual([p.n, p.top.length], [0, 0]); p = B([], { holes: [{ key: 'x#1', name: 'X', x: 40, y: 10, d: 2, plated: true }] }); assert.deepEqual([count(p, 'A'), p.n], [2, 1], 'half a hole on the edge');
});

test('where a part ends up: a Transform keeps its movement, Junction move part turns with the part, a mated one stays', () => {
  const at = (edits, x) => { const m = buildModel({ ...DATA, parts: [{ ...DATA.parts[0], ...x }] }, edits).parts.get('u1').place; return [m.t[0], m.t[1], Math.atan2(m.R[1][0], m.R[0][0]) * 180 / Math.PI].map((v) => Math.round(v * 1000) / 1000); };
  const T = { op: 'transform', key: 'U1', dx: 2, rotZ: 90, from: [20, 15] }, M = { op: 'movePart', key: 'U1', dx: 2, rot: 90 }; assert.deepEqual(at([T]), [22, 15, 120]); assert.deepEqual(at([M]), [22, 15, 120]); assert.deepEqual(at([T], { x: 21 }), [22, 16, 120], 'the axis stayed where it was'); assert.deepEqual(at([M], { x: 21 }), [23, 15, 120]); assert.deepEqual(at([{ op: 'pin', key: 'U1', x: 5, y: 6, rot: 45 }], { x: 21 }), [5, 6, 45]);
});
