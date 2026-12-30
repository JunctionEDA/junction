// The stand-in for Onshape (server/scripts/fake-onshape.mjs) with the web tests: how strict it is, and that its model of
// the board feature reads the same as the real FeatureScript.  The whole link with it: scripts/onshape-link-e2e.mjs.
// Run: node server/static/tests/onshape-standin.test.js
"use strict";
import("../../scripts/fake-onshape.test.mjs").catch((e) => { console.error(e); process.exit(1); });
