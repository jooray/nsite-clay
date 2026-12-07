// Reads nsite-clay configuration out of the document itself.
// The document is the database, so it is also its own config file: everything
// the runtime needs lives on <html> as nc:* attributes.
import { nip19 } from "nostr-tools";

// relay.nsite.lol last on purpose: a gateway keeps a live subscription to its
// own relay, so a save that skips it is invisible there until the gateway's
// next resync, and readers meanwhile get a stale page.
const DEFAULT_RELAYS = ["wss://nos.lol", "wss://relay.primal.net", "wss://nostr.mom", "wss://relay.nsite.lol"];
const DEFAULT_SERVERS = ["https://nostr.download", "https://blossom.yakihonne.com"];

// Signing in with a phone is NIP-46, and NIP-46 frames are kind 24133, which is
// ephemeral. A relay that gladly stores a manifest may refuse to carry one:
// relay.nsite.lol answers a 24133 with "blocked: only relay lists, blossom
// server lists, and NIP-5A manifests", so a connect URI that advertises it
// sends the signer somewhere its reply cannot go. The handshake therefore gets
// its own relay set, every member checked to round-trip an ephemeral frame,
// rather than borrowing the set the site publishes to.
const DEFAULT_SIGNER_RELAYS = ["wss://nos.lol", "wss://relay.primal.net", "wss://nostr.mom"];

// The key that publishes the canonical runtime -- the project's own nsite. An
// upgrade therefore travels over the same substrate the site does: a signed
// manifest naming content-addressed blobs, with no server to ask and no domain
// to lapse. A fork points nc:runtime-owner at its own key; "off" never looks.
const RUNTIME_OWNER = "npub12edc7326qsryw5rw5yw0yh57fmj9r8jf4c8xazz6333w305qgnms9ypvj2";

function list(value, fallback) {
  if (!value) return fallback.slice();
  return value.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
}

export function toHex(key) {
  if (!key) return null;
  const k = key.trim();
  if (/^[0-9a-f]{64}$/i.test(k)) return k.toLowerCase();
  try {
    const { type, data } = nip19.decode(k);
    if (type === "npub") return data;
    if (type === "nprofile") return data.pubkey;
  } catch { /* fall through */ }
  return null;
}

export function readConfig(doc = document) {
  const html = doc.documentElement;
  const attr = (n) => html.getAttribute(n);

  const owner = toHex(attr("nc:owner"));
  return {
    owner,
    // transport
    relays: list(attr("nc:relays"), DEFAULT_RELAYS),
    servers: list(attr("nc:servers"), DEFAULT_SERVERS),
    // Where the NIP-46 handshake happens, which is not where the site lives.
    signerRelays: list(attr("nc:signer-relays"), DEFAULT_SIGNER_RELAYS),
    // The icon the signer shows next to the app name. Empty means "look at the
    // page's own <link rel=icon>"; "off" sends none. See appIcon().
    appIcon: (attr("nc:app-icon") || "").trim(),
    // nsite addressing: empty name => root site (kind 15128), else named (35128)
    site: (attr("nc:site") || "").trim(),
    path: (attr("nc:path") || "/index.html").trim(),
    // Off unless asked for: every save stores the whole page again and files a
    // version, so a timer turns one paragraph into a dozen published versions.
    autosave: html.hasAttribute("autosave") || html.hasAttribute("nc:autosave"),
    // "hash" keeps the editing controls hidden until the URL ends in #edit.
    editGate: (attr("nc:edit-gate") || "always").toLowerCase() === "hash" ? "hash" : "always",
    // A saved document hardcodes its own asset URLs and has no update channel,
    // so it watches its own manifest instead. Opt out with nc:autoreload="false".
    autoreload: (attr("nc:autoreload") || "").toLowerCase() !== "false",
    // Mark the page unsaved when its DOM changes by any route, not only when
    // somebody types into it. Off by default: a page with a carousel or a clock
    // in it would be permanently unsaved, and with autosave on would republish
    // itself every few seconds.
    watchDom: html.hasAttribute("nc:watch-dom"),
    // Whose runtime this page is willing to be upgraded to. Never acted on by
    // itself: it says where to look, and the owner still has to say yes.
    runtimeOwner: (attr("nc:runtime-owner") || "").trim().toLowerCase() === "off"
      ? null
      : toHex(attr("nc:runtime-owner")) || toHex(RUNTIME_OWNER),
  };
}

export function siteKind(cfg) { return cfg.site ? 35128 : 15128; }

export function siteAddress(cfg) {
  return `${siteKind(cfg)}:${cfg.owner}:${cfg.site}`;
}

// The picture a signer (Amber) shows on its approval screen. The phone downloads
// it itself, so it has to be an absolute http(s) URL anyone can fetch: a data:
// URL cannot be sent usefully and an SVG is not drawn by Android's bitmap
// decoders. nc:app-icon wins; otherwise the page's largest PNG/apple-touch
// icon. Returns "" when there is nothing suitable, and the URI then has no
// image parameter at all.
export function appIcon(doc = document, cfg = {}) {
  const base = doc.location?.href || doc.baseURI;
  const abs = (href) => {
    try {
      const u = new URL(String(href || "").trim(), base);
      return /^https?:$/.test(u.protocol) ? u.href : "";
    } catch { return ""; }
  };
  if (/^off$/i.test(cfg.appIcon || "")) return "";
  if (cfg.appIcon) return abs(cfg.appIcon);
  let best = "", bestScore = -1;
  for (const l of doc.querySelectorAll("link[rel][href]")) {
    const rel = l.getAttribute("rel").toLowerCase().split(/\s+/);
    const touch = rel.includes("apple-touch-icon") || rel.includes("apple-touch-icon-precomposed");
    if (!touch && !rel.includes("icon")) continue;
    const href = l.getAttribute("href");
    const url = abs(href);
    if (!url) continue;
    const type = (l.getAttribute("type") || "").toLowerCase();
    if (type.includes("svg") || /\.svg(\?|#|$)/i.test(new URL(url).pathname + new URL(url).search)) continue;
    const size = Math.max(0, ...String(l.getAttribute("sizes") || "").split(/\s+/).map((x) => parseInt(x, 10) || 0));
    const score = (touch ? 100000 : 0) + size;
    if (score > bestScore) { best = url; bestScore = score; }
  }
  return best;
}
