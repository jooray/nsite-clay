// Two devices editing one page on a custom domain. The hostname says nothing
// about whose page it is, so the save has to work out from the bytes it was
// opened from, the manifest and the version history whether somebody else has
// saved meanwhile, and must not lock out a page it cannot place.
//
// Real pages in the installed Chrome: one local server as gateway and Blossom,
// and a relay answered inside the browser that keeps what is published to it.
//
// Run: node test/custom-domain-conflict.mjs
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { chromium } from "playwright";
import { finalizeEvent, nip19 } from "nostr-tools";

const NSEC = "nsec1064etpv2gs3ttywm7w5enrqdssdg6dawz9fxz0vs34ac545l6jfqk3987y";
const NPUB = "npub16kwfcualkq4kz6vgs8tze0j4jkpgs53h48ghmpnj80s7cvfjspwsh4uk9u";
const SK = nip19.decode(NSEC).data;
const OWNER = nip19.decode(NPUB).data;
const sha = (b) => createHash("sha256").update(b).digest("hex");

const blobs = new Map();
let events = [], relayMode = "up", serve = (html) => html, cacheHeader = "no-store", port, site = "", extra = "";
const kind = () => (site ? 35128 : 15128);
const current = () => events.filter((e) => e.kind === kind()).sort((a, b) => b.created_at - a.created_at)[0];
const table = () => Object.fromEntries((current()?.tags || []).filter((x) => x[0] === "path").map((x) => [x[1], x[2]]));
const live = () => blobs.get(table()["/index.html"])?.toString() || "";

const server = createServer(async (q, r) => {
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*" };
  const path = new URL(q.url, "http://l").pathname;
  if (q.method === "OPTIONS") { r.writeHead(204, cors); return r.end(); }
  if (q.method === "PUT") {
    const parts = []; for await (const c of q) parts.push(c);
    const b = Buffer.concat(parts); blobs.set(sha(b), b);
    r.writeHead(200, { ...cors, "Content-Type": "application/json" });
    return r.end(JSON.stringify({ sha256: sha(b), size: b.length, url: `http://127.0.0.1:${port}/${sha(b)}`, type: "text/html", uploaded: 1 }));
  }
  if (path === "/nsite-clay.js") { r.writeHead(200, { "Content-Type": "text/javascript" }); return r.end(readFileSync("dist/nsite-clay.js")); }
  if (path === "/") { r.writeHead(200, { "Content-Type": "text/html", "Cache-Control": cacheHeader }); return r.end(serve(live())); }
  const b = blobs.get(path.slice(1));
  r.writeHead(b ? 200 : 404, { ...cors, "Content-Length": b?.length || 0 }); r.end(q.method === "HEAD" ? undefined : b);
}).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
port = server.address().port;

// A fresh site, deployed a minute ago; `history` says whether that deploy filed
// its version, which every deploy and save normally does.
function reset({ history = true } = {}) {
  events = []; blobs.clear(); relayMode = "up"; serve = (html) => html; cacheHeader = "no-store";
  const html = `<!doctype html><html lang="en" nc:owner="${NPUB}" ${site ? `nc:site="${site}" ` : ""}${extra}` +
    `nc:runtime-owner="off" nc:relays="wss://relay.test" nc:servers="http://127.0.0.1:${port}">` +
    `<head><title>Bakery</title></head><body><main><h1 editable="single-line">Open on Saturdays</h1></main>` +
    `<script src="/nsite-clay.js"></script></body></html>`;
  const js = readFileSync("dist/nsite-clay.js");
  blobs.set(sha(html), Buffer.from(html)); blobs.set(sha(js), js);
  const at = Math.floor(Date.now() / 1000) - 60;
  const paths = [["path", "/index.html", sha(html)], ["path", "/nsite-clay.js", sha(js)]];
  events.push(finalizeEvent({ kind: kind(), created_at: at, content: "", tags: [...(site ? [["d", site]] : []), ...paths] }, SK));
  if (history) events.push(finalizeEvent({ kind: 5128, created_at: at, content: "", tags: [["a", `${kind()}:${OWNER}:${site}`], ...paths] }, SK));
}

const out = [];
const t = (name, pass, detail = "") => out.push([name, !!pass, detail]);
const browser = await chromium.launch({ channel: "chrome", args: ["--host-resolver-rules=MAP *.example 127.0.0.1, MAP *.nsite.lol 127.0.0.1"] });

const contexts = [];
// One browser profile, which is what a device is here.
async function device() {
  const c = await browser.newContext(); contexts.push(c);
  await c.routeWebSocket("**", (ws) => {
    ws.onMessage((raw) => {
      const [type, a, ...filters] = JSON.parse(String(raw));
      if (relayMode === "down") return;
      if (type === "EVENT") { events.push(a); ws.send(JSON.stringify(["OK", a.id, true, ""])); }
      if (type === "REQ") {
        for (const f of filters) {
          events.filter((e) => (!f.kinds || f.kinds.includes(e.kind)) && (!f.authors || f.authors.includes(e.pubkey)) &&
            ["d", "a"].every((n) => !f["#" + n] || e.tags.some((x) => x[0] === n && f["#" + n].includes(x[1]))))
            .sort((x, y) => y.created_at - x.created_at).slice(0, f.limit || 500)
            .forEach((e) => ws.send(JSON.stringify(["EVENT", a, e])));
        }
        ws.send(JSON.stringify(["EOSE", a]));
      }
    });
  });
  return c;
}
const HOST = "bakery.example";
async function open(c, host = HOST) {
  const p = await c.newPage();
  p.on("pageerror", (e) => out.push(["pageerror", false, e.message]));
  await p.goto(`http://${host}:${port}/`);
  await settle(p);
  return p;
}
const settle = (p) => p.evaluate(async (k) => {
  await nc.ready;
  for (let i = 0; i < 50 && !nc._bootManifest; i++) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 200));
  nc.signer = new nc.LocalSigner(k);
}, NSEC);
// null when it saved, otherwise what it said.
const save = (p, words) => p.evaluate(async (w) => {
  document.querySelector("h1").textContent = w; nc.dirty = true;
  try { await nc.save(); return null; } catch (e) { return String(e.message || e); }
}, words);
const REFUSED = /newer version of this page/i;

try {
  for (const [name, set] of [["root site", ""], ["named site", "blog"]]) {
    site = set; reset();
    const a = await open(await device()), b = await open(await device());
    t(`${name}: the hostname is not an nsite address`, await a.evaluate(() => nc.onCanonicalHost()) === false);
    const first = await save(a, "Open every day");
    t(`${name}: nothing changed since it was opened, so the save goes through`, first === null && live().includes("Open every day"), first);
    const second = await save(b, "Closed on Mondays");
    t(`${name}: the second device's save is refused`, REFUSED.test(second || ""), second || "saved");
    t(`${name}: and the first device's text is still published`, live().includes("Open every day") && !live().includes("Closed on Mondays"));
    const again = await save(a, "Open every day but Sunday");
    t(`${name}: the device that saved can save again without a reload`, again === null && live().includes("but Sunday"), again);
    await b.reload(); await settle(b);
    const retry = await save(b, "Closed on Mondays");
    t(`${name}: after a reload the second device saves`, retry === null && live().includes("Closed on Mondays"), retry);
  }
  site = "";

  // Two tabs of one browser.
  reset();
  {
    const c = await device(), a = await open(c), b = await open(c);
    const first = await save(a, "Tab one"), second = await save(b, "Tab two");
    t("two tabs: the second tab's save is refused", first === null && REFUSED.test(second || "") && live().includes("Tab one"), `${first} / ${second}`);
  }

  // A cache in front of the domain still serving the version before a save.
  reset();
  {
    const old = live();
    const a = await open(await device());
    await save(a, "Open every day");
    serve = () => old;
    const b = await open(await device());
    t("stale cache: the page opens with the old text", await b.evaluate(() => document.querySelector("h1").textContent) === "Open on Saturdays");
    const r = await save(b, "Written over old text");
    t("stale cache: a save from the old copy is refused, and the message says where to edit",
      REFUSED.test(r || "") && /nsite address/.test(r) && live().includes("Open every day"), r || "saved");
  }

  // Bytes that match no version: a proxy that rewrites the HTML.
  reset();
  {
    serve = (html) => html.replace("</body>", "<!-- added by a proxy --></body>");
    const a = await open(await device()), b = await open(await device());
    const first = await save(a, "Through a proxy");
    t("rewritten HTML: a page that matches no version still saves", first === null && live().includes("Through a proxy"), first);
    const second = await save(b, "Second through a proxy");
    t("rewritten HTML: a second device is refused all the same", REFUSED.test(second || ""), second || "saved");
    await b.reload(); await settle(b);
    const retry = await save(b, "Second through a proxy");
    t("rewritten HTML: and saves after a reload", retry === null, retry);
  }

  // An old site with nothing to go on: no history, and bytes nobody can place.
  reset({ history: false });
  {
    const old = live();
    serve = () => old.replace("</body>", "\n</body>");
    const p = await open(await device());
    const r = await save(p, "Still saves");
    t("a page with no history and no matching bytes keeps saving", r === null && live().includes("Still saves"), r);
  }

  // Relays. The nsite address is run beside the custom domain, because the
  // point is that both do the same.
  for (const [name, host] of [["custom domain", HOST], ["nsite address", `${NPUB}.nsite.lol`]]) {
    reset();
    const p = await open(await device(), host);
    relayMode = "down";
    const before = events.length;
    const r = await save(p, "Relay is away");
    t(`${name}, relay silent: the save fails without blaming a newer version`, r && !REFUSED.test(r) && events.length === before, r || "saved");
    relayMode = "up";
    const r2 = await save(p, "Relay is back");
    t(`${name}, relay back: the same tab saves`, r2 === null && live().includes("Relay is back"), r2);
  }
  // Silent while the page opened, so it has no manifest to start from.
  for (const [name, host] of [["custom domain", HOST], ["nsite address", `${NPUB}.nsite.lol`]]) {
    reset();
    relayMode = "down";
    const p = await open(await device(), host);
    relayMode = "up";
    const other = await open(await device());
    await save(other, "Saved meanwhile");
    const r = await save(p, "Late");
    t(`${name}, relay silent while opening: a newer version is still noticed`, REFUSED.test(r || "") && live().includes("Saved meanwhile"), r || "saved");
  }

  // nc:autoreload="false" turns the check off, as it does at the nsite address.
  extra = 'nc:autoreload="false" '; reset();
  {
    const a = await open(await device()), b = await open(await device());
    await save(a, "One");
    const r = await save(b, "Two");
    t("with autoreload off the later save still wins, as documented", r === null && live().includes("Two"), r);
  }
  extra = "";
} catch (e) {
  t("ran to the end", false, e.stack);
} finally {
  await browser.close();
  server.close();
}

let failed = 0;
for (const [name, pass, detail] of out) {
  if (!pass) failed++;
  console.log(`${pass ? "  ok" : "FAIL"}  ${name}${!pass && detail ? `\n        ${detail}` : ""}`);
}
console.log(`${out.length - failed}/${out.length} passed`);
process.exit(failed ? 1 : 0);
