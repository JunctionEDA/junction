// Junction's features for Onshape (server/onshape/*.fs) with the web tests: the FeatureScript runs in an interpreter
// with Onshape's own standard library on OpenCascade, so no Onshape account is needed.
// Run: node server/static/tests/onshape-features.test.js
"use strict";
import("../../onshape/test/junction.test.mjs").catch((e) => { console.error(e); process.exit(1); });
