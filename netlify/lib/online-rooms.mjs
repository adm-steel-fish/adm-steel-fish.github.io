// Jelly Codes: how two copies of a game find each other for online co-op.
//
// The games play over WebRTC, straight from one player to the other; nothing
// about the fight itself comes through here. All this does is introduce them:
//   1. The host asks for a room and gets a short Jelly Code to show on its
//      pause screen, plus a secret only it knows. It then polls its room.
//   2. The guest enters the code and sends its WebRTC offer with it.
//   3. The host's next poll finds the offer; it sends back an answer.
//   4. The guest polls until the answer is there, and the two connect.
//
// This file holds the rules and knows nothing about Firestore, so they can be
// tested on their own (test/online-rooms.test.mjs). online-api.mjs plugs in the
// database and the web requests.

import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

// Letters and digits that can't be mistaken for each other in the games' 7x7
// letters. Also without w, a, s, d, j, k, x and z: those are Jelly Fight!'s
// menu keys, so a code can be typed on the same screen they work on. Keep in
// step with JoinGame.CODE_CHARACTERS in the game.
export const CODE_ALPHABET = "CFGHMNPQRTVY23456789";
export const CODE_LENGTH = 5;

export const ROOM_TTL_MS = 3 * 60 * 1000;    // a room not heard from for this long is gone
export const SEEN_EVERY_MS = 45 * 1000;      // polls write "still here" no more often than this
export const GUEST_TTL_MS = 50 * 1000;       // a guest still not connected after this gives up its place
export const LIMIT_WINDOW_MS = 10 * 60 * 1000;
export const MAX_MISSES = 30;                // wrong codes per network per window
export const MAX_ROOMS = 40;                 // new rooms per network per window
const MAX_SIGNAL = 24_000;                   // characters in a WebRTC offer or answer
const GAMES = ["jelly-fight"];

const sha256hex = (s) => createHash("sha256").update(s).digest("hex");
const newSecret = () => randomBytes(24).toString("base64url");

function sameString(a, b) {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x, y);
}

export function roomError(message, status, reason = "") {
  return Object.assign(new Error(message), { status, reason });
}

function newCode() {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

export function cleanCode(value) {
  const code = String(value ?? "").trim().toUpperCase();
  return code.length === CODE_LENGTH && [...code].every((c) => CODE_ALPHABET.includes(c)) ? code : "";
}

function cleanSignal(value) {
  if (typeof value !== "string" || !value || value.length > MAX_SIGNAL) {
    throw roomError("That connection request can't be used.", 400);
  }
  return value;
}

const noRoom = () => roomError("No game found with that code.", 404, "not_found");

// store.update(kind, id, fn) runs fn(current or null) in a transaction. fn
// returns { data } to write, { remove: true } to delete, or {} to leave it
// alone, plus anything else, which update() hands back.
export function onlineRooms(store, { now = Date.now, makeCode = newCode } = {}) {
  const alive = (room) => room && now() - room.seenMs < ROOM_TTL_MS;
  const guestAlive = (room) => room.guest && now() - room.guest.atMs < GUEST_TTL_MS;

  // Counts toward a network's limit. ip is already a keyed hash.
  async function count(ip, key, max) {
    if (!ip) return;
    const { over } = await store.update("ips", ip, (data) => {
      const fresh = data && now() - data.sinceMs < LIMIT_WINDOW_MS ? data : { sinceMs: now() };
      if ((fresh[key] || 0) >= max) return { over: true };
      return { data: { ...fresh, [key]: (fresh[key] || 0) + 1 } };
    });
    if (over) throw roomError("Too many tries. Please wait a few minutes.", 429, "slow_down");
  }

  async function overLimit(ip, key, max) {
    if (!ip) return false;
    const { over } = await store.update("ips", ip, (data) => (
      { over: Boolean(data && now() - data.sinceMs < LIMIT_WINDOW_MS && (data[key] || 0) >= max) }
    ));
    return over;
  }

  // Runs fn on the host's own room.
  async function asHost(code, secret, fn) {
    const id = cleanCode(code);
    if (!id) throw noRoom();
    const result = await store.update("rooms", id, (room) => {
      if (!alive(room) || !sameString(sha256hex(String(secret ?? "")), room.hostHash)) return { missing: true };
      return fn(room);
    });
    if (result.missing) throw noRoom();
    return result;
  }

  return {
    async create({ game, version }, ip) {
      if (!GAMES.includes(game)) throw roomError("Unknown game.", 400);
      await count(ip, "rooms", MAX_ROOMS);
      const secret = newSecret();
      for (let tries = 0; tries < 8; tries++) {
        const code = makeCode();
        const { taken } = await store.update("rooms", code, (room) => {
          if (alive(room)) return { taken: true };
          return {
            data: {
              game, version: Number(version) || 0, hostHash: sha256hex(secret),
              createdMs: now(), seenMs: now(), full: false, guest: null,
            },
          };
        });
        if (!taken) return { code, secret };
      }
      throw roomError("Couldn't make a Jelly Code. Please try again.", 503);
    },

    // The host's poll: is anyone waiting to join?
    async poll(code, secret) {
      const { guest } = await asHost(code, secret, (room) => {
        const waiting = !room.full && guestAlive(room) && !room.guest.answer ? room.guest : null;
        const out = { guest: waiting && { id: waiting.id, name: waiting.name, offer: waiting.offer } };
        return now() - room.seenMs > SEEN_EVERY_MS ? { ...out, data: { ...room, seenMs: now() } } : out;
      });
      return { guest: guest || null };
    },

    async answer(code, secret, { guest_id: guestId, answer }) {
      const signal = cleanSignal(answer);
      const { gone } = await asHost(code, secret, (room) => {
        if (!guestAlive(room) || room.guest.id !== guestId) return { gone: true };
        return { data: { ...room, seenMs: now(), guest: { ...room.guest, answer: signal } } };
      });
      if (gone) throw roomError("That player stopped waiting.", 409, "guest_gone");
      return { ok: true };
    },

    // full: true once a partner is connected, false when they have left or
    // never made it. Either way nobody is waiting to join any more.
    async setFull(code, secret, full) {
      await asHost(code, secret, (room) => ({ data: { ...room, seenMs: now(), full: full === true, guest: null } }));
      return { ok: true };
    },

    async close(code, secret) {
      await asHost(code, secret, () => ({ remove: true }));
      return { ok: true };
    },

    async join({ code, game, version, offer }, name, ip) {
      const signal = cleanSignal(offer);
      if (await overLimit(ip, "misses", MAX_MISSES)) {
        throw roomError("Too many tries. Please wait a few minutes.", 429, "slow_down");
      }
      const id = cleanCode(code);
      const secret = newSecret();
      const guestId = randomBytes(9).toString("base64url");
      const result = !id ? { missing: true } : await store.update("rooms", id, (room) => {
        if (!alive(room) || room.game !== game) return { missing: true };
        if (room.version !== (Number(version) || 0)) return { mismatch: true };
        if (room.full || guestAlive(room)) return { full: true };
        const guest = { id: guestId, secretHash: sha256hex(secret), name, offer: signal, answer: null, atMs: now() };
        return { data: { ...room, guest } };
      });
      if (result.missing) {
        await count(ip, "misses", MAX_MISSES);
        throw noRoom();
      }
      if (result.mismatch) throw roomError("The host is playing a different version of the game.", 409, "version");
      if (result.full) throw roomError("The host already has a co-op partner.", 409, "full");
      return { guest_id: guestId, secret };
    },

    // The guest's poll: has the host answered?
    async joinStatus(code, guestId, secret) {
      const id = cleanCode(code);
      if (!id) throw noRoom();
      const result = await store.update("rooms", id, (room) => {
        if (!alive(room) || !guestAlive(room) || room.guest.id !== guestId
          || !sameString(sha256hex(String(secret ?? "")), room.guest.secretHash)) return { missing: true };
        return { answer: room.guest.answer };
      });
      if (result.missing) throw noRoom();
      return result.answer ? { status: "answered", answer: result.answer } : { status: "waiting" };
    },
  };
}
