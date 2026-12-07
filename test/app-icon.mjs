#!/usr/bin/env node
// The nostrconnect:// link carries an `image` the signer can show: absolute,
// public, never a data: URL or an SVG, and absent when the page has none.
// Plain node with a minimal fake document, nothing on the network.
//   node test/app-icon.mjs
import { appIcon } from "../src/config.js";
import { Nip46Signer } from "../src/signer.js";

let fail = 0;
const t = (name, pass, detail = "") => {
  if (!pass) fail++;
  console.log(`${pass ? "ok  " : "FAIL"}  ${name}${!pass && detail ? "  (" + detail + ")" : ""}`);
};

const doc = (links, href = "https://example.com/blog/post.html") => ({
  location: { href },
  querySelectorAll: () => links.map(([rel, h, extra = {}]) => ({
    getAttribute: (n) => (n === "rel" ? rel : n === "href" ? h : extra[n] ?? null),
  })),
});

t("no icon, no image", appIcon(doc([])) === "");
t("a relative icon is made absolute", appIcon(doc([["icon", "../i.png"]])) === "https://example.com/i.png");
t("apple-touch-icon beats a bigger plain icon",
  appIcon(doc([["icon", "/big.png", { sizes: "512x512" }], ["apple-touch-icon", "/touch.png", { sizes: "180x180" }]])) === "https://example.com/touch.png");
t("the largest size wins", appIcon(doc([["icon", "/a.png", { sizes: "16x16" }], ["shortcut icon", "/b.png", { sizes: "192x192" }]])) === "https://example.com/b.png");
t("data: URLs are skipped", appIcon(doc([["icon", "data:image/png;base64,AAAA"]])) === "");
t("SVGs are skipped", appIcon(doc([["icon", "/i.svg"], ["icon", "/j", { type: "image/svg+xml" }]])) === "");
t("a file: page has no public icon", appIcon(doc([["icon", "i.png"]], "file:///home/me/a.html")) === "");
t("nc:app-icon overrides the page", appIcon(doc([["icon", "/a.png"]]), { appIcon: "https://cdn.example/x.png" }) === "https://cdn.example/x.png");
t("nc:app-icon=off sends none", appIcon(doc([["icon", "/a.png"]]), { appIcon: "off" }) === "");
t("a configured data: URL is dropped", appIcon(doc([]), { appIcon: "data:image/png;base64,AA" }) === "");

const RELAYS = ["wss://relay.example"];
const withImg = Nip46Signer.nostrconnect({ relays: RELAYS, name: "My page", image: "https://example.com/i.png" });
const params = new URL(withImg.uri.replace("nostrconnect://", "https://x/")).searchParams;
t("the link carries image", params.get("image") === "https://example.com/i.png", withImg.uri);
t("and still the name, with %20 for spaces", /name=My%20page/.test(withImg.uri));
withImg.cancel?.();
const without = Nip46Signer.nostrconnect({ relays: RELAYS, name: "x" });
t("no image parameter when none is given", !/[?&]image=/.test(without.uri), without.uri);
without.cancel?.();

console.log(fail ? `\n${fail} failed` : "\nall passed");
process.exit(fail ? 1 : 0);
