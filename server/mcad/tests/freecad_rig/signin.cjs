// the person's browser: signed in to the test server as the user of <rig>/user.json, on Junction's own sign-in page.
// <rig>/browser.mode: "allow" presses Allow (the default), "cancel" presses Cancel, "ignore" only looks.
const { chromium } = require("playwright"); const crypto = require("crypto"); const fs = require("fs"); const path = require("path");
const [rig, url] = process.argv.slice(2); const u = JSON.parse(fs.readFileSync(path.join(rig, "user.json"), "utf8"));
const mode = fs.existsSync(path.join(rig, "browser.mode")) ? fs.readFileSync(path.join(rig, "browser.mode"), "utf8").trim() : "allow";
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url"); const now = Math.floor(Date.now() / 1000);
const h = b64({ alg: "HS256", typ: "JWT" }), p = b64({ sub: u.id, login: u.login, iat: now, exp: now + 7200 });
const jwt = `${h}.${p}.${crypto.createHmac("sha256", process.env.E2E_JWT_SECRET || "testsecret").update(`${h}.${p}`).digest("base64url")}`;
const shot = (pg, n) => pg.screenshot({ path: path.join(rig, "shots", `browser-${n}.png`) });
(async () => {
  const b = await chromium.launch(); const pg = await b.newPage({ viewport: { width: 1000, height: 700 } });
  await pg.goto(`${new URL(url).origin}/auth/dev?jwt=${jwt}&next=/api/me`);
  await pg.goto(url); await shot(pg, "1-page");
  if (mode === "allow") { await pg.getByRole("button", { name: "Allow" }).click(); await pg.waitForTimeout(800); await shot(pg, "2-after"); }
  if (mode === "cancel") { await pg.getByRole("link", { name: "Cancel" }).click(); await pg.waitForTimeout(800); await shot(pg, "2-after"); }
  fs.writeFileSync(path.join(rig, "browser.txt"), await pg.innerText("body")); await b.close();
})().catch((e) => { fs.writeFileSync(path.join(rig, "browser.txt"), "ERR " + e.stack); process.exit(1); });
