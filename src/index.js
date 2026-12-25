// nsite-clay runtime.
//
// A single HTML file that edits and republishes itself. The document holds the
// interface, the behaviour, the content and the state; a save serialises the
// whole DOM, pushes those bytes to Blossom as one content-addressed blob, and
// republishes the NIP-5A nsite manifest that points at it.
//
// There is no backend. The relays hold the manifest, the Blossom servers hold
// the bytes, and the browser does everything in between.
import { SimplePool, verifyEvent, nip19 } from "nostr-tools";
import { readConfig, siteAddress, siteKind, toHex, appIcon } from "./config.js";
import { LocalSigner, Nip07Signer, Nip46Signer } from "./signer.js";
import { fetchVerified, has, hashBytes, hashText, signUploads, uploadAll } from "./blossom.js";
import { aggregateHash, buildManifest, buildSnapshot, manifestPaths, manifestServers, pathKnown } from "./manifest.js";
import { RETIRE_AFTER, MAX_RETIRED, etagHash, mergeRetired, planRetired, retiredOf } from "./retire.js";
import { ensureRelayList } from "./relay-list.js";
import { snapshot, captureSnapshot } from "./snapshot.js";
import { Source } from "./source.js";
import { Sealed } from "./sealed.js";
import { keysFrom, parseFragment } from "./seal.js";
import { Vault } from "./vault.js";
import { Ai } from "./ai-ui.js";
import { sanitize, sanitizeAs } from "./sanitize.js";
import { Editable } from "./editable.js";
import { Media, parseVideoUrl } from "./media.js";
import { Feed, readFeedConfig, postUrl, addressOf } from "./feed.js";
import { Compose } from "./compose.js";
import { Settings } from "./settings.js";
import { Dom, State } from "./dom.js";
import { Cms } from "./cms.js";
import { Blocks } from "./blocks.js";
import { Undo } from "./undo.js";
import { Upgrade, stamp, unstamp } from "./upgrade.js";
import { Pages, hrefOf } from "./pages.js";
import { Comments } from "./comments.js";
import { qrSvg, qrElement } from "./qr.js";
import { agentInstructions, siteFacts } from "./agent-brief.js";
import { toast, notice, field, modal, checkbox } from "./ui.js";

// The owner's sign-in, kept per site so the next page of it opens signed in.
// Older engines wrote the bare name, saying who had signed in on any site, and
// never read it back; it is removed wherever a kept sign-in is dropped.
const SESSION = "nsite-clay.session";
// How long a sign-in outlives the last time it was used: opening a page signed
// in, saving, or editing. Sliding rather than fixed, so an owner moving between
// pages stays in for as long as they keep working, and a browser left alone
// for this long asks again.
export const SESSION_TTL = 60 * 60 * 1000;
// How long a page waits for a remembered signer to say who it is before
// carrying on with its Sign in button.
const RESUME_WAIT = 10000;
// "This browser has signed in here as the owner", per site. Read by the edit
// gate, so a page that remembers its editor opens as though the URL ended in
// #edit. The tab-only twin records a "not now" for the rest of this tab.
const EDITOR = "nsite-clay.editor";
const EDITOR_NOT_NOW = "nsite-clay.editor-not-now";

// The two files a page needs in order to still be editable after the save.
const ENGINE = new Set(["/nsite-clay.js", "/nsite-clay-chrome.js"]);

// Stamped in by build.mjs. Reading src/ directly is allowed by the package, and
// an honest "unknown" beats a crash when nobody ran the build.
export const VERSION = typeof __NC_VERSION__ === "string" ? __NC_VERSION__ : "0.0.0-src";

// A publish succeeds the moment one relay accepts it -- waiting for the whole
// set would add every dead relay's full timeout to every save. Only when all of
// them have refused is it an error, and then it names them, because
// Promise.any's AggregateError says nothing useful.
function publishToAny(pool, relays, event) {
  const sent = pool.publish(relays, event);
  if (!sent.length) return Promise.reject(new Error("No relays configured"));
  return new Promise((resolve, reject) => {
    const errors = [];
    let pending = sent.length;
    sent.forEach((p, i) => p.then(
      () => resolve(event),
      (err) => {
        errors.push(`${relays[i]}: ${err?.message || err}`);
        if (--pending === 0) reject(new Error(`No relay accepted kind ${event.kind}: ${errors.join("; ")}`));
      },
    ));
  });
}

class NsiteClay extends EventTarget {
  constructor(doc = document) {
    super();
    this.doc = doc;
    this.cfg = readConfig(doc);
    Nip46Signer.probe(this.cfg.signerRelays).catch(() => {});
    this.pool = new SimplePool();
    // How long a replaced version of a sealed page is kept before a later save
    // may delete it. See retire.js.
    this.retireAfter = RETIRE_AFTER;
    this.signer = null;
    this.editable = new Editable(this);
    this.media = new Media(this);
    this.feed = new Feed(this);
    this.compose = new Compose(this);
    this.settings = new Settings(this);
    this.dom = new Dom(this);
    this.state = new State(this);
    this.cms = new Cms(this);
    this.blocks = new Blocks(this);
    this.undo = new Undo(this);
    this.source = new Source(this);
    this.vault = new Vault(this);
    this.ai = new Ai(this);
    this.upgrade = new Upgrade(this);
    this.pages = new Pages(this);
    this.comments = new Comments(this);
    this.sealed = new Sealed(this);
    this.version = VERSION;
    this.status = "idle";
    this.resuming = Promise.resolve(null);
    this._subs = [];
    this._transforms = [];
  }

  get pubkey() { return this.signer?.pubkey || null; }
  get isOwner() { return !!this.pubkey && this.pubkey === this.cfg.owner; }
  get npub() { return this.pubkey ? nip19.npubEncode(this.pubkey) : null; }

  addDocumentTransform(fn) { this._transforms.push(fn); }

  _emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
    this.doc.documentElement.setAttribute("nc:status", this.status);
  }
  _set(status, detail) { this.status = status; this._emit("nsiteclay:status", { status, ...detail }); }

  // ---- identity -----------------------------------------------------------

  async login(method = "auto", opts = {}) {
    this._loginGen = (this._loginGen || 0) + 1;      // a resume still running gives way
    if (method === "auto") method = Nip07Signer.available() ? "nip07" : "nip46";
    if (method === "nip07") this.signer = new Nip07Signer();
    else if (method === "nsec" || method === "local") {
      this.signer = await LocalSigner.fromInput(opts.key, opts.password);
      // The caller generated this key moments ago and says so; see relay-list.js.
      if (opts.fresh) this.signer.fresh = true;
    }
    else if (method === "bunker") this.signer = await Nip46Signer.fromBunkerUri(opts.uri);
    else if (method === "nip46") return this.connectRemote(opts);
    else throw new Error(`Unknown login method: ${method}`);
    await this.signer.connect();
    this._afterLogin();
    return this.pubkey;
  }

  // Amber and friends: hand back a nostrconnect:// URI to show as a QR or a deep
  // link, and a promise that settles when the signer answers.
  //
  // The handshake goes to cfg.signerRelays, not cfg.relays. The site's own relay
  // set is chosen to carry manifests, and at least one of its members refuses
  // kind 24133 outright, which is a sign-in that hangs with nothing to see.
  //
  // The title goes in as the app name and is cut short, because every character
  // of it is another character of URI and the URI is a QR code somebody has to
  // photograph. A long <title> is not worth an unscannable code.
  connectRemote({ relays } = {}) {
    this._loginGen = (this._loginGen || 0) + 1;
    const { uri, promise, cancel } = Nip46Signer.nostrconnect({
      relays: relays || this.cfg.signerRelays,
      name: (this.doc.title || "nsite-clay").slice(0, 40),
      image: appIcon(this.doc, this.cfg),
    });
    const ready = promise.then((signer) => { this.signer = signer; this._afterLogin(); return this.pubkey; });
    this._emit("nsiteclay:connect-uri", { uri });
    return { uri, ready, cancel };
  }

  _afterLogin({ resumed = false } = {}) {
    const html = this.doc.documentElement;
    html.setAttribute("nc:pubkey", this.pubkey);
    html.setAttribute("nc:owner-here", String(this.isOwner));
    html.setAttribute("nc:editmode", String(this.isOwner));
    // Only the owner is remembered. Somebody else signing in has no controls to
    // come back to, and a reader of their own browser's history learns nothing.
    // They also end whatever sign-in the owner left here.
    if (this.isOwner) { this.rememberEditor(true, { quiet: true }); this._keepSession(); }
    else this._dropSession();
    if (this.isOwner && this.editRequested) this.editable.enable();
    // A member opening a sealed page with their own key rather than a link.
    if (this.sealed.locked) this.sealed.unlockWith(this.signer).catch(() => {});
    this._emit("nsiteclay:login", { pubkey: this.pubkey, isOwner: this.isOwner, resumed });
  }

  async logout() {
    this._loginGen = (this._loginGen || 0) + 1;
    await this.signer?.close?.();
    this.signer = null;
    const html = this.doc.documentElement;
    for (const a of ["nc:pubkey", "nc:owner-here"]) html.removeAttribute(a);
    html.setAttribute("nc:editmode", "false");
    this.editable.disable();
    // Signing out is how a browser stops being the editor's. Without #edit in
    // the URL the controls go with it, as they would for any reader. The kept
    // sign-in goes with the note (rememberEditor drops it).
    this.rememberEditor(false, { quiet: true });
    this._emit("nsiteclay:logout", {});
    this.applyEditGate();
  }

  // ---- the remembered editor ---------------------------------------------
  //
  // Once the owner has signed in on this site in this browser, the browser keeps
  // a note of it, and later visits open the edit gate as #edit would: the
  // toolbar and its Sign in button, nothing more. No key is kept and nothing
  // signs in by itself. A browser that never signed in here reads nothing and
  // sees the page exactly as before.
  //
  // Keyed by owner and site rather than by page, so signing in on the front page
  // also brings the controls to the other pages of the same site.
  _editorKey(base = EDITOR) { return `${base}:${this.cfg.owner || ""}:${this.cfg.site || ""}`; }

  get editorRemembered() {
    if (!this.cfg.owner) return false;
    const key = this._editorKey();
    if (this._editorMemo?.key !== key) {
      let on = false;
      try { on = JSON.parse(localStorage.getItem(key) || "null")?.pubkey === this.cfg.owner; } catch { /* private mode */ }
      this._editorMemo = { key, on };
    }
    return this._editorMemo.on;
  }

  // `quiet` leaves the gate alone, for callers that apply it themselves.
  rememberEditor(on = true, { quiet = false } = {}) {
    if (!this.cfg.owner) return false;
    const key = this._editorKey();
    try {
      if (on) localStorage.setItem(key, JSON.stringify({ pubkey: this.cfg.owner, at: Date.now() }));
      else localStorage.removeItem(key);
    } catch { /* still true for this tab, which is all a full storage can offer */ }
    // Forgetting the editor forgets the sign-in kept for it too.
    if (!on) this._dropSession();
    try { sessionStorage.removeItem(this._editorKey(EDITOR_NOT_NOW)); } catch { /* nothing to clear */ }
    this._editorMemo = { key, on: !!on };
    if (!quiet) this.applyEditGate();
    return !!on;
  }

  // "Not now": close a gate that only the remembered sign-in opened, for the
  // rest of this tab. The chrome calls it when the sign-in dialog is dismissed,
  // so whoever else uses this browser can put the controls away, and the page
  // does not offer them again on every reload. #edit still opens the gate.
  dismissRememberedEditor() {
    if (this.cfg.editGate !== "hash" || this._hashAsksForEdit || !this.editorRemembered || this.pubkey) return false;
    try { sessionStorage.setItem(this._editorKey(EDITOR_NOT_NOW), "1"); } catch { /* closes for now, not for the tab */ }
    this._editorNotNow = this._editorKey(EDITOR_NOT_NOW);
    this.applyEditGate();
    return true;
  }

  get _editorDismissed() {
    const key = this._editorKey(EDITOR_NOT_NOW);
    if (this._editorNotNow === key) return true;
    try { return sessionStorage.getItem(key) === "1"; } catch { return false; }
  }

  get _hashAsksForEdit() { return /^#edit\b/i.test(this.doc.location.hash || ""); }

  // ---- the kept sign-in ----------------------------------------------------
  //
  // The owner signs in once and the other pages of the site open signed in,
  // until SESSION_TTL passes without them being used. What is kept depends on
  // how they signed in:
  //
  //   nip07  who they are, in localStorage. The extension holds the key and is
  //          asked again on the next page.
  //   nip46  the client key the signer paired with, the signer's key and its
  //          relays, in localStorage, so the next page talks to the same signer
  //          without a new approval. That client key can only ask; the signer
  //          still decides, and it never was the owner's key.
  //   local  the key itself, so only in this tab's sessionStorage: it goes when
  //          the tab closes, other tabs never see it, and it is not left on
  //          disk for the next person to use this browser.
  //
  // Keyed by owner and site like the editor note. Only ever the owner's, and a
  // record naming anyone else is thrown away rather than resumed.
  _sessionKey() { return this._editorKey(SESSION); }

  _readSession() {
    if (!this.cfg.owner) return null;
    const key = this._sessionKey();
    for (const name of ["sessionStorage", "localStorage"]) {
      let rec = null;
      try { rec = JSON.parse(globalThis[name].getItem(key) || "null"); } catch { continue; }
      if (!rec || typeof rec !== "object") continue;
      if (rec.pubkey !== this.cfg.owner || !(Number(rec.until) > Date.now())) { this._dropSession(); return null; }
      return { ...rec, store: name };
    }
    return null;
  }

  _keepSession() {
    if (!this.isOwner) return;
    const s = this.signer;
    const rec = { kind: s.kind, pubkey: this.pubkey, until: Date.now() + SESSION_TTL };
    let name = "localStorage";
    if (s.kind === "local") {
      rec.key = s.secretHex?.();
      if (!rec.key) return;
      if (s.fresh) rec.fresh = true;
      name = "sessionStorage";
    } else if (s.kind === "nip46") {
      const p = s.pointer?.();
      if (!p) return;
      Object.assign(rec, p);
    } else if (s.kind !== "nip07") return;      // a signer this runtime does not know how to find again
    this._dropSession();
    try { globalThis[name].setItem(this._sessionKey(), JSON.stringify(rec)); } catch { /* signed in on this page only */ }
    this._sessionTouched = Date.now();
  }

  // Push the expiry on. Only a sign-in still kept is touched: once it was
  // forgotten, working on regardless does not bring it back.
  _touchSession(force = false) {
    if (!this.isOwner) return;
    if (!force && Date.now() - (this._sessionTouched || 0) < 30000) return;
    this._sessionTouched = Date.now();
    const rec = this._readSession();
    if (!rec) return;
    const { store, ...kept } = rec;
    kept.until = Date.now() + SESSION_TTL;
    // A new key stops being new once its relay list is written.
    if (this.signer?.kind === "local" && !this.signer.fresh) delete kept.fresh;
    try { globalThis[store].setItem(this._sessionKey(), JSON.stringify(kept)); } catch { /* leave it to expire */ }
  }

  _dropSession() {
    const key = this._sessionKey();
    for (const name of ["sessionStorage", "localStorage"]) {
      try { globalThis[name].removeItem(key); } catch { /* nothing kept there */ }
    }
    try { localStorage.removeItem(SESSION); } catch { /* the old unscoped note */ }
  }

  // Called once at load. Signs in again only with what _keepSession kept for
  // this page's owner, and only if nobody has signed in or out meanwhile.
  // Resolves to the pubkey, or null with the page left as it was: the Sign in
  // button is still there.
  async resumeSession() {
    const rec = this._readSession();
    if (!rec || this.signer) return null;
    const gen = this._loginGen || 0;
    // A key is only ever kept in the tab. One found anywhere else was not put
    // there by this runtime and is not used.
    if (rec.kind === "local" && rec.store !== "sessionStorage") { this._dropSession(); return null; }
    let signer;
    try {
      if (rec.kind === "local") signer = new LocalSigner(rec.key);
      else if (rec.kind === "nip46") signer = await Nip46Signer.resume(rec, { timeout: RESUME_WAIT });
      else if (rec.kind === "nip07") signer = await Nip07Signer.resume({ timeout: RESUME_WAIT });
      else { this._dropSession(); return null; }
    } catch (e) {
      // A signer that said no has let this connection go. One that did not
      // answer, or an extension that is not there right now, may be back on the
      // next page, and the record expires by itself.
      if (e?.code !== "timeout" && e?.code !== "absent") this._dropSession();
      return null;
    }
    const mine = signer.pubkey === this.cfg.owner && signer.pubkey === rec.pubkey;
    if (!mine || gen !== (this._loginGen || 0) || this.signer) {
      if (!mine) this._dropSession();
      await signer.close?.();
      return null;
    }
    if (rec.kind === "local" && rec.fresh) signer.fresh = true;
    this.signer = signer;
    this._afterLogin({ resumed: true });
    return this.pubkey;
  }

  async _linkSignIn() {
    let signer = this.sealed.signer();
    if (!signer && !this.sealed.active) {
      const { edit } = parseFragment(this.doc.location.hash);
      if (edit) { const k = await keysFrom({ edit }); if (k.pubkey === this.cfg.owner) signer = new LocalSigner(k.sk); }
    }
    if (!signer) return;
    this._loginGen = (this._loginGen || 0) + 1;
    this.signer = signer;
    this._linkEditor = true;
    this._afterLogin();
    this.applyEditGate();
  }

  // ---- saving --------------------------------------------------------------

  // Everything the runtime injected comes off the clone before serialisation,
  // so the bytes on Blossom are the document as authored, not as running.
  _cleanClone(clone) {
    // nc:autosave and nc:edit-gate are settings and stay. The rest is runtime
    // state that means nothing in a file.
    for (const a of ["nc:pubkey", "nc:owner-here", "nc:editmode", "nc:status", "nc:ready",
                     "nc:editable", "nc:outdated", "nc:editing", "nc:reading",
                     "nc:cms-rules", "nc:cms-open"]) clone.removeAttribute(a);
    for (const el of [...clone.querySelectorAll("[nc\\:chrome], [nc\\:shell]")]) el.remove();
    // A feed's items and an opened video frame are fetched at view time. They
    // are not this document's content and must not be frozen into it.
    for (const el of [...clone.querySelectorAll("[nc\\:transient]")]) el.remove();
    for (const el of [...clone.querySelectorAll("[nc\\:feed]")]) el.removeAttribute("nc:feed-count");
    for (const el of [...clone.querySelectorAll("dialog[open]")]) el.removeAttribute("open");
    // `editable` survives as an inert marker; the contenteditable it implies is
    // machinery and never reaches disk.
    for (const el of [...clone.querySelectorAll("[contenteditable]")]) el.removeAttribute("contenteditable");
    for (const el of [...clone.querySelectorAll("[nc\\:keep-editable]")]) el.removeAttribute("nc:keep-editable");
    for (const el of [...clone.querySelectorAll("[nc\\:armed]")]) el.removeAttribute("nc:armed");
    // Same for the spellchecker: the runtime turns it on to edit with, and a
    // published file carrying spellcheck="true" on every heading is machinery
    // that leaked. Only the ones we set are marked, so an authored value stays.
    for (const el of [...clone.querySelectorAll("[nc\\:spellcheck]")]) {
      el.removeAttribute("spellcheck");
      el.removeAttribute("nc:spellcheck");
    }
    // The parts tree marks whichever element the pointer is over. Left behind,
    // it would publish one element wearing an outline nobody asked for.
    for (const el of [...clone.querySelectorAll("[nc\\:highlight]")]) el.removeAttribute("nc:highlight");
    // A link the editor marked as leading nowhere. The mark is for the owner
    // while they edit; a reader of the published page has no use for it.
    for (const el of [...clone.querySelectorAll("[nc\\:dead]")]) el.removeAttribute("nc:dead");
  }

  _capture() {
    return captureSnapshot(this.doc, {
      forSave: true,
      transforms: [...this._transforms, (clone) => this._cleanClone(clone)],
    });
  }

  getHTML() { return this.source.render(this._capture()); }

  // One save = one blob upload, one replaceable manifest, one version snapshot.
  //
  // `report` says whether this save is one the person made about their own
  // writing. A save the runtime does for its own reasons -- taking an upgrade --
  // keeps its dead links to itself: they were dead before it ran, they will be
  // reported the next time the person saves, and a panel about them in answer to
  // a button that said Update is a report about the wrong thing.
  //
  // `expect` names paths whose current hash the caller has based its
  // `extraPaths` on. An upgrade rewrites the site's other pages from what it
  // read of them a moment ago; if one has been saved since, from another tab,
  // publishing the rewrite would throw that save away, so nothing is published.
  async save({ extraPaths = {}, dropPaths = [], expect = {}, snapshotVersion = true, report = true } = {}) {
    if (!this.signer) throw new Error("Not signed in");
    if (!this.isOwner) throw new Error("Only the site owner can save this document");
    this.undo.flush();
    // Started when editing began, so by now it has almost always finished. Waiting
    // here is what makes the difference between a save that keeps the author's
    // formatting and one that reprints the file, and it is bounded by the fetch's
    // own timeout.
    await this.source.ready?.catch(() => {});
    const html = this.getHTML();
    // A caller changing the path table -- swapping the runtime for a newer blob
    // at the same name -- can leave the document byte-identical, and the
    // shortcut below would skip the very publish that carries the change.
    const tableOnly = Object.keys(extraPaths).length > 0 || dropPaths.length > 0;
    // Identical bytes deduplicate to the same Blossom blob anyway; skipping
    // spares the relays a version event that says nothing new.
    const sealed = this.sealed.active;
    if (!tableOnly && (sealed ? html === this.sealed.plain && !this.sealed.shellChanged : hashText(html) === this._ownHash)) { this._set("saved", { skipped: true }); return { skipped: true, hash: this._ownHash }; }
    this._set("saving");
    try {
      const live = await this._currentPaths();
      // A copy the browser kept from before this page was last saved can still
      // be edited, and saving it would publish the old text over the new. The
      // table says what this path is now; the bytes this tab was served say what
      // it started from. Neither, and somebody else's save would be lost.
      const now = live[this.cfg.path];
      if (await this._supersededBy(now)) {
        throw new Error(
          "A newer version of this page was published after this copy was opened, so nothing " +
          "was published. Reload the page to get it, then make the change again." +
          (this.onCanonicalHost() ? "" : " If the old text comes back after a reload, this " +
            "address is still serving an old copy: edit the page at its nsite address."));
      }
      const changed = Object.keys(expect).filter((p) => live[p] !== expect[p]);
      if (changed.length) {
        throw new Error(
          `${changed.join(", ")} changed while this was running, so nothing was published. ` +
          `Try again: it will start from what is there now.`);
      }
      const paths = { ...live, ...extraPaths };
      // Paths the caller is retiring. An upgraded runtime would otherwise leave
      // its predecessor named in the table for the life of the site. Nothing is
      // destroyed by this: every kind-5128 snapshot still names the old hash and
      // the blob is still on Blossom, so an old version still restores. The
      // check below is what keeps it safe -- drop the engine out from under a
      // document that still loads it and the save refuses -- and the document's
      // own path can never be dropped at all.
      for (const p of dropPaths) if (p !== this.cfg.path) delete paths[p];

      // Checked before the upload, so a save that cannot go through does not
      // spend somebody's Blossom quota first.
      const missing = this._missingRefs(html, paths);
      if (missing.engine.length) {
        throw new Error(
          `This page loads ${missing.engine.join(", ")}, which the manifest does not list. ` +
          `Publishing it would leave a page that can no longer edit itself, and nothing in a ` +
          `browser could put that back. Deploy the whole directory with the CLI to rebuild the ` +
          `path table.`);
      }

      // A page that arrived sealed leaves sealed. There is no other branch.
      const bytes = new TextEncoder().encode(sealed ? await this.sealed.seal(html) : html);
      const { hash } = await uploadAll(this.cfg.servers, bytes, { signer: this.signer, type: "text/html" });
      paths[this.cfg.path] = hash;

      // A sealed page keeps no history, but the version this save replaces is
      // only retired here, named in the manifest, and deleted on a later save
      // once nothing can still be serving it. See retire.js.
      const retire = sealed ? await this._planRetired(live, paths) : null;
      // A replaceable event is replaced only by a newer one, and on a tie the
      // relay keeps whichever id sorts lower. Two saves in the same second, which
      // a new page published right after a save is, would otherwise have the
      // relay accept the second and go on serving the first.
      // A page that shares its site with others (a workspace) never puts its
      // own expiry on the manifest: relays would drop every page with it.
      const shared = this.cfg.path !== "/index.html" || !!this.sealed.state?.keys.split;
      const draft = buildManifest(this.cfg, paths, sealed
        ? { sealed: true, expires: shared ? null : this.sealed.expires, retired: retire.keep }
        : { title: this.doc.title });
      if (this._manifest && draft.created_at <= this._manifest.created_at) draft.created_at = this._manifest.created_at + 1;
      const manifest = await this.signer.sign(draft);
      await publishToAny(this.pool, this.cfg.relays, manifest);

      let version = null;
      // A sealed page keeps no history. Its versions are ciphertext nobody
      // browses, each one a whole copy of the page, and an artifact that saves
      // on every tick would otherwise leave hundreds behind on somebody else's
      // free server. So no snapshot names the old ones, and the ones retired
      // long enough ago, on a page every relay and the gateway now agree on, go.
      if (sealed) {
        for (const r of retire.purge) this.sealed.retire(r.hash, this.cfg.servers, this.signer);
      } else if (snapshotVersion) {
        version = await this.signer.sign(buildSnapshot(this.cfg, manifest));
        this.pool.publish(this.cfg.relays, version).forEach((p) => p.catch(() => {}));
      }
      this._ownHash = hash;
      this.sealed.adopt(html);
      this.source.adopt(html);
      this._manifest = manifest;
      this._refreshCached(Object.fromEntries(Object.entries(paths).filter(([p, h]) => live[p] !== h)));
      this._touchSession(true);
      this._set("saved", { hash, manifest, version, missing: report ? missing : null });
      return { hash, bytes: bytes.length, manifest, version, aggregate: aggregateHash(paths), missing };
    } catch (err) {
      this._set("error", { error: String(err) });
      throw err;
    }
  }

  // Whether `now`, the hash the manifest gives for this path, is somebody
  // else's work that this tab has not seen.
  //
  // At the canonical address the gateway serves the published bytes as they
  // are, so bytes that differ from the manifest are an old copy. Anywhere else
  // that is not certain: a proxy in front of a custom domain may rewrite the
  // HTML, and a local copy may never have been published at all. Refusing on
  // the difference alone would lock those out for good, so there it takes
  // evidence: the manifest has moved since this page opened, or the bytes it
  // was opened from are an earlier version of it, which is what a cache in
  // front of the domain hands back.
  async _supersededBy(now) {
    const served = this._servedHash;
    if (!now || !served || now === served || now === this._ownHash) return false;
    if (this.onCanonicalHost()) return true;
    const opened = this._bootManifest && manifestPaths(this._bootManifest)[this.cfg.path];
    if (opened && opened !== now) return true;
    return this._wasPublished(served);
  }

  // Whether `hash` was ever this path's published version. A sealed page has
  // no history; its manifest names the versions it replaced instead.
  async _wasPublished(hash) {
    const { path } = this.cfg;
    const named = [this._bootManifest, this._manifest].filter(Boolean);
    if (named.some((m) => manifestPaths(m)[path] === hash || retiredOf(m).some((r) => r.hash === hash))) return true;
    const history = await this.versions(500).catch(() => []);
    return history.some((v) => manifestPaths(v)[path] === hash);
  }

  // Which retired versions this save names, and which it deletes. The version
  // the save replaces is named and never deleted here: it is what a gateway is
  // serving right now. Older ones go once they are old enough and the manifest
  // being replaced is the one every relay returns and the gateway serves, which
  // means nothing still points at them.
  async _planRetired(live, paths) {
    const now = Math.floor(Date.now() / 1000);
    const before = live[this.cfg.path];
    const inUse = Object.values(paths);
    const named = mergeRetired([retiredOf(this._bootManifest), retiredOf(this._manifest)], inUse);
    // A page of a site with many (a workspace) names the path it retired from,
    // and plans only its own: another page's old version may still be what a
    // gateway serves for that page.
    const path = this.cfg.path;
    const tagged = path !== "/index.html";
    const fresh = before && !inUse.includes(before) ? [{ hash: before, at: now, ...(tagged ? { path } : {}) }] : [];
    const older = named.filter((r) => r.hash !== before && (r.path ? r.path === path : !tagged));
    const others = named.filter((r) => r.hash !== before && !older.includes(r));
    const worth = older.some((r) => now - r.at >= this.retireAfter) || older.length > MAX_RETIRED;
    const settled = worth ? await this._settled(this._manifest).catch(() => false) : false;
    const plan = planRetired(older, { now, after: this.retireAfter, settled });
    return { purge: plan.purge, keep: mergeRetired([others, plan.keep, fresh], inUse) };
  }

  // True when every relay returns `manifest` as this page's newest and the
  // gateway this tab was served from serves that manifest's bytes for this
  // path. Only answerable on the page's canonical host; anywhere else, no.
  async _settled(manifest) {
    if (!manifest || !this.onCanonicalHost() || !this.cfg.relays.length) return false;
    const want = manifestPaths(manifest)[this.cfg.path];
    if (!want) return false;
    const f = this.cfg.site
      ? { kinds: [manifest.kind], authors: [this.cfg.owner], "#d": [this.cfg.site] }
      : { kinds: [manifest.kind], authors: [this.cfg.owner] };
    const answers = await Promise.all(this.cfg.relays.map((r) =>
      this.pool.querySync([r], f, { maxWait: 4000 }).catch(() => [])));
    const agree = answers.every((evs) => {
      const top = evs.filter(verifyEvent).sort((a, b) => b.created_at - a.created_at)[0];
      return top && top.id === manifest.id;
    });
    if (!agree) return false;
    const url = new URL(this.cfg.path === "/index.html" ? "/" : this.cfg.path, this.doc.location.origin);
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) return false;
    const got = etagHash(res.headers.get("etag")) || hashBytes(new Uint8Array(await res.arrayBuffer()));
    return got === want;
  }

  // A manifest is the whole path table, so a save that cannot read the current
  // one would silently unpublish every other file in the site.
  //
  // Reading it is not enough on its own. Relays disagree, and the one that
  // answers may hand back an older manifest than the page was served under.
  // Publishing that table with a new /index.html merged in produces a manifest
  // whose document references an asset the table no longer lists, which is a
  // broken site. So take the union of every table we have seen, newest value
  // winning per path, and never drop a path.
  async _currentPaths() {
    const seen = [this._bootManifest, this._manifest, await this.currentManifest()].filter(Boolean);
    if (!seen.length) return {};
    const newest = seen.reduce((a, b) => (a.created_at >= b.created_at ? a : b));
    this._manifest = newest;
    const merged = {};
    for (const ev of seen.sort((a, b) => a.created_at - b.created_at)) {
      Object.assign(merged, manifestPaths(ev));
    }
    return merged;
  }

  // Every same-origin thing the document points at.
  _referencedPaths(html) {
    const { loads, links } = this._referenceMap(html);
    return [...new Set([...loads, ...links])];
  }

  // The same references, split by what a missing one costs.
  //
  // A file the page *loads* is a hole in the page: a script that 404s takes the
  // page's behaviour with it. A file the page *links to* is a dead link, and on
  // a site being written one page at a time that is the ordinary state of an
  // afternoon. The two are not the same problem and must not have the same
  // answer.
  _referenceMap(html) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const loads = new Set(), links = new Set();
    const add = (set, value) => {
      if (!value) return;
      // One srcset holds several URLs, each followed by its descriptor.
      for (const candidate of String(value).split(",")) {
        const url = candidate.trim().split(/\s+/)[0];
        if (!url || !url.startsWith("/") || url.startsWith("//")) continue;
        set.add(url.split(/[?#]/)[0]);
      }
    };
    const LOADING_REL = /\b(stylesheet|icon|manifest|preload|prefetch|modulepreload)\b/i;
    for (const el of doc.querySelectorAll("[src], [srcset], [href], form[action], object[data], video[poster]")) {
      const tag = el.tagName.toLowerCase();
      // A <link> is either, and only its rel says which: a stylesheet is
      // fetched to draw the page, rel="alternate" is a page to go to.
      const navigates = tag === "a" || tag === "area" || tag === "form" || tag === "base"
        || (tag === "link" && !LOADING_REL.test(el.getAttribute("rel") || ""));
      const set = navigates ? links : loads;
      add(set, el.getAttribute("src"));
      add(set, el.getAttribute("srcset"));
      add(set, el.getAttribute("href"));
      if (tag === "form") add(set, el.getAttribute("action"));
      if (tag === "object") add(set, el.getAttribute("data"));
      if (tag === "video") add(set, el.getAttribute("poster"));
    }
    return { loads, links };
  }

  // What the manifest does not name. Three lists, because there are three
  // different things to do about it: fix the engine before publishing, redeploy
  // a missing asset, or write the page that a link is waiting for.
  _missingRefs(html, paths) {
    const have = new Set(Object.keys(paths));
    have.add(this.cfg.path);
    // A gateway resolves a directory the way any web server does, so a link to
    // /blog/ is answered by /blog/index.html in the table. Without this every
    // correctly deployed multi-page site would report itself broken. A link
    // without the slash is not, because not every gateway resolves it; see
    // pathKnown in manifest.js, which the editor's live marks use as well.
    const known = (p) => pathKnown(have, p);
    const { loads, links } = this._referenceMap(html);
    const assets = [...loads].filter((p) => !known(p));
    // The one that cannot be undone from a browser: the page that would fix it
    // is the page that no longer loads. The stylesheet is not in this list
    // because a page without it is ugly, not lost.
    return {
      engine: assets.filter((p) => ENGINE.has(unstamp(p))),
      assets: assets.filter((p) => !ENGINE.has(unstamp(p))),
      links: [...links].filter((p) => !known(p)),
    };
  }

  async currentManifest() {
    const f = this.cfg.site
      ? { kinds: [35128], authors: [this.cfg.owner], "#d": [this.cfg.site], limit: 1 }
      : { kinds: [15128], authors: [this.cfg.owner], limit: 1 };
    return this.pool.get(this.cfg.relays, f);
  }

  // ---- publishing a whole site from the browser ----------------------------

  // What the CLI's `deploy` does, without the CLI: upload every file to Blossom,
  // then publish one NIP-5A manifest naming the lot. `files` is a list of
  // { path, bytes, type } and the signed-in key becomes the owner, which is the
  // difference from save(): this page publishes on behalf of whoever is holding
  // the keyboard, not on behalf of the key that owns this page.
  //
  // The table is merged with what that key has already published, because a
  // manifest is the whole path table and one that forgets a path unpublishes it.
  // Someone adding a page at /notes/ must not lose the page at /.
  async publishFiles(files, { site = "", title = "", servers, relays, merge = true, relayList = true, onProgress } = {}) {
    if (!this.signer) throw new Error("Sign in first");
    const pubkey = this.signer.pubkey;
    const to = servers?.length ? servers : this.cfg.servers;
    const on = relays?.length ? relays : this.cfg.relays;
    const step = onProgress || (() => {});
    const cfg = { owner: pubkey, site, servers: to, relays: on };

    const existing = merge ? await this.manifestOf(pubkey, site).catch(() => null) : null;
    const paths = existing ? manifestPaths(existing) : {};

    // Ask, then sign, then upload. Blobs are content addressed, so most of a
    // publish is usually already on the servers from whoever published before;
    // signing first would have a phone signer approve uploads that never happen,
    // and a second publish of an unchanged site would ask for approvals it has
    // no use for at all. Asking first means the signatures are exactly the ones
    // needed, and they are all taken in one burst rather than one appearing
    // between each upload.
    //
    // `server` progress is reported from here rather than from uploadAll,
    // because the asking and the uploading are now two separate passes.
    const onServer = (path) => (server, state, detail) =>
      step({ stage: "server", path, server, state, detail });

    const plan = [];
    for (const f of files) {
      const hash = hashBytes(f.bytes);
      const say = onServer(f.path);
      step({ stage: "checking", path: f.path, done: plan.length, total: files.length });
      const present = await Promise.all(to.map(async (s) => {
        say(s, "checking");
        const held = await has(s, hash, f.bytes.length);
        say(s, held ? "present" : "absent");
        return held;
      }));
      plan.push({ f, hash, present });
      paths[f.path] = hash;
    }

    const needed = plan.filter((p) => p.present.some((x) => !x)).map((p) => p.hash);
    const signed = needed.length
      ? await signUploads(this.signer, needed, {
          onSign: (n, total) => step({ stage: "signing", done: n, total }),
        })
      : new Map();

    let done = 0, sent = 0, reused = 0;
    for (const { f, hash, present } of plan) {
      step({ stage: "upload", path: f.path, done, total: files.length });
      const r = await uploadAll(to, f.bytes, {
        signer: this.signer, type: f.type, known: present, signed: signed.get(hash),
        onServer: onServer(f.path),
      });
      r.uploaded ? sent++ : reused++;
      done++;
    }

    step({ stage: "manifest", done, total: files.length, uploaded: sent, reused });
    const manifest = await this.signer.sign(buildManifest(cfg, paths, { title }));
    // Every relay at once, resolving on the first acceptance: a dead relay in the
    // list costs nothing, and only a set where all of them refused is an error.
    await publishToAny(this.pool, on, manifest);

    // The version snapshot is filed after the manifest and never awaited: the
    // site is live either way, and a slow relay should not hold up the news.
    const version = await this.signer.sign(buildSnapshot(cfg, manifest));
    this.pool.publish(on, version).forEach((p) => p.catch(() => {}));

    // A fresh key has no relay list, and most gateways find a site through one.
    // Written only when it provably has none; see relay-list.js.
    let relayListState = "skipped";
    if (relayList) {
      step({ stage: "relaylist", done, total: files.length });
      relayListState = await ensureRelayList(this.pool, this.signer, pubkey, on, { fresh: !!this.signer.fresh });
      // Once it has published a list it is no longer a key without one.
      if (relayListState === "written") this.signer.fresh = false;
      step({ stage: "relaylist", state: relayListState, done, total: files.length });
    }

    step({ stage: "done", done, total: files.length, uploaded: sent, reused });
    return { pubkey, manifest, version, paths, uploaded: sent, reused, relayList: relayListState, aggregate: aggregateHash(paths) };
  }

  // Anyone's current manifest, not just this page's owner. The wizard needs it
  // to answer "is there already a site here" before it overwrites one.
  async manifestOf(pubkey, site = "") {
    const f = site
      ? { kinds: [35128], authors: [pubkey], "#d": [site], limit: 1 }
      : { kinds: [15128], authors: [pubkey], limit: 1 };
    const ev = await this.pool.get(this.cfg.relays, f);
    return ev && verifyEvent(ev) ? ev : null;
  }

  // ---- version history -----------------------------------------------------

  // Blobs are immutable and deduplicate by hash, so a version is just an event
  // naming a set of them. Nothing is ever overwritten.
  async versions(limit = 50) {
    const evs = await this.pool.querySync(this.cfg.relays, {
      kinds: [5128], authors: [this.cfg.owner], "#a": [siteAddress(this.cfg)], limit,
    });
    return evs.filter(verifyEvent).sort((a, b) => b.created_at - a.created_at);
  }

  // Read a past version straight from Blossom, refusing bytes that do not hash
  // to what the snapshot claims. No gateway is trusted for this.
  async readVersion(snapshotEvent, path = this.cfg.path) {
    const paths = manifestPaths(snapshotEvent);
    const servers = [...new Set([...manifestServers(snapshotEvent), ...this.cfg.servers])];
    if (!paths[path]) throw new Error(`Version has no ${path}`);
    return fetchVerified(servers, paths[path]);
  }

  // Publish an old version's path table as the current manifest. Nothing is
  // destroyed: the restore is itself a new version.
  async restore(snapshotEvent) {
    if (!this.isOwner) throw new Error("Only the site owner can restore");
    const paths = manifestPaths(snapshotEvent);
    const before = this._manifest ? manifestPaths(this._manifest) : {};
    const manifest = await this.signer.sign(buildManifest(this.cfg, paths, { title: this.doc.title }));
    await publishToAny(this.pool, this.cfg.relays, manifest);
    const version = await this.signer.sign(buildSnapshot(this.cfg, manifest));
    this.pool.publish(this.cfg.relays, version).forEach((p) => p.catch(() => {}));
    this._manifest = manifest;
    this._refreshCached(Object.fromEntries(Object.entries(paths).filter(([p, h]) => before[p] !== h)));
    return { manifest, version };
  }

  // ---- staying current -----------------------------------------------------

  // A published document hardcodes its own asset URLs and is served with a cache
  // lifetime, so a reader who loaded it an hour ago keeps running the old bytes
  // with no way to know. The manifest is a replaceable event, so the document
  // watches its own: the moment the hash for its path stops matching the bytes
  // this tab was served, a newer version exists. Push, not polling.
  onCanonicalHost() {
    const host = this.doc.location.hostname || "";
    const label = host.split(".")[0].toLowerCase();
    if (!label || !this.cfg.owner) return false;
    const b36 = BigInt("0x" + this.cfg.owner).toString(36).padStart(50, "0");
    return this.cfg.site
      ? label === b36 + this.cfg.site
      : label === nip19.npubEncode(this.cfg.owner).toLowerCase() || label === b36;
  }

  async _watchVersion() {
    if (!this.cfg.owner || !this.cfg.autoreload) return;
    // Only the published document at its canonical address has an update
    // channel. A local copy, a fork on another host, or a file opened from disk
    // is a different artifact, not an outdated version of this one. A custom
    // domain looks the same from here, so it gets no notice and no reload, but
    // what it was served is still noted: a save compares it, see _supersededBy.
    const canonical = this.onCanonicalHost();
    this._watchedAt = Date.now();
    // Back and Forward can hand back the page from memory, as it was, and
    // nothing above runs again for it. Ask the relays what is current instead.
    if (canonical) this.doc.defaultView?.addEventListener("pageshow", (e) => {
      if (!e.persisted) return;
      this._watchedAt = Date.now();
      this.currentManifest().then((ev) => { if (ev) this._onManifest(ev); }).catch(() => {});
    });
    // The bytes on screen, which are what the browser keeps under this address,
    // not what the gateway would serve now. Asking the network here made a copy
    // kept from before a save look current, which is the copy this is for.
    // A sealed page opened from Blossom, past a gateway still serving the old
    // shell (see showLatest), is the one exception: what this address holds is
    // not what is on screen, and the handover says what is.
    if (this.sealed.served) this._servedHash = this.sealed.served;
    else {
      try {
        const res = await fetch(this.doc.location.href, { cache: "force-cache" });
        this._servedHash = hashText(await res.text());
      } catch { return; }
    }
    if (!canonical) return;
    const f = this.cfg.site
      ? { kinds: [35128], authors: [this.cfg.owner], "#d": [this.cfg.site] }
      : { kinds: [15128], authors: [this.cfg.owner] };
    this._subs.push(this.pool.subscribe(this.cfg.relays, f, {
      onevent: (ev) => { if (verifyEvent(ev)) this._onManifest(ev); },
    }));
  }

  _onManifest(ev) {
    if (ev.pubkey !== this.cfg.owner) return;
    if (this._manifest && this._manifest.created_at > ev.created_at) return;
    this._manifest = ev;
    const latest = manifestPaths(ev)[this.cfg.path];
    if (!latest || !this._servedHash) return;
    const tried = `nsite-clay.stale:${this.cfg.path}:${latest}`;
    if (latest === this._servedHash || latest === this._ownHash) {
      // We are the current version, or this tab saved it and is ahead. Any
      // notice about an older one is out of date itself.
      if (latest === this._servedHash) try { this.doc.defaultView.sessionStorage.removeItem(tried); } catch {}
      this._clearOutdated();
      return;
    }
    this.doc.documentElement.setAttribute("nc:outdated", "true");
    this._emit("nsiteclay:outdated", { served: this._servedHash, latest });
    // Found as the page opened, this is an old copy the browser kept rather
    // than news arriving while somebody reads, so there is nothing to finish
    // reading first: fetch the new one and show it. Once per version per tab,
    // so a cache that keeps answering with the old bytes ends in the banner and
    // not in a loop.
    if (!this.dirty && Date.now() - this._watchedAt < 15000) {
      let again = true;
      try {
        const store = this.doc.defaultView.sessionStorage;
        again = !!store.getItem(tried); store.setItem(tried, "1");
      } catch {}
      if (!again && !this._reloadOffered) {
        this._reloadOffered = true;
        // A sealed page can be opened from Blossom when the gateway is behind,
        // so it does not wait for the gateway at all; see showLatest.
        const done = this.sealed.state
          ? this.showLatest(latest, { waitMs: 0 }).then((r) => r !== false)
          : this._refreshOne(this.doc.location.href, latest, 20000).then((ok) => {
            if (ok && !this.dirty) { this.doc.location.reload(); return true; }
            return false;
          });
        done.catch(() => false).then((ok) => {
          if (ok) return;
          this._reloadOffered = false;
          this._offerReload(latest);
        });
        return;
      }
    }
    this._offerReload(latest);
  }

  // The banner and the attribute go once the page on screen is the latest.
  _clearOutdated() {
    this.doc.documentElement.removeAttribute("nc:outdated");
    this._reloadBanner?.remove();
    this._reloadBanner = null;
    clearInterval(this._reloadTick);
    this._reloadOffered = false;
  }

  // A save changes what each of its pages' addresses should serve, while the
  // browser that made it keeps the old bytes under those addresses for as long
  // as the gateway's cache lifetime says, an hour on nsite.lol. Going back to
  // the page, or to its plain address, would then show it as it was before the
  // save. A fetch with cache: "reload" stores what it gets, so asking each
  // address until the gateway serves the new bytes leaves the cache holding
  // them. Background work: the save is already done whatever this finds.
  _refreshCached(paths) {
    if (!this.onCanonicalHost()) return;
    const { origin, pathname, href } = this.doc.location;
    for (const [path, hash] of Object.entries(paths)) {
      if (!hash || !/\.html?$/i.test(path)) continue;
      const urls = new Set([path, hrefOf(path)]);
      if (path === this.cfg.path) urls.add(pathname).add(href);
      for (const u of urls) this._refreshOne(new URL(u, origin).toString(), hash);
    }
  }

  // Ask `url` for `hash`, with a widening gap, until the gateway serves it.
  // True once the browser's cache holds those bytes under that address. A later
  // call for the same address takes over, so two saves do not race.
  async _refreshOne(url, hash, waitMs = 180000) {
    const pending = this._refreshing ||= new Map();
    pending.set(url, hash);
    const until = Date.now() + waitMs;
    let ok = false;
    for (let attempt = 0; Date.now() < until && pending.get(url) === hash; attempt++) {
      try {
        const res = await fetch(url, { cache: "reload", credentials: "same-origin" });
        if (res.status === 404) break;
        if (res.ok && hashText(await res.text()) === hash) { ok = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, Math.min(1000 * Math.pow(1.5, attempt), 15000)));
    }
    if (pending.get(url) === hash) pending.delete(url);
    return ok;
  }

  /**
   * Wait until this page's own address serves `hash`, then reload into it.
   *
   * A save puts new bytes on Blossom and a new manifest on the relays, and the
   * gateway in front of them catches up when it catches up. Reloading before it
   * does hands back the bytes we are trying to replace, which is why taking an
   * upgrade used to end in a button somebody had to press, then press again.
   *
   * So ask, with a widening gap, until the answer is the document we saved.
   * `onStatus` is told each time so the wait can be visible rather than silent.
   * Returns true when it reloaded, false when it gave up; either way nothing is
   * lost, because the bytes are published whatever this page does next.
   */
  async reloadWhenServed(hash, { onStatus = () => {}, signal, waitMs = 180000 } = {}) {
    if (!hash) return false;
    const until = Date.now() + waitMs;
    for (let attempt = 0; Date.now() < until; attempt++) {
      if (signal?.aborted) return false;
      // Growing, because a gateway that is not ready at two seconds is not
      // usually ready at four, and forty requests help nobody.
      const gap = Math.min(2000 * Math.pow(1.4, attempt), 15000);
      await new Promise((r) => setTimeout(r, gap));
      if (signal?.aborted) return false;
      onStatus({ attempt, waited: Math.round((waitMs - (until - Date.now())) / 1000) });
      const at = await this._serves(hash);
      if (at) { this._goServed(hash, at); return true; }
    }
    return false;
  }

  // The address reloadToLatest(hash) goes to.
  _latestUrl(hash) {
    const url = new URL(this.doc.location.href);
    url.searchParams.set("v", String(hash || Date.now()).slice(0, 12));
    return url.toString();
  }

  // Whether the gateway serves `hash` now, asked at an address nothing can have
  // cached. When it does, the address reloadToLatest(hash) opens is asked too,
  // with cache: "reload", because that is the entry the navigation will be
  // answered from: an earlier reload there, while the gateway was behind, left
  // the old bytes under it for the hour nsite.lol's cache header allows. Should
  // that address still answer with them, the fresh one is opened instead.
  async _serves(hash) {
    const same = (res) => res.ok ? res.text().then((t) => hashText(t) === hash) : false;
    const fresh = new URL(this.doc.location.href);
    fresh.searchParams.set("v", String(Date.now()));
    try {
      if (!await same(await fetch(fresh.toString(), { cache: "reload", credentials: "same-origin" }))) return false;
    } catch { return false; }
    try {
      if (await same(await fetch(this._latestUrl(hash), { cache: "reload", credentials: "same-origin" }))) return true;
    } catch {}
    return fresh.toString();
  }

  // Open what _serves found.
  _goServed(hash, at) {
    if (typeof at === "string") this.doc.location.replace(at);
    else this.reloadToLatest(hash);
  }

  /**
   * Show the version of this page the relays name, `hash`, and say how it went.
   *
   * What the banner's Reload does. A reload alone is not enough: the gateway
   * can go on serving the manifest it read hours ago, so the address of this
   * page answers with the bytes being replaced, and a reload opens the old
   * page again under a banner saying there is a newer one.
   *
   * 1. When the gateway already serves `hash`, reload into it.
   * 2. A sealed page is fetched from the Blossom servers the owner's manifest
   *    names, checked against `hash`, and handed to the next boot of this tab,
   *    which opens it with the key it holds instead of the shell the gateway
   *    sends (Sealed.reopen). Only the runtime comes from the gateway.
   * 3. Otherwise ask the gateway again, with a widening gap, for `waitMs`.
   *
   * Resolves "reloading" (the tab is on its way to the newer version), or
   * false when the newer version could not be had in time; then nothing has
   * changed and it is safe to offer the button again. `onStatus` is told
   * "checking", "fetching", "waiting" (with `waited` in seconds) and "failed".
   */
  async showLatest(hash, { onStatus = () => {}, waitMs = 60000, signal } = {}) {
    if (!hash) { this.reloadToLatest(); return "reloading"; }
    onStatus({ step: "checking" });
    let at = await this._serves(hash);
    if (at) { this._goServed(hash, at); return "reloading"; }
    if (this.sealed.state) {
      onStatus({ step: "fetching" });
      const m = this._manifest && manifestPaths(this._manifest)[this.cfg.path] === hash ? this._manifest : null;
      const shellServers = (this.sealed.state.shell.attrs["nc:servers"] || "").split(/[,\s]+/).filter(Boolean);
      const servers = [...new Set([...(m ? manifestServers(m) : []), ...this.cfg.servers, ...shellServers])];
      try {
        const text = await fetchVerified(servers, hash);
        if (signal?.aborted) return false;
        if (await this.sealed.reopen(text, hash, this._latestUrl(hash))) return "reloading";
      } catch { /* no server had it; the gateway may still catch up */ }
    }
    const until = Date.now() + waitMs;
    for (let attempt = 0; Date.now() < until; attempt++) {
      if (signal?.aborted) return false;
      await new Promise((r) => setTimeout(r, Math.min(2000 * Math.pow(1.4, attempt), 15000)));
      if (signal?.aborted) return false;
      onStatus({ step: "waiting", waited: Math.round((waitMs - (until - Date.now())) / 1000) });
      at = await this._serves(hash);
      if (at) { this._goServed(hash, at); return "reloading"; }
    }
    onStatus({ step: "failed" });
    return false;
  }

  // Reload through a fresh URL rather than location.reload(): the document and
  // its assets are served with a cache lifetime, and a plain reload is entitled
  // to hand back the very bytes we are trying to replace. It does not check
  // what that address serves; showLatest does.
  reloadToLatest(hash) {
    this.doc.location.replace(this._latestUrl(hash));
  }

  // Editing controls appear when the gate is open. With nc:edit-gate="hash"
  // that means the URL ends in #edit, so a reader gets the page and nothing to
  // click, and the owner gets the controls by asking for them. A browser the
  // owner has signed in on asks for them by itself (see rememberEditor), unless
  // this tab said "not now".
  get editRequested() {
    if (this.cfg.editGate !== "hash") return true;
    if (this._linkEditor) return true;
    if (this._hashAsksForEdit) return true;
    return this.editorRemembered && !this._editorDismissed;
  }

  applyEditGate() {
    const on = this.editRequested;
    this.root.setAttribute("nc:editing", String(on));
    this.root.setAttribute("nc:edit-gate", this.cfg.editGate);
    if (!on) this.editable.disable();
    else if (this.isOwner) this.editable.enable();
    this._emit("nsiteclay:edit-gate", { open: on });
  }

  get root() { return this.doc.documentElement; }

  // Leaving with unsaved work should cost a keystroke, not a page of writing.
  _guardUnload() {
    this.doc.defaultView.addEventListener("beforeunload", (e) => {
      if (!this.dirty) return;
      e.preventDefault();
      e.returnValue = "";        // the wording is the browser's, not ours
      return "";
    });
  }

  // `autosave` on <html>: save once edits settle, never more often than the
  // throttle, and always on ⌘S / Ctrl+S whether or not autosave is on.
  _armSaving() {
    this.doc.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (this.isOwner) this.save().catch(() => {});
      }
    });
    const DEBOUNCE = 2500, THROTTLE = 15000;
    let timer = null, last = 0;
    const schedule = (event) => {
      if (event?.target?.closest?.("[nc\\:chrome]")) return;
      // Checked per keystroke rather than at boot, so turning it on in the
      // settings takes effect without a reload.
      if (!this.settings.autosave || !this.isOwner) return;
      clearTimeout(timer);
      const wait = Math.max(DEBOUNCE, last + THROTTLE - Date.now());
      timer = setTimeout(() => { last = Date.now(); this.save().catch(() => {}); }, wait);
    };
    this.doc.addEventListener("input", schedule, true);
    this.addEventListener("nsiteclay:autosave-now", schedule);
    this.addEventListener("nsiteclay:cms", schedule);
  }

  get dirty() { return this._dirty === true; }
  set dirty(v) { this._dirty = !!v; }

  // Tracked for the document rather than by it. Any typing into editable markup
  // or a form control counts; a successful save clears it. Password fields are
  // excluded: a half-typed key is not work worth keeping.
  _trackDirty() {
    this.doc.addEventListener("input", (e) => {
      const el = e.target;
      if (!el || el.type === "password") return;
      if (el.closest?.("[nc\\:chrome]")) return;
      if (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) this._dirty = true;
    }, true);
    this.addEventListener("nsiteclay:status", (e) => {
      if (e.detail?.status === "saved") this._dirty = false;
    });
    if (this.cfg.watchDom) this._watchDom();
  }

  // Off unless a page asks for it with nc:watch-dom.
  //
  // getHTML() serialises the live DOM, so a change made from the console, from
  // devtools or from the page's own script is saved like any other -- but
  // nothing notices it, so autosave does not fire and the unload guard does not
  // warn about work it would lose. This closes that, for a page that wants it
  // closed.
  //
  // Opt-in, because a DOM changes for plenty of reasons that are not edits: a
  // carousel advancing, a script updating a clock, a widget polling. On a page
  // like that, with autosave on, this would publish a new version every few
  // seconds forever. Only the page's author knows which kind of page theirs is.
  _watchDom() {
    // Runtime furniture is not content. Rails, the toolbar, modals and a feed's
    // fetched items all come off the save clone anyway, so a mutation that only
    // touches those has changed nothing that would ever be published.
    const ours = (node) => {
      const el = node?.nodeType === 1 ? node : node?.parentElement;
      return !!el?.closest?.("[nc\\:chrome], [nc\\:transient]");
    };
    // Attributes the runtime sets on the way in and strips on the way out.
    const MACHINERY = new Set(["contenteditable", "spellcheck"]);

    this._domWatch = new MutationObserver((records) => {
      for (const m of records) {
        if (m.type === "attributes" &&
            (MACHINERY.has(m.attributeName) || m.attributeName?.startsWith("nc:"))) continue;
        if (ours(m.target)) continue;
        if (m.type === "childList" &&
            [...m.addedNodes, ...m.removedNodes].every(ours)) continue;
        this._dirty = true;
        return;
      }
    });
    this._domWatch.observe(this.doc.body, {
      subtree: true, childList: true, characterData: true, attributes: true,
    });
  }

  _offerReload(latest) {
    if (this._reloadOffered) return;
    this._reloadOffered = true;
    const banner = this._reloadBanner = this.doc.createElement("div");
    banner.setAttribute("nc:chrome", "");       // never reaches a save
    banner.setAttribute("role", "status");
    banner.style.cssText = "position:fixed;z-index:2147483647;left:50%;bottom:1rem;" +
      "transform:translateX(-50%);display:flex;gap:.75rem;align-items:center;" +
      "font:14px/1.4 ui-sans-serif,system-ui,sans-serif;padding:.6rem .9rem;border-radius:10px;" +
      "background:#101418;color:#f4f6f7;box-shadow:0 8px 30px -10px rgba(0,0,0,.6)";
    const msg = this.doc.createElement("span");
    const btn = this.doc.createElement("button");
    btn.textContent = "Reload";
    btn.style.cssText = "font:inherit;cursor:pointer;border:1px solid #4a5560;background:#1c2329;" +
      "color:inherit;border-radius:7px;padding:.25rem .7rem";
    banner.append(msg, btn);
    this.doc.body.appendChild(banner);

    const lang = ["en", "es", "sk", "cs"].indexOf((this.doc.documentElement.lang || "en").slice(0, 2).toLowerCase());
    const say = (words) => words[Math.max(lang, 0)];
    btn.textContent = say(["Reload", "Recargar", "Načítať znova", "Načíst znovu"]);
    // Not a bare reload: the gateway may still be serving the version this
    // replaces, and then a reload shows it again under this same notice. See
    // showLatest, which says what it is doing, and says so when it could not.
    let busy = false;
    const go = async () => {
      if (busy) return;
      if (this.dirty && !this.doc.defaultView.confirm(say([
        "Reloading discards your unsaved changes. Reload anyway?",
        "Al recargar se pierden los cambios sin guardar. ¿Recargar de todos modos?",
        "Opätovné načítanie zahodí neuložené zmeny. Načítať aj tak?",
        "Opětovné načtení zahodí neuložené změny. Načíst i tak?"]))) return;
      busy = true;
      clearInterval(this._reloadTick);
      btn.disabled = true;
      const onStatus = ({ step, waited }) => {
        if (step === "waiting") {
          msg.textContent = say([`Waiting for the server to send the newer version (${waited} s)…`,
            `Esperando a que el servidor envíe la versión más reciente (${waited} s)…`,
            `Čaká sa, kým server pošle novšiu verziu (${waited} s)…`,
            `Čeká se, až server pošle novější verzi (${waited} s)…`]);
        } else if (step !== "failed") {
          msg.textContent = say(["Getting the newer version…", "Obteniendo la versión más reciente…",
            "Načítava sa novšia verzia…", "Načítá se novější verze…"]);
        }
      };
      // Asked already, so the browser's own leave-the-page prompt does not ask again.
      const wasDirty = this.dirty;
      this._dirty = false;
      const done = await this.showLatest(latest, { onStatus }).catch(() => false);
      if (done) return;
      if (wasDirty) this._dirty = true;
      busy = false;
      btn.disabled = false;
      btn.textContent = say(["Try again", "Reintentar", "Skúsiť znova", "Zkusit znovu"]);
      msg.textContent = say(["The server is still sending the previous version of this page. Try again in a few minutes.",
        "El servidor todavía envía la versión anterior de esta página. Inténtelo de nuevo dentro de unos minutos.",
        "Server stále posiela predchádzajúcu verziu tejto stránky. Skúste to znova o pár minút.",
        "Server stále posílá předchozí verzi této stránky. Zkuste to znovu za pár minut."]);
    };
    btn.onclick = go;
    if (this.dirty) {
      msg.textContent = say(["A newer version of this page was published. You have unsaved changes.",
        "Se publicó una versión más reciente de esta página. Tiene cambios sin guardar.",
        "Bola zverejnená novšia verzia tejto stránky. Máte neuložené zmeny.",
        "Byla zveřejněna novější verze této stránky. Máte neuložené změny."]);
      return;
    }
    // Somebody who can edit may be about to type, or half way through reading
    // a row they mean to change. The page under them is not replaced without
    // their say: the notice stays and the button is theirs to press. A save
    // from this copy is refused meanwhile, so nothing newer is overwritten.
    if (this.isOwner) {
      msg.textContent = say(["Someone changed this page. Reload to see it.",
        "Alguien ha cambiado esta página. Recargue para verlo.",
        "Niekto túto stránku zmenil. Načítajte ju znova a uvidíte zmeny.",
        "Někdo tuto stránku změnil. Načtěte ji znovu a uvidíte změny."]);
      return;
    }
    // A reader's copy follows by itself. Through showLatest, so a gateway that
    // keeps serving the old bytes ends in the notice above and not in a page
    // that reloads every few seconds forever.
    let n = 5;
    const counting = () => say([`A newer version was published. Reloading in ${n}…`,
      `Se publicó una versión más reciente. Se recarga en ${n}…`,
      `Bola zverejnená novšia verzia. Načíta sa o ${n}…`,
      `Byla zveřejněna novější verze. Načte se za ${n}…`]);
    msg.textContent = counting();
    const tick = this._reloadTick = setInterval(() => {
      if (this.dirty) {
        clearInterval(tick);
        msg.textContent = say(["A newer version was published.", "Se publicó una versión más reciente.",
          "Bola zverejnená novšia verzia.", "Byla zveřejněna novější verze."]);
        return;
      }
      if (--n <= 0) { clearInterval(tick); go(); return; }
      msg.textContent = counting();
    }, 1000);
  }

  destroy() { for (const s of this._subs) s.close?.(); this.pool.close(this.cfg.relays); }
}

const nc = new NsiteClay();
nc.ready = (async () => {
  if (document.readyState === "loading") {
    await new Promise((r) => document.addEventListener("DOMContentLoaded", r, { once: true }));
  }
  // A sealed page: find a key and open it. That replaces the document, and the
  // runtime the page links starts again on the real one, so this run ends here.
  if (nc.sealed.locked) await nc.sealed.open();
  nc.cfg = nc.sealed.pin(readConfig(document), readConfig);
  nc._trackDirty();
  nc._armSaving();
  nc._guardUnload();
  nc.applyEditGate();
  window.addEventListener("hashchange", () => nc.applyEditGate());
  nc.media.armEmbeds();
  nc.media.armPictures();
  nc.feed.start();
  nc.blocks.start();
  nc.undo.start();
  nc.ai.start();
  nc.pages.start();
  nc.comments.start();
  // Not at load. The serialiser and its parser are a third of the runtime and
  // only somebody about to save has any use for them, so the fetch waits until
  // this page is being edited. A reader never pays for it.
  //
  // The trigger is the owner in edit mode, which is exactly who can save. The
  // gate alone is not enough: it defaults to "always", so a page that never set
  // nc:edit-gate would hand the parser to every reader it has.
  {
    const wake = () => { if (nc.isOwner && nc.editRequested) nc.source.start(); };
    for (const e of ["nsiteclay:login", "nsiteclay:edit-gate"]) nc.addEventListener(e, wake);
    wake();
  }
  // A toolbar may carry the content form's button on a page that has no rules
  // for it to draw, and a button whose only answer is "there is nothing here"
  // is furniture. The shared stylesheet hides it unless this says otherwise.
  if (nc.doc.querySelector("script[nc\\:cms]")) nc.doc.documentElement.setAttribute("nc:cms-rules", "true");
  nc.upgrade.start();
  // An opened sealed page: its links, who has it, and deleting it.
  if (nc.sealed.active) nc.sealed.drawButton();
  nc._watchVersion();
  if (nc.cfg.owner) {
    nc.currentManifest().then((ev) => { if (ev) { nc._manifest = ev; nc._bootManifest = ev; } }).catch(() => {});
  }
  // The owner's kept sign-in, if this browser has one for this site and it has
  // not run out. Last, so everything listening for a sign-in is listening. A key
  // kept in the tab is back before `ready` settles; a signer elsewhere answers
  // when it answers, and `nc.resuming` says when that was.
  nc.resuming = nc.resumeSession().catch(() => null);
  // An edit link is a sign-in: the secret after #e= is the page's own key.
  await nc._linkSignIn().catch(() => {});
  // Working on a page is using the sign-in, so it keeps it for another hour.
  for (const e of ["keydown", "input", "pointerdown"]) {
    document.addEventListener(e, () => nc._touchSession(), { capture: true, passive: true });
  }
  document.documentElement.setAttribute("nc:ready", "true");
  nc._emit("nsiteclay:ready", {});
  return nc;
})();

Object.assign(nc, {
  nip19, verifyEvent, sanitize, sanitizeAs, snapshot, hashText, fetchVerified, LocalSigner, toast, notice, parseVideoUrl, field, modal, checkbox, qrSvg, qrElement,
  VERSION, stamp, unstamp,
  siteAddress: () => siteAddress(nc.cfg), siteKind: () => siteKind(nc.cfg), toHex,
  manifestPaths, manifestServers, aggregateHash, readFeedConfig, postUrl, addressOf,
  // The text Settings copies for the owner's own coding agent.
  agentInstructions: async () => agentInstructions(await siteFacts(nc)),
});

if (typeof window !== "undefined") window.nsiteclay = window.nc = nc;
export default nc;
