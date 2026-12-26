// The newsletter: who gets it, and the emails themselves.
//
// Used by newsletter-api.mjs (the sign-up form, confirm and unsubscribe links),
// account-api.mjs (the checkbox on the account page) and newsletter-send.mjs
// (notices new articles and games, and emails them out).
//
// An address only gets the newsletter once its owner has agreed to it:
//   - Typed into a form: they get an email with a link to confirm first.
//   - Ticked on an account with a Google login: right away, since Google has
//     already checked the address is theirs.
// Unsubscribing deletes the address.
//
// Firestore, under the same mail server user as the rest (see firestore.rules):
//   newsletter_subscribers/<sha256(email)>  { email, status: "pending" | "active", token, confirm?, … }
//   newsletter_ips/<keyed hash of the IP>   { day, count }
//   newsletter_state/main                   { seenArticles, seenGames, issue }  (newsletter-send.mjs)
// Accounts keep newsletterId (their subscriber document) and, while waiting
// for a confirmation, newsletterPending { email, sentMs }.
//
// Required environment variables (Netlify → Site configuration → Environment variables):
//   RESEND_API_KEY      From resend.com → API Keys ("Sending access" is enough).
//                       Mark it as a secret. The domain in NEWSLETTER_FROM must
//                       be verified under resend.com → Domains.
//   NEWSLETTER_FROM     e.g. Steel Fish Studios <news@steelfishstudios.com>
//   NEWSLETTER_ADDRESS  The studio's postal address (a PO box is fine), shown
//                       at the bottom of every newsletter. US law requires one.
//   MAIL_SERVER_EMAIL, MAIL_SERVER_PASSWORD  Shared with mail-api.mjs.
// Optional:
//   NEWSLETTER_REPLY_TO      Where replies go (default info@steelfishstudios.llc).
//   NEWSLETTER_SIGNUP_LIMIT  Confirmation emails per IP address per UTC day (default 10).

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { initializeApp } from "firebase/app";
import { getAuth, signInWithEmailAndPassword } from "firebase/auth";
import { deleteDoc, deleteField, doc, getDoc, getFirestore, runTransaction, updateDoc } from "firebase/firestore";

// Same public web config as news-article.js.
const firebaseConfig = {
  apiKey: "AIzaSyCM7alZkeWOEsNnp5fmza4t_dYdEz2H77M",
  authDomain: "steel-fish-studios.firebaseapp.com",
  projectId: "steel-fish-studios",
  storageBucket: "steel-fish-studios.firebasestorage.app",
  messagingSenderId: "655779279882",
  appId: "1:655779279882:web:587ad0f2ccb8c5ecefdbf3"
};

export const SITE = "https://steelfishstudios.com";
export const SUBSCRIBERS = "newsletter_subscribers";
export const STATE = "newsletter_state";
const IPS = "newsletter_ips";
const ACCOUNTS = "accounts"; // owned by account-api.mjs

export const CONFIRM_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RESEND_WAIT_MS = 10 * 60 * 1000; // between confirmation emails to one address
const SIGNUP_LIMIT = Math.max(1, parseInt(process.env.NEWSLETTER_SIGNUP_LIMIT, 10) || 10);

export function missingConfig() {
  return ["RESEND_API_KEY", "NEWSLETTER_FROM", "NEWSLETTER_ADDRESS", "MAIL_SERVER_EMAIL", "MAIL_SERVER_PASSWORD"]
    .filter((k) => !process.env[k]);
}

// Signs in as the mail server user and returns the database. account-api.mjs
// passes its own database to the functions below instead.
let connection = null;
let signingIn = null;
export async function openDb() {
  if (!connection) {
    const app = initializeApp(firebaseConfig, "newsletter");
    connection = { auth: getAuth(app), db: getFirestore(app) };
  }
  if (!connection.auth.currentUser) {
    signingIn ??= signInWithEmailAndPassword(
      connection.auth, process.env.MAIL_SERVER_EMAIL, process.env.MAIL_SERVER_PASSWORD,
    ).finally(() => { signingIn = null; });
    await signingIn;
  }
  return connection.db;
}

// ---- Helpers ----

const httpError = (message, status) => Object.assign(new Error(message), { status });
const sha256hex = (s) => createHash("sha256").update(s).digest("hex");
const newToken = () => randomBytes(24).toString("base64url");

function sameString(a, b) {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x, y);
}

export const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Returns the address in lower case, or "" if it can't be one.
export function cleanEmail(value) {
  const email = String(value ?? "").trim().toLowerCase();
  if (email.length > 254) return "";
  return /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(email)
    ? email : "";
}

const subscriberRef = (db, email) => doc(db, SUBSCRIBERS, sha256hex(email));
const isSubscriberId = (id) => /^[0-9a-f]{64}$/.test(String(id ?? ""));
const emailLink = (action, id, token) => `${SITE}/api/newsletter/${action}?s=${id}&t=${token}`;

// ---- Subscribing ----

// Stops one person from having us email lots of strangers. The IP itself is
// never stored.
async function checkSignupLimit(db, ip) {
  if (!ip) return;
  const key = createHmac("sha256", process.env.MAIL_SERVER_PASSWORD).update(`newsletter-ip:${ip}`).digest("hex");
  const ref = doc(db, IPS, key);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    const today = new Date().toISOString().slice(0, 10);
    const count = snap.exists() && snap.get("day") === today ? snap.get("count") || 0 : 0;
    if (count >= SIGNUP_LIMIT) {
      throw httpError("Too many sign-ups from this network today. Please try again tomorrow.", 429);
    }
    tx.set(ref, { day: today, count: count + 1 });
  });
}

// Emails a confirmation link to an address someone typed in. The caller isn't
// told whether the address was already subscribed, so the form can't be used to
// look people up. accountId is the account whose checkbox the address should
// be tied to once confirmed, or null.
export async function requestConfirmation(db, email, { accountId = null, ip = "" } = {}) {
  await checkSignupLimit(db, ip);
  const ref = subscriberRef(db, email);
  const token = newToken();
  const send = await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    const now = Date.now();
    const confirm = { hash: sha256hex(token), accountId, createdMs: now, sentMs: 0 };
    if (!snap.exists()) {
      tx.set(ref, { email, status: "pending", token: newToken(), createdMs: now, pendingMs: now, confirm });
      return true;
    }
    // Already subscribed: only an account still has to prove the address is theirs.
    const active = snap.get("status") === "active";
    if (active && !accountId) return false;
    const last = snap.get("confirm");
    if (last?.accountId === accountId && now - (last?.sentMs || 0) < RESEND_WAIT_MS) return false;
    tx.update(ref, { confirm, ...(active ? {} : { pendingMs: now }) });
    return true;
  });
  if (!send) return;

  const res = await sendEmails([confirmationEmail(email, emailLink("confirm", ref.id, token))]);
  if (!res.ok) {
    console.error("Newsletter confirmation failed", res.status, res.error);
    throw httpError("We couldn't send the confirmation email right now. Please try again later.", 503);
  }
  await updateDoc(ref, { "confirm.sentMs": Date.now() });
}

// The button behind the confirmation link. Returns false if the link is old or
// already used.
export async function confirmSubscription(db, id, token) {
  if (!isSubscriberId(id) || !token) return false;
  const ref = doc(db, SUBSCRIBERS, id);
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    const confirm = snap.exists() ? snap.get("confirm") : null;
    if (!confirm || Date.now() - confirm.createdMs > CONFIRM_TTL_MS) return false;
    if (!sameString(sha256hex(token), confirm.hash)) return false;
    const accountRef = confirm.accountId ? doc(db, ACCOUNTS, confirm.accountId) : null;
    const account = accountRef ? await tx.get(accountRef) : null;
    tx.update(ref, { status: "active", confirmedMs: Date.now(), confirm: deleteField(), pendingMs: deleteField() });
    if (account?.exists()) tx.update(accountRef, { newsletterId: id, newsletterPending: deleteField() });
    return true;
  });
}

// Returns false if the link isn't a real one. An address that's already gone
// counts as unsubscribed.
export async function unsubscribe(db, id, token) {
  if (!isSubscriberId(id) || !token) return false;
  const snap = await getDoc(doc(db, SUBSCRIBERS, id));
  if (!snap.exists()) return true;
  if (!sameString(token, snap.get("token"))) return false;
  await deleteDoc(snap.ref);
  return true;
}

// ---- The account page's checkbox ----
// account is what account-api.mjs's authenticate() returns.

const googleEmail = (account) => cleanEmail(account.data.google?.email);

// The active subscriptions belonging to an account: the one its checkbox made,
// and its Google address if that was signed up with the form.
export async function accountSubscriptions(db, account) {
  const google = googleEmail(account);
  const ids = new Set([account.data.newsletterId, google && sha256hex(google)].filter(isSubscriberId));
  const snaps = await Promise.all([...ids].map((id) => getDoc(doc(db, SUBSCRIBERS, id))));
  return snaps.filter((s) => s.exists() && s.get("status") === "active");
}

// Returns { subscribed, email, pending_email, login_email }.
export async function accountNewsletter(db, account) {
  const [subscription] = await accountSubscriptions(db, account);
  const pending = account.data.newsletterPending;
  const waiting = !subscription && pending && Date.now() - pending.sentMs < CONFIRM_TTL_MS;
  return {
    subscribed: !!subscription,
    email: subscription?.get("email") || "",
    pending_email: waiting ? pending.email : "",
    login_email: googleEmail(account),
  };
}

// Without an email, uses the account's Google address.
export async function setAccountNewsletter(db, account, { subscribed, email: typed }, ip) {
  if (subscribed) {
    const google = googleEmail(account);
    const email = typed ? cleanEmail(typed) : google;
    if (!email) throw httpError("Please enter a valid email address.", 400);
    if (email === google) {
      const ref = subscriberRef(db, email);
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(ref);
        const now = Date.now();
        tx.set(ref, {
          email, status: "active",
          token: snap.exists() ? snap.get("token") : newToken(),
          createdMs: snap.exists() ? snap.get("createdMs") : now,
          confirmedMs: now,
        });
        tx.update(account.ref, { newsletterId: ref.id, newsletterPending: deleteField() });
      });
    } else {
      await requestConfirmation(db, email, { accountId: account.id, ip });
      await updateDoc(account.ref, { newsletterPending: { email, sentMs: Date.now() } });
    }
  } else {
    for (const s of await accountSubscriptions(db, account)) await deleteDoc(s.ref);
    // Cancel a confirmation that's still on its way, so its link stops working.
    const pending = account.data.newsletterPending;
    if (pending) {
      const snap = await getDoc(subscriberRef(db, pending.email));
      if (snap.exists() && snap.get("confirm")?.accountId === account.id) {
        if (snap.get("status") === "pending") await deleteDoc(snap.ref);
        else await updateDoc(snap.ref, { confirm: deleteField() });
      }
    }
    await updateDoc(account.ref, { newsletterId: deleteField(), newsletterPending: deleteField() });
  }
  const fresh = await getDoc(account.ref);
  return accountNewsletter(db, { ...account, data: fresh.data() });
}

// ---- Sending ----

// Sends up to 100 emails in one request; they all go out or none do. Returns
// { ok, status, error }. Sending the same emails again within a day does
// nothing, so a run that died halfway can safely repeat itself.
export async function sendEmails(emails) {
  const body = JSON.stringify(emails);
  try {
    const res = await fetch("https://api.resend.com/emails/batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
        "Idempotency-Key": sha256hex(body),
      },
      body,
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) return { ok: true, status: res.status, error: "" };
    return { ok: false, status: res.status, error: (await res.text()).slice(0, 300) };
  } catch (err) {
    return { ok: false, status: 0, error: String(err?.message || err) };
  }
}

// ---- The emails ----

const common = () => ({
  from: process.env.NEWSLETTER_FROM,
  reply_to: process.env.NEWSLETTER_REPLY_TO || "info@steelfishstudios.llc",
});

// Mail apps ignore most modern CSS, hence the table and inline styles.
function layout(bodyHtml, footerHtml) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:0;background:#e9eef2;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#e9eef2;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;font-family:Arial,Helvetica,sans-serif;color:#2C3539;">
<tr><td style="background:#2C3539;padding:20px 28px;color:#F8F8F8;font-size:20px;font-weight:bold;letter-spacing:2px;">STEEL FISH STUDIOS</td></tr>
<tr><td style="padding:28px;font-size:16px;line-height:1.5;">${bodyHtml}</td></tr>
<tr><td style="padding:18px 28px;border-top:1px solid #dde3e8;font-size:13px;line-height:1.5;color:#45545c;">${footerHtml}</td></tr>
</table></td></tr></table></body></html>`;
}

const button = (url, label) =>
  `<a href="${escapeHtml(url)}" style="display:inline-block;background:#2C3539;color:#F8F8F8;text-decoration:none;font-weight:bold;padding:10px 18px;border-radius:6px;">${escapeHtml(label)}</a>`;

function confirmationEmail(email, url) {
  const address = process.env.NEWSLETTER_ADDRESS;
  return {
    ...common(),
    to: [email],
    subject: "Confirm your Steel Fish Studios newsletter sign-up",
    html: layout(
      `<p style="margin:0 0 18px;">Someone, hopefully you, asked for our newsletter at this address. Confirm it and we'll email you when we release a new game or post a new article.</p>
<p style="margin:0 0 18px;">${button(url, "Confirm my email")}</p>
<p style="margin:0;">The link works for 7 days. If this wasn't you, ignore this email and you won't get the newsletter.</p>`,
      `Steel Fish Studios &middot; ${escapeHtml(address)}`,
    ),
    text: `Someone, hopefully you, asked for the Steel Fish Studios newsletter at this address. Confirm it and we'll email you when we release a new game or post a new article:

${url}

The link works for 7 days. If this wasn't you, ignore this email and you won't get the newsletter.

Steel Fish Studios, ${address}
`,
  };
}

// issue is { games, articles }, each a list of { title, text, image, url }.
// Returns a function that makes the email for one subscriber.
export function newsletterEmail({ games, articles }) {
  const address = process.env.NEWSLETTER_ADDRESS;
  const count = games.length + articles.length;
  const first = games.length ? `New game: ${games[0].title}` : articles[0].title;
  const subject = count === 1 ? first : `${first} + ${count - 1} more from Steel Fish Studios`;

  const itemHtml = (item, label) => `<div style="margin:0 0 28px;">
${item.image ? `<a href="${escapeHtml(item.url)}"><img src="${escapeHtml(item.image)}" alt="" width="544" style="display:block;width:100%;max-width:544px;height:auto;border:0;margin:0 0 12px;"></a>` : ""}
<h3 style="margin:0 0 6px;font-size:19px;">${escapeHtml(item.title)}</h3>
<p style="margin:0 0 12px;">${escapeHtml(item.text)}</p>
${button(item.url, label)}
</div>`;
  const section = (heading, items, label) => (items.length
    ? `<h2 style="margin:0 0 14px;font-size:22px;color:#56806F;">${heading}</h2>${items.map((i) => itemHtml(i, label)).join("")}`
    : "");
  const sectionText = (heading, items) => (items.length
    ? `${heading.toUpperCase()}\n\n${items.map((i) => `${i.title}\n${i.text}\n${i.url}\n`).join("\n")}\n`
    : "");

  const gamesHeading = games.length === 1 ? "New game" : "New games";
  const bodyHtml = section(gamesHeading, games, "Play now") + section("Latest news", articles, "Read more");
  const bodyText = sectionText(gamesHeading, games) + sectionText("Latest news", articles);
  const why = "You're getting this because you signed up for the Steel Fish Studios newsletter.";

  return ({ id, email, token }) => {
    const url = emailLink("unsubscribe", id, token);
    return {
      ...common(),
      to: [email],
      subject,
      // Makes mail apps show their own Unsubscribe button.
      headers: { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      html: layout(bodyHtml,
        `${why} <a href="${escapeHtml(url)}" style="color:#45545c;">Unsubscribe</a><br>Steel Fish Studios &middot; ${escapeHtml(address)}`),
      text: `${bodyText}--\n${why}\nUnsubscribe: ${url}\nSteel Fish Studios, ${address}\n`,
    };
  };
}
