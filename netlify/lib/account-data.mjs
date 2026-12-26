// "Download my data" and "Delete my account" on the account page.
//
// When something new is stored about players, add it to both functions here,
// and to privacy-policy.html.
//
// Not covered, because nothing links them to an account: comments on articles,
// and the hashed IP counters (gone within two days, see retention.mjs).
//
// account is what account-api.mjs's authenticate() returns.

import {
  collection, doc, documentId, getDoc, getDocs, query, where, writeBatch,
} from "firebase/firestore";
import { accountNewsletter, accountSubscriptions, setAccountNewsletter } from "./newsletter.mjs";

const BATCH = 400; // Firestore allows 500 writes at once

const date = (ms) => (ms ? new Date(ms).toISOString() : null);
const stampDate = (stamp) => (stamp ? stamp.toDate().toISOString() : null);

const findDocs = async (db, name, field, value) =>
  (await getDocs(query(collection(db, name), where(field, "==", value)))).docs;

async function deleteRefs(db, refs) {
  for (let i = 0; i < refs.length; i += BATCH) {
    const batch = writeBatch(db);
    refs.slice(i, i + BATCH).forEach((ref) => batch.delete(ref));
    await batch.commit();
  }
}

// Saves are named after the account, or "<account id>__<game>".
async function saveDocs(db, accountId) {
  const snap = await getDocs(query(
    collection(db, "account_saves"),
    where(documentId(), ">=", accountId), where(documentId(), "<=", `${accountId}\uf8ff`),
  ));
  // Discord ids can begin with one another (discord_12, discord_123).
  return snap.docs.filter((d) => d.id === accountId || d.id.startsWith(`${accountId}__`));
}

async function scoreDocs(db, accountId, games) {
  const snaps = await Promise.all(games.map((g) => getDoc(doc(db, "leaderboards", g, "scores", accountId))));
  return snaps.map((snap, i) => ({ game: games[i], snap })).filter(({ snap }) => snap.exists());
}

// The mail player linked to the account, or null.
async function mailPlayer(db, account) {
  const id = account.data.mail?.playerId;
  if (!id) return null;
  const snap = await getDoc(doc(db, "mail_players", id));
  if (!snap.exists()) return null;
  const owner = snap.get("accountId");
  return !owner || owner === account.id ? snap : null;
}

const letterOut = (d) => ({
  subject: d.get("subject"), body: d.get("body"), sent: stampDate(d.get("sentAt")),
});

async function exportMail(db, account) {
  const player = await mailPlayer(db, account);
  if (!player) return null;
  const [received, sent, made, about] = await Promise.all([
    findDocs(db, "mail_letters", "to", player.id),
    findDocs(db, "mail_letters", "from", player.id),
    findDocs(db, "mail_reports", "reporterId", player.id),
    findDocs(db, "mail_reports", "senderId", player.id),
  ]);
  const data = player.data();
  return {
    player_id: player.id,
    friend_code: data.friendCode,
    display_name: data.displayName,
    created: stampDate(data.createdAt),
    letters_sent_on_last_day: { day: data.sentDay, count: data.sentToday },
    reports_made_on_last_day: { day: data.reportDay, count: data.reportsToday },
    times_reported: data.reportCount,
    blocked_player_ids: data.blocked || [],
    letters_waiting_for_you: received.map((d) => ({ from: d.get("fromName"), from_code: d.get("fromCode"), ...letterOut(d) })),
    letters_you_sent_not_picked_up_yet: sent.map(letterOut),
    reports_you_made: made.map((d) => ({ about_code: d.get("senderCode"), letters: d.get("letters") })),
    // Who reported them, and why, is the other player's information.
    your_letters_that_were_reported: about.flatMap((d) => (d.get("letters") || [])
      .map((l) => ({ subject: l.subject, body: l.body, reported: l.reportedAt }))),
  };
}

// Everything we store about the account, minus keys and tokens that open it.
export async function exportAccount(db, account, games) {
  const { data } = account;
  const [saves, scores, sessions, subscriptions, newsletter, mail] = await Promise.all([
    saveDocs(db, account.id),
    scoreDocs(db, account.id, games),
    findDocs(db, "account_sessions", "accountId", account.id),
    accountSubscriptions(db, account),
    accountNewsletter(db, account),
    exportMail(db, account),
  ]);
  return {
    about: "Everything Steel Fish Studios stores that is linked to your account. Comments on news articles "
      + "aren't linked to accounts; email info@steelfishstudios.llc about those. Saves can hold private "
      + "details such as your letters, so be careful who you share this file with.",
    exported: new Date().toISOString(),
    account: { id: account.id, created: date(data.createdMs), last_login: date(data.lastLoginMs) },
    logins: {
      google: data.google
        ? { id: data.google.sub, name: data.google.name, email: data.google.email, picture: data.google.picture } : null,
      discord: data.discordId
        ? { id: data.discordId, username: data.username, display_name: data.globalName, picture: data.avatarUrl } : null,
    },
    supporter: data.supporter
      ? { tier: data.supporter.tier, in_discord_server: data.supporter.inServer, checked: date(data.supporter.checkedMs) } : null,
    sessions: sessions.map((d) => ({
      where: d.get("kind") === "web" ? "website" : "game", created: date(d.get("createdMs")), last_used: date(d.get("lastUsedMs")),
    })),
    newsletter: {
      subscriptions: subscriptions.map((d) => ({
        email: d.get("email"), signed_up: date(d.get("createdMs")), confirmed: date(d.get("confirmedMs")),
      })),
      waiting_for_confirmation: newsletter.pending_email || null,
    },
    progress: data.progress || {},
    leaderboards: scores.map(({ game, snap }) => ({
      game, name: snap.get("name"), score: snap.get("score"), details: snap.get("details") || {}, updated: date(snap.get("updatedMs")),
    })),
    saves: saves.map((d) => ({
      game: d.id === account.id ? "crispy-the-cat" : d.id.slice(account.id.length + 2),
      updated: date(d.get("updatedMs")), revision: d.get("revision"), summary: d.get("summary") || {}, save: d.get("data"),
    })),
    player_mail: mail,
  };
}

// Deletes the account and everything linked to it. Reports about letters stay,
// as the privacy policy says, so that deleting an account can't hide abuse.
//
// The account itself and the session asking for this go last: if something
// fails halfway, the player is still logged in and can press the button again.
export async function deleteAccount(db, account, games) {
  // First, so a game still open elsewhere can't save anything new meanwhile.
  const sessions = await findDocs(db, "account_sessions", "accountId", account.id);
  await deleteRefs(db, sessions.map((d) => d.ref).filter((ref) => ref.id !== account.sessionRef.id));

  await setAccountNewsletter(db, account, { subscribed: false });

  const player = await mailPlayer(db, account);
  const letters = player ? (await Promise.all([
    findDocs(db, "mail_letters", "to", player.id), findDocs(db, "mail_letters", "from", player.id),
  ])).flat() : [];
  const [saves, scores, logins, identities] = await Promise.all([
    saveDocs(db, account.id),
    scoreDocs(db, account.id, games),
    findDocs(db, "account_logins", "accountId", account.id),
    findDocs(db, "account_identities", "accountId", account.id),
  ]);
  await deleteRefs(db, [...letters, ...saves, ...scores.map((s) => s.snap), ...logins].map((d) => d.ref));

  const last = writeBatch(db); // all or nothing
  if (player) {
    last.delete(player.ref);
    if (player.get("friendCode")) last.delete(doc(db, "mail_friend_codes", player.get("friendCode")));
  }
  identities.forEach((d) => last.delete(d.ref));
  last.delete(account.ref);
  last.delete(account.sessionRef);
  await last.commit();
}
