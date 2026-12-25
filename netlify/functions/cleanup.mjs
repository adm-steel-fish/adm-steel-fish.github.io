// Once a day, deletes personal data we no longer need. How long each kind is
// kept is set in netlify/lib/retention.mjs and promised in privacy-policy.html.
//
// Newsletter addresses that were never confirmed are deleted by
// newsletter-send.mjs instead.
//
// Every query uses a single field, so Firestore needs no extra indexes.
// Needs MAIL_SERVER_EMAIL and MAIL_SERVER_PASSWORD, shared with mail-api.mjs.

import {
  collection, deleteField, doc, getDocs, limit, orderBy, query, runTransaction, startAfter, where, writeBatch,
} from "firebase/firestore";
import { openDb } from "../lib/newsletter.mjs";
import {
  LETTER_TTL_MS, LOGIN_TTL_MS, NEWSLETTER_PENDING_MS, ONLINE_TTL_MS, sessionExpired, WEB_SESSION_MS,
} from "../lib/retention.mjs";

const PAGE = 200;
const RUN_MS = 20_000; // Netlify stops scheduled functions after 30 seconds; the next run carries on

// Deletes every document whose field is below the limit.
async function deleteBelow(db, name, field, below, deadline) {
  let deleted = 0;
  while (Date.now() < deadline) {
    const old = await getDocs(query(collection(db, name), where(field, "<", below), limit(PAGE)));
    if (old.empty) break;
    const batch = writeBatch(db);
    old.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    deleted += old.size;
  }
  return deleted;
}

// Game sessions that are still in use can be older than the limit, so these
// are looked at one by one.
async function deleteSessions(db, now, deadline) {
  let deleted = 0;
  let last = null;
  while (Date.now() < deadline) {
    const old = await getDocs(query(
      collection(db, "account_sessions"), where("createdMs", "<", now - WEB_SESSION_MS), orderBy("createdMs"),
      ...(last ? [startAfter(last)] : []), limit(PAGE),
    ));
    if (old.empty) break;
    const expired = old.docs.filter((d) => sessionExpired(d.data(), now));
    if (expired.length) {
      const batch = writeBatch(db);
      expired.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      deleted += expired.length;
    }
    last = old.docs.at(-1);
  }
  return deleted;
}

// The copy of an unconfirmed newsletter address on a player's account.
async function forgetPendingEmails(db, now, deadline) {
  const before = now - NEWSLETTER_PENDING_MS;
  let cleared = 0;
  while (Date.now() < deadline) {
    const old = await getDocs(query(collection(db, "accounts"), where("newsletterPending.sentMs", "<", before), limit(PAGE)));
    if (old.empty) break;
    for (const d of old.docs) {
      if (Date.now() >= deadline) break;
      // Checked again, in case they asked for a new confirmation just now.
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(doc(db, "accounts", d.id));
        if (snap.get("newsletterPending")?.sentMs < before) tx.update(snap.ref, { newsletterPending: deleteField() });
      });
      cleared++;
    }
  }
  return cleared;
}

export async function cleanUp(db, now = Date.now()) {
  const deadline = Date.now() + RUN_MS;
  const today = new Date(now).toISOString().slice(0, 10);
  const jobs = {
    "unfinished logins": () => deleteBelow(db, "account_logins", "createdMs", now - LOGIN_TTL_MS, deadline),
    "mail IP counters": () => deleteBelow(db, "mail_register_ips", "day", today, deadline),
    "newsletter IP counters": () => deleteBelow(db, "newsletter_ips", "day", today, deadline),
    "online IP counters": () => deleteBelow(db, "online_ips", "sinceMs", now - ONLINE_TTL_MS, deadline),
    "online rooms": () => deleteBelow(db, "online_rooms", "seenMs", now - ONLINE_TTL_MS, deadline),
    "undelivered letters": () => deleteBelow(db, "mail_letters", "sentAt", new Date(now - LETTER_TTL_MS), deadline),
    "unconfirmed emails": () => forgetPendingEmails(db, now, deadline),
    "sessions": () => deleteSessions(db, now, deadline),
  };
  const results = {};
  // One failing job mustn't keep the others from running.
  await Promise.all(Object.entries(jobs).map(async ([name, job]) => {
    try {
      results[name] = await job();
    } catch (err) {
      console.error(`Cleanup: ${name} failed`, err);
      results[name] = "failed";
    }
  }));
  return results;
}

export default async () => {
  if (!process.env.MAIL_SERVER_EMAIL || !process.env.MAIL_SERVER_PASSWORD) {
    console.error("Cleanup isn't configured (missing MAIL_SERVER_EMAIL or MAIL_SERVER_PASSWORD).");
    return;
  }
  console.log("Cleanup:", JSON.stringify(await cleanUp(await openDb())));
};

export const config = { schedule: "@daily" };
