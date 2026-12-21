// node --test test/online-rooms.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  GUEST_TTL_MS, MAX_MISSES, ROOM_TTL_MS, cleanCode, onlineRooms,
} from "../netlify/lib/online-rooms.mjs";

const GAME = { game: "jelly-fight", version: 1 };

function setup(options = {}) {
  const docs = new Map();
  const clock = { ms: 1_000_000 };
  const store = {
    async update(kind, id, fn) {
      const key = `${kind}/${id}`;
      const { data, remove, ...rest } = fn(docs.has(key) ? structuredClone(docs.get(key)) : null);
      if (remove) docs.delete(key);
      else if (data) docs.set(key, structuredClone(data));
      return rest;
    },
  };
  return { rooms: onlineRooms(store, { now: () => clock.ms, ...options }), docs, clock };
}

const fails = (promise, status, reason) => assert.rejects(promise, (err) => {
  assert.equal(err.status, status);
  if (reason) assert.equal(err.reason, reason);
  return true;
});

test("a guest joins with a code and gets the host's answer", async () => {
  const { rooms } = setup();
  const host = await rooms.create(GAME, "h");
  assert.equal(cleanCode(host.code.toLowerCase()), host.code);
  assert.deepEqual(await rooms.poll(host.code, host.secret), { guest: null });

  const guest = await rooms.join({ ...GAME, code: host.code.toLowerCase(), offer: "OFFER" }, "Ana", "g");
  assert.deepEqual(await rooms.joinStatus(host.code, guest.guest_id, guest.secret), { status: "waiting" });

  const { guest: waiting } = await rooms.poll(host.code, host.secret);
  assert.deepEqual(waiting, { id: guest.guest_id, name: "Ana", offer: "OFFER" });
  await rooms.answer(host.code, host.secret, { guest_id: waiting.id, answer: "ANSWER" });
  assert.deepEqual(await rooms.poll(host.code, host.secret), { guest: null });
  assert.deepEqual(await rooms.joinStatus(host.code, guest.guest_id, guest.secret), { status: "answered", answer: "ANSWER" });
});

test("a second guest is turned away until the first has left", async () => {
  const { rooms } = setup();
  const host = await rooms.create(GAME, "h");
  const join = () => rooms.join({ ...GAME, code: host.code, offer: "O" }, "", "g");
  await join();
  await fails(join(), 409, "full");
  await rooms.setFull(host.code, host.secret, true);
  await fails(join(), 409, "full");
  await rooms.setFull(host.code, host.secret, false);
  await join();
});

test("a guest who never connects gives up their place", async () => {
  const { rooms, clock } = setup();
  const host = await rooms.create(GAME, "h");
  const first = await rooms.join({ ...GAME, code: host.code, offer: "O" }, "", "g");
  clock.ms += GUEST_TTL_MS + 1;
  await rooms.join({ ...GAME, code: host.code, offer: "O" }, "", "g");
  await fails(rooms.answer(host.code, host.secret, { guest_id: first.guest_id, answer: "A" }), 409, "guest_gone");
});

test("wrong codes, versions and games are refused", async () => {
  const { rooms } = setup({ makeCode: () => "CCCCC" });
  const host = await rooms.create(GAME, "h");
  await fails(rooms.join({ ...GAME, code: "FFFFF", offer: "O" }, "", "g"), 404, "not_found");
  await fails(rooms.join({ ...GAME, code: "", offer: "O" }, "", "g"), 404, "not_found");
  await fails(rooms.join({ ...GAME, version: 2, code: host.code, offer: "O" }, "", "g"), 409, "version");
  await fails(rooms.join({ ...GAME, game: "other", code: host.code, offer: "O" }, "", "g"), 404);
  await fails(rooms.join({ ...GAME, code: host.code, offer: "x".repeat(30_000) }, "", "g"), 400);
  await fails(rooms.create({ game: "other" }, "h"), 400);
});

test("only the host and the guest can touch a room", async () => {
  const { rooms } = setup();
  const host = await rooms.create(GAME, "h");
  const guest = await rooms.join({ ...GAME, code: host.code, offer: "O" }, "", "g");
  for (const secret of ["", null, "nope", guest.secret]) {
    await fails(rooms.poll(host.code, secret), 404);
    await fails(rooms.close(host.code, secret), 404);
    await fails(rooms.setFull(host.code, secret, true), 404);
  }
  await fails(rooms.joinStatus(host.code, guest.guest_id, host.secret), 404);
});

test("rooms live while polled, and end when closed or abandoned", async () => {
  const { rooms, clock } = setup();
  const host = await rooms.create(GAME, "h");
  for (let i = 0; i < 10; i++) {
    clock.ms += ROOM_TTL_MS / 2;
    await rooms.poll(host.code, host.secret);
  }
  clock.ms += ROOM_TTL_MS + 1;
  await fails(rooms.poll(host.code, host.secret), 404);

  const second = await rooms.create(GAME, "h");
  await rooms.close(second.code, second.secret);
  await fails(rooms.join({ ...GAME, code: second.code, offer: "O" }, "", "g"), 404, "not_found");
});

test("a taken code is never handed out twice", async () => {
  const codes = ["CCCCC", "CCCCC", "FFFFF"];
  const { rooms } = setup({ makeCode: () => codes.shift() });
  assert.equal((await rooms.create(GAME, "h")).code, "CCCCC");
  assert.equal((await rooms.create(GAME, "h")).code, "FFFFF");
});

test("guessing codes is cut off, for that network only", async () => {
  const { rooms } = setup({ makeCode: () => "CCCCC" });
  const host = await rooms.create(GAME, "h");
  for (let i = 0; i < MAX_MISSES; i++) await fails(rooms.join({ ...GAME, code: "FFFFF", offer: "O" }, "", "bad"), 404);
  await fails(rooms.join({ ...GAME, code: host.code, offer: "O" }, "", "bad"), 429, "slow_down");
  await rooms.join({ ...GAME, code: host.code, offer: "O" }, "", "good");
});
