// Online co-op for our games: Jelly Codes. The rules are in
// ../lib/online-rooms.mjs; this file is the web and database side of them.
//
// Players don't need an account. When a guest has one, the host is told their
// display name; the server looks it up from the session, so it can't be faked.
//
// Rooms live in Firestore next to the accounts, under the same mail server user
// (see mail-api.mjs and firestore.rules).
//
// Environment variables:
//   MAIL_SERVER_EMAIL, MAIL_SERVER_PASSWORD  Shared with mail-api.mjs.
//   ONLINE_ICE_SERVERS  Optional. A JSON list of WebRTC "iceServers" for the
//                       games to use instead of DEFAULT_ICE_SERVERS. Add a TURN
//                       server here (urls, username, credential) to let players
//                       whose networks block direct connections play too.
//
// Endpoints (JSON). Errors are { error, reason? }.
//   GET  /api/online/status                         → { ok, ice_servers }
//   For the host; all but the first need the X-Room-Secret header and ?code=…
//   POST /api/online/host        { game, version }  → { code, secret }
//   GET  /api/online/host                           → { guest: { id, name, offer } | null }
//   POST /api/online/host/answer { guest_id, answer } → { ok }
//   POST /api/online/host/full   { full }           → { ok }
//   POST /api/online/host/close                     → { ok }
//   For the guest (X-Session is optional, for the name):
//   POST /api/online/join  { code, game, version, offer } → { guest_id, secret }
//        404 not_found, 409 full, 409 version, 429 slow_down
//   GET  /api/online/join?code=…&guest=…  (X-Room-Secret) → { status: "waiting" | "answered", answer? }

import { createHash, createHmac } from "node:crypto";
import { initializeApp } from "firebase/app";
import { getAuth, signInWithEmailAndPassword } from "firebase/auth";
import {
  collection, deleteDoc, doc, getDoc, getDocs, getFirestore, limit, query, runTransaction, where,
} from "firebase/firestore";
import { findBlockedWord } from "../lib/mail-word-filter.mjs";
import { onlineRooms } from "../lib/online-rooms.mjs";

// Same public web config as news-article.js.
const firebaseConfig = {
  apiKey: "AIzaSyCM7alZkeWOEsNnp5fmza4t_dYdEz2H77M",
  authDomain: "steel-fish-studios.firebaseapp.com",
  projectId: "steel-fish-studios",
  storageBucket: "steel-fish-studios.firebasestorage.app",
  messagingSenderId: "655779279882",
  appId: "1:655779279882:web:587ad0f2ccb8c5ecefdbf3"
};

const COLLECTIONS = { rooms: "online_rooms", ips: "online_ips" };
const DEFAULT_ICE_SERVERS = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] },
];
const DAY_MS = 24 * 60 * 60 * 1000;

const app = initializeApp(firebaseConfig, "online");
const auth = getAuth(app);
const db = getFirestore(app);
let signingIn = null;

async function signIn() {
  if (auth.currentUser) return;
  signingIn ??= signInWithEmailAndPassword(
    auth, process.env.MAIL_SERVER_EMAIL, process.env.MAIL_SERVER_PASSWORD,
  ).finally(() => { signingIn = null; });
  await signingIn;
}

const rooms = onlineRooms({
  update: (kind, id, fn) => runTransaction(db, async (tx) => {
    const ref = doc(db, COLLECTIONS[kind], id);
    const snap = await tx.get(ref);
    const { data, remove, ...rest } = fn(snap.exists() ? snap.data() : null);
    if (remove) tx.delete(ref);
    else if (data) tx.set(ref, data);
    return rest;
  }),
});

// Rooms whose host just disappeared, and old counters. A few go with every new
// room, so they never pile up.
async function sweep() {
  const before = Date.now() - DAY_MS;
  for (const [name, field] of [[COLLECTIONS.rooms, "seenMs"], [COLLECTIONS.ips, "sinceMs"]]) {
    const old = await getDocs(query(collection(db, name), where(field, "<", before), limit(5)));
    await Promise.all(old.docs.map((d) => deleteDoc(d.ref)));
  }
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Session, X-Room-Secret",
  "Access-Control-Max-Age": "86400",
  "Cross-Origin-Resource-Policy": "cross-origin",
};

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { ...CORS_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" },
});

async function readBody(req) {
  const body = await req.json().catch(() => null);
  return body && typeof body === "object" ? body : {};
}

function iceServers() {
  try {
    const list = JSON.parse(process.env.ONLINE_ICE_SERVERS || "null");
    if (Array.isArray(list) && list.length) return list;
  } catch {
    console.error("ONLINE_ICE_SERVERS is not valid JSON; using the default servers.");
  }
  return DEFAULT_ICE_SERVERS;
}

// The IP itself is never stored, only a keyed hash of it.
const ipKey = (ip) => (ip
  ? createHmac("sha256", process.env.MAIL_SERVER_PASSWORD).update(`online:${ip}`).digest("hex")
  : "");

// The logged in player's display name, or "" for anyone without an account.
// Sessions and accounts belong to account-api.mjs.
async function playerName(req) {
  const token = req.headers.get("x-session") || "";
  if (token.length < 20) return "";
  const session = await getDoc(doc(db, "account_sessions", createHash("sha256").update(token).digest("hex")));
  if (!session.exists()) return "";
  const account = await getDoc(doc(db, "accounts", session.get("accountId")));
  if (!account.exists()) return "";
  const data = account.data();
  const name = String(data.globalName || data.username || data.google?.name || "").slice(0, 40);
  return findBlockedWord(name) ? "" : name;
}

export default async (req, context) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (!process.env.MAIL_SERVER_EMAIL || !process.env.MAIL_SERVER_PASSWORD) {
    return json({ error: "Online play isn't configured yet." }, 500);
  }

  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/online\/?/, "").replace(/\/$/, "");
  const code = url.searchParams.get("code");
  const secret = req.headers.get("x-room-secret");
  try {
    if (req.method === "GET" && path === "status") return json({ ok: true, ice_servers: iceServers() });
    await signIn();
    switch (`${req.method} ${path}`) {
      case "POST host": {
        const room = await rooms.create(await readBody(req), ipKey(context?.ip));
        await sweep().catch((err) => console.error("Online sweep failed", err));
        return json(room);
      }
      case "GET host": return json(await rooms.poll(code, secret));
      case "POST host/answer": return json(await rooms.answer(code, secret, await readBody(req)));
      case "POST host/full": return json(await rooms.setFull(code, secret, (await readBody(req)).full));
      case "POST host/close": return json(await rooms.close(code, secret));
      case "POST join": {
        const body = await readBody(req);
        return json(await rooms.join(body, await playerName(req), ipKey(context?.ip)));
      }
      case "GET join": return json(await rooms.joinStatus(code, url.searchParams.get("guest"), secret));
    }
    return json({ error: "Not found." }, 404);
  } catch (err) {
    if (err.status) return json({ error: err.message, ...(err.reason ? { reason: err.reason } : {}) }, err.status);
    console.error(err);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
};

export const config = { path: "/api/online/*" };
