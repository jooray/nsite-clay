// Signer abstraction: NIP-07 extension, NIP-46 remote signer (Amber, nsec.app),
// or a raw key for local demos. Every signer exposes the same two members the
// rest of the runtime needs: `pubkey` and `sign(template)`.
import { SimplePool, finalizeEvent, generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import * as nip49 from "nostr-tools/nip49";
import { v2 as nip44 } from "nostr-tools/nip44";
import { BunkerSigner, createAccount, createNostrConnectURI, parseBunkerInput } from "nostr-tools/nip46";

// The relays a signer talks over. A phone sends the browser to the background the
// moment the signer app opens, and what a background tab does to an open socket
// differs by browser and by minute: it may keep it, or drop it without a word.
// The answer from the app (kind 24133) is ephemeral: a relay hands it to whoever
// is connected at that moment and keeps nothing, so a socket that is down when
// the person approves loses it for good. The library reconnects, but only after
// ten seconds, which is longer than most people take in the app. So the sockets
// here come back within a fraction of a second, and at once when the page is
// visible again, online again or shown again, which is when an answer that was
// missed has to be asked for.
class SignerPool extends SimplePool {
  constructor() {
    super({ enablePing: true, enableReconnect: true });
    this._wake = () => { if (typeof document === "undefined" || document.visibilityState !== "hidden") this.wake(); };
    if (typeof window !== "undefined") {
      for (const e of ["online", "pageshow", "focus"]) window.addEventListener(e, this._wake);
      document.addEventListener("visibilitychange", this._wake);
    }
  }
  async ensureRelay(url, params) {
    const relay = await super.ensureRelay(url, params);
    relay.resubscribeBackoff = [300, 600, 1200, 2400, 4000];
    return relay;
  }
  /** Any relay that is down is reconnected now, not when its timer comes round. */
  wake() {
    for (const relay of this.relays.values()) {
      if (relay._connected) continue;
      clearTimeout(relay.reconnectTimeoutHandle);
      relay.connect().catch(() => {});
    }
  }
  close(relays) {
    if (typeof window !== "undefined") {
      for (const e of ["online", "pageshow", "focus"]) window.removeEventListener(e, this._wake);
      document.removeEventListener("visibilitychange", this._wake);
    }
    return super.close(relays);
  }
}
const signerPool = () => new SignerPool();

// Ask only for what the runtime actually signs. Every entry costs characters in
// the connect URI and therefore modules in the QR code, so this is the list of
// kinds the runtime really does sign, and nothing kept "just in case":
// the nsite manifest and its versions, Blossom uploads, the two relay lists the
// settings dialog writes, and the notes and articles the composer publishes.
const DEFAULT_PERMS = [
  "get_public_key",
  "sign_event:15128", "sign_event:35128", "sign_event:5128",
  "sign_event:24242",
  "sign_event:10002", "sign_event:10063",
  "sign_event:1", "sign_event:30023",
  // The owner's own AI key and wallet seed live on their relays, encrypted to
  // themselves. Asked for here rather than at the moment of use, because the
  // moment of use is halfway through a payment.
  "sign_event:30078", "nip44_encrypt", "nip44_decrypt",
];

export class Nip07Signer {
  static available() { return typeof window !== "undefined" && !!window.nostr; }
  constructor() { this.kind = "nip07"; this.pubkey = null; }
  async connect() {
    if (!window.nostr) throw new Error("No NIP-07 extension found");
    this.pubkey = await window.nostr.getPublicKey();
    return this.pubkey;
  }
  // A page opened again within a remembered sign-in: wait a moment for the
  // extension, which may inject itself after the page has loaded, then ask it
  // who it is. An extension that remembers this site answers without a word;
  // one that asks instead is answered by the deadline, and the page falls back
  // to its Sign in button.
  static async resume({ timeout = 10000, wait = 1500 } = {}) {
    for (let t = 0; !Nip07Signer.available() && t < wait; t += 100) await new Promise((r) => setTimeout(r, 100));
    if (!Nip07Signer.available()) throw Object.assign(new Error("No NIP-07 extension found"), { code: "absent" });
    const signer = new Nip07Signer();
    signer.pubkey = await deadline(window.nostr.getPublicKey(), timeout);
    return signer;
  }
  async sign(template) { return window.nostr.signEvent(template); }
  async nip44Encrypt(pubkey, plaintext) {
    if (!window.nostr?.nip44) throw new Error("This extension cannot encrypt. Use a signer that supports NIP-44.");
    return window.nostr.nip44.encrypt(pubkey, plaintext);
  }
  async nip44Decrypt(pubkey, ciphertext) {
    if (!window.nostr?.nip44) throw new Error("This extension cannot decrypt. Use a signer that supports NIP-44.");
    return window.nostr.nip44.decrypt(pubkey, ciphertext);
  }
  async close() {}
}

// A key typed or pasted straight into the page. Accepts an `nsec`, a raw
// 64-hex secret, or a NIP-49 `ncryptsec` with its password. The key stays in
// memory, and for the owner also in this tab's sessionStorage for an hour so
// the next page of the site opens signed in (see _keepSession in index.js). It
// never reaches localStorage, so it does not outlive the tab -- see
// SPECIFICATION.md §8.2 for why this is the weakest of the three signers.
export class LocalSigner {
  constructor(secret) {
    this.kind = "local";
    // A key made here, this moment, has never published anything, so there is
    // no relay list to look for: see relay-list.js.
    this.fresh = !secret;
    this.sec = typeof secret === "string" ? LocalSigner.parse(secret) : (secret || generateSecretKey());
    if (!(this.sec instanceof Uint8Array) || this.sec.length !== 32) {
      throw new Error("Secret key must be 32 bytes");
    }
    this.pubkey = getPublicKey(this.sec);
  }

  // Async because ncryptsec needs a password and scrypt is not instant.
  static async fromInput(input, password) {
    const raw = String(input || "").trim();
    if (!raw) throw new Error("Enter a key");
    if (raw.startsWith("ncryptsec")) {
      if (!password) throw new Error("That is an encrypted key. Enter its password too");
      let sec;
      try { sec = nip49.decrypt(raw, password); }
      catch { throw new Error("Wrong password, or the ncryptsec is malformed"); }
      return new LocalSigner(sec);
    }
    return new LocalSigner(raw);
  }

  static parse(input) {
    const raw = String(input || "").trim();
    if (!raw) throw new Error("Enter a key");
    // The two mistakes people actually make, named rather than left as
    // "invalid checksum": a public key, and a key with a stray space in it.
    if (raw.startsWith("npub")) throw new Error("That is a public key. Signing needs the nsec.");
    if (raw.startsWith("ncryptsec")) throw new Error("That key is encrypted and needs a password");
    if (/^[0-9a-fA-F]{64}$/.test(raw)) return hexToBytes(raw.toLowerCase());
    if (raw.startsWith("nsec")) {
      let decoded;
      try { decoded = nip19.decode(raw); }
      catch { throw new Error("That nsec is not valid. Check for a missing or mistyped character"); }
      if (decoded.type !== "nsec") throw new Error(`That is a ${decoded.type}, not an nsec`);
      return decoded.data;
    }
    throw new Error("Not a key: expected nsec1…, ncryptsec1…, or 64 hex characters");
  }

  // Turn a key into something safe enough to write down: NIP-49, scrypt-hardened.
  static encrypt(secret, password, logn = 16) {
    return nip49.encrypt(typeof secret === "string" ? LocalSigner.parse(secret) : secret, password, logn);
  }

  // For keeping a sign-in across the pages of one tab; see _keepSession.
  secretHex() { return this.sec ? bytesToHex(this.sec) : null; }

  async connect() { return this.pubkey; }
  async sign(template) { return finalizeEvent(template, this.sec); }
  async nip44Encrypt(pubkey, plaintext) {
    return nip44.encrypt(plaintext, nip44.utils.getConversationKey(this.sec, pubkey));
  }
  async nip44Decrypt(pubkey, ciphertext) {
    return nip44.decrypt(ciphertext, nip44.utils.getConversationKey(this.sec, pubkey));
  }
  async close() { this.sec = null; }
}

// NIP-46. Two entry points:
//   fromBunkerUri  — the user pastes bunker://... (nsec.app, nostr-connect bunkers)
//   nostrconnect   — we mint the URI and show it as a QR for Amber to scan
export class Nip46Signer {
  constructor(bunker, clientSecret) {
    this.kind = "nip46";
    this.bunker = bunker;
    this.clientSecret = clientSecret;
    this.pubkey = null;
  }

  static async fromBunkerUri(uri, { clientSecret } = {}) {
    const parsed = await parseBunkerInput(uri);
    if (!parsed) throw new Error("Not a bunker:// URI");
    if (!parsed.relays?.length) throw new Error("That bunker URI names no relays");
    const sec = clientSecret || generateSecretKey();
    // fromBunker, not the constructor: the constructor's second argument is
    // options, so the bunker pointer would never be set.
    const bunker = BunkerSigner.fromBunker(sec, parsed, { pool: signerPool() });
    // Ask for everything at pairing, including the decryption this needs to read
    // the owner's own AI key back off their relays. nostr-tools' connect() sends
    // an empty permission list, so the signer grants nothing and prompts again
    // later, halfway through something else. NIP-46 puts the list in the third
    // parameter, so send the request with it.
    //
    // "already connected" means the bunker still holds a session for this
    // secret, which is the outcome we wanted anyway.
    const connect = async (perms) => {
      const params = [parsed.pubkey, parsed.secret || ""];
      if (perms) params.push(perms);
      await bunker.sendRequest("connect", params);
    };
    try { await connect(DEFAULT_PERMS.join(",")); }
    catch (e) {
      if (/already connected/i.test(String(e?.message ?? e))) { /* nothing to ask for */ }
      // A signer that refuses the request with a permission list is not a signer
      // that refuses to connect. Ask for nothing rather than leaving them
      // unable to sign in at all; it will prompt when each one is first used.
      else { try { await connect(null); } catch (e2) { if (!/already connected/i.test(String(e2?.message ?? e2))) throw e2; } }
    }
    const signer = new Nip46Signer(bunker, sec);
    // NIP-46: event.pubkey on the transport is the remote-signer key, never the
    // user's identity. The user pubkey only comes from get_public_key.
    signer.pubkey = await bunker.getPublicKey();
    return signer;
  }

  // Client-initiated flow, the one Amber wants. Returns { uri, promise, cancel }:
  // render `uri` as a QR and a deep link, await `promise` for the connected
  // signer, and call `cancel()` if the person closes the dialog, because the
  // subscription otherwise sits on the relays until the five minute deadline.
  //
  // `url` is left out by default. A signer shows it as "who is asking", which is
  // worth something, but an nsite origin is a 76 character npub hostname and it
  // pushed the QR from 73 modules to 81. The page title in `name` says who is
  // asking in fewer bytes, and a code nobody can scan says nothing at all.
  // Which of these relays this network lets us reach, found out once at page
  // start. Amber stops answering requests when a relay named in the URI will not
  // connect (it waits out a ten second timeout on each, and the get_public_key
  // that follows the approval never gets an answer), so a relay that is blocked
  // or down on this network must not be in the URI. A relay that does not open
  // within the time is left out; if none opens, all stay, because the probe may
  // be what is wrong. The result is cached, so the link is ready when tapped.
  static probe(relays, ms = 3000) {
    const key = relays.join(",");
    const cache = (Nip46Signer._probes ||= new Map());
    if (cache.has(key)) return cache.get(key).promise;
    const entry = { live: null };
    entry.promise = Promise.all(relays.map((url) => new Promise((resolve) => {
      let ws, done = false;
      const finish = (ok) => { if (done) return; done = true; clearTimeout(timer); try { ws?.close(); } catch {} resolve(ok ? url : null); };
      const timer = setTimeout(() => finish(false), ms);
      try { ws = new WebSocket(url); ws.onopen = () => finish(true); ws.onerror = () => finish(false); }
      catch { finish(false); }
    }))).then((list) => { list = list.filter(Boolean); entry.live = list.length ? list : relays; return entry.live; });
    cache.set(key, entry);
    return entry.promise;
  }

  static liveRelays(relays) {
    return Nip46Signer._probes?.get(relays.join(","))?.live || relays;
  }

  static nostrconnect({ relays, name = "nsite-clay", url = "", image = "", perms = DEFAULT_PERMS } = {}) {
    relays = Nip46Signer.liveRelays(relays);
    const clientSecret = generateSecretKey();
    const clientPubkey = getPublicKey(clientSecret);
    const secret = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
    // URLSearchParams writes a space as "+", which Amber shows literally
    // ("Private+page"). %20 is read as a space by every signer.
    const uri = createNostrConnectURI({ clientPubkey, relays, secret, perms, name, url, ...(image ? { image } : {}) })
      .replace(/([?&]name=)([^&]*)/, (_, k, v) => k + v.replace(/\+/g, "%20"));

    const abort = new AbortController();
    const promise = (async () => {
      // nostr-tools resolves once a kind-24133 frame decrypts to exactly this
      // one-time secret; it then pins that event.pubkey as the remote signer.
      // The abort signal is the fourth argument, in place of the default five
      // minute deadline.
      // skipSwitchRelays: after the approval nostr-tools sends a switch_relays
      // request by default. Amber answers neither it nor the get_public_key
      // that follows a second later (seen on a Pixel with Amber: the request
      // never reaches its log), and the sign-in sits on "Waiting for the
      // signer". We chose the relays ourselves and have no use for another
      // set, so only the get_public_key below is sent, as the Rails clients
      // do.
      const bunker = await BunkerSigner.fromURI(clientSecret, uri, { pool: signerPool(), skipSwitchRelays: true }, abort.signal);
      const signer = new Nip46Signer(bunker, clientSecret);
      // Mandatory second phase: event.pubkey is a routing key, not an identity.
      signer.pubkey = await bunker.getPublicKey();
      return signer;
    })();
    // Nothing may await this promise if the dialog was dismissed first, and an
    // unhandled rejection is not the way to report a cancelled sign-in.
    promise.catch(() => {});

    return { uri, clientPubkey, secret, promise, cancel: () => abort.abort() };
  }

  // What it takes to talk to the same signer again from another page: the client
  // key the signer granted its permissions to, the signer's own key and the
  // relays it listens on. The one-time secret is spent and is not kept.
  pointer() {
    const bp = this.bunker?.bp;
    if (!bp?.pubkey || !bp.relays?.length || !this.clientSecret) return null;
    return { client: bytesToHex(this.clientSecret), remote: bp.pubkey, relays: [...bp.relays] };
  }

  // Back on a signer this browser already paired with, without a new approval.
  // No connect request: the signer knows this client key and what it may ask
  // for. Only replies from `remote` are read (the subscription filters on its
  // author and they decrypt with its conversation key), and the caller still
  // compares the answer with the owner. A signer that is asleep is given until
  // the deadline, and the page carries on with its Sign in button.
  static async resume({ client, remote, relays }, { timeout = 10000 } = {}) {
    if (!/^[0-9a-f]{64}$/.test(client || "") || !/^[0-9a-f]{64}$/.test(remote || "") ||
        !Array.isArray(relays) || !relays.length) {
      throw new Error("Not a remembered signer");
    }
    const sec = hexToBytes(client);
    const bunker = BunkerSigner.fromBunker(sec, { pubkey: remote, relays, secret: null }, { pool: signerPool() });
    const signer = new Nip46Signer(bunker, sec);
    try { signer.pubkey = await deadline(bunker.getPublicKey(), timeout); }
    catch (e) { await signer.close(); throw e; }
    return signer;
  }

  async connect() { return this.pubkey; }
  async sign(template) { return this.bunker.signEvent(template); }
  // Amber and nsec.app answer these; an older or stricter signer may not, and the
  // caller falls back to keeping the secret in this browser alone rather than
  // failing the thing the owner was actually doing.
  async nip44Encrypt(pubkey, plaintext) { return this.bunker.nip44Encrypt(pubkey, plaintext); }
  async nip44Decrypt(pubkey, ciphertext) { return this.bunker.nip44Decrypt(pubkey, ciphertext); }
  async close() { try { await this.bunker.close(); } catch {} }
}

// A signer that does not answer is told apart from one that said no: the first
// may answer next time, the second has let this connection go.
function deadline(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("The signer did not answer"), { code: "timeout" })), ms);
  })]).finally(() => clearTimeout(timer));
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
function bytesToHex(b) {
  return Array.from(b).map((x) => x.toString(16).padStart(2, "0")).join("");
}

export { createAccount };
