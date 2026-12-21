// Sends the newsletter by itself. Once a day it looks at the live site, and if
// there are articles or games it hasn't seen before, emails them to everyone
// subscribed, all in one email. On days with nothing new, nothing is sent.
//
// Netlify runs this every hour. New things are only looked for at SEND_HOUR;
// the other runs finish a newsletter that didn't all fit in one run, or ran
// into the email service's daily limit (100 emails a day on Resend's free plan).
//
// The very first run only notes what was on the site when the newsletter
// opened, so the back catalogue isn't emailed out. Editing an old article or updating a game
// doesn't send anything; only new ones do.
//
// New games are found from their cards in games.html, and articles from
// news-data.js, so publishing either is all it takes.
//
// See netlify/lib/newsletter.mjs for the settings it needs.

import {
  collection, deleteDoc, doc, documentId, getDoc, getDocs, limit, orderBy, query, setDoc, startAfter,
  updateDoc, where,
} from "firebase/firestore";
import {
  CONFIRM_TTL_MS, missingConfig, newsletterEmail, openDb, sendEmails, SITE, STATE, SUBSCRIBERS,
} from "../lib/newsletter.mjs";

const LAST_OLD_ARTICLE = 45; // the newest article when the newsletter opened
const SEND_HOUR = 17;  // UTC: 1 pm in Florida in summer, noon in winter
const BATCH = 20;      // small, so the last of a daily limit still gets used
const RUN_MS = 18_000; // Netlify stops scheduled functions after 30 seconds

// ---- What's on the site ----

const ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
};

// The site's texts may contain HTML; the emails add their own.
function plainText(html) {
  return String(html ?? "").replace(/<[^>]*>/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&([a-z]+);/g, (all, name) => ENTITIES[name] ?? all)
    .replace(/\s+/g, " ").trim();
}

// Mail apps only load pictures from the web, not ones embedded in the article.
function imageUrl(src) {
  if (!src) return "";
  try {
    const url = new URL(src, `${SITE}/`);
    return url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

function parseArticles(js) {
  const articles = new Function(`${js}\nreturn NEWS_ARTICLES;`)();
  return articles.map((a) => ({
    id: a.id, title: plainText(a.title), text: plainText(a.summary), image: imageUrl(a.thumbnail),
    url: `${SITE}/news-article.html?id=${a.id}`,
  })).sort((a, b) => b.id - a.id);
}

// Netlify rewrites links when it publishes the site, e.g. href="./games/x/index.html"
// becomes href='/games/x/', so this has to read both.
function parseGames(html) {
  const games = [];
  for (const [, card] of html.matchAll(/<article class="game-card">([\s\S]*?)<\/article>/g)) {
    const slug = card.match(/<a\b[^>]*\bhref=["'](?:\.?\/)?games\/([^/"']+)/)?.[1];
    const title = plainText(card.match(/<h2>([\s\S]*?)<\/h2>/)?.[1]);
    if (!slug || !title) continue;
    games.push({
      id: slug, title, text: plainText(card.match(/<p>([\s\S]*?)<\/p>/)?.[1]),
      image: imageUrl(card.match(/<img\b[^>]*\bsrc=["']([^"']*)["']/)?.[1]), url: `${SITE}/games/${slug}/`,
    });
  }
  return games;
}

async function fetchText(path) {
  const res = await fetch(`${SITE}/${path}`, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.text();
}

// Compares the site with what was seen before. Returns the new issue to send,
// or null. state is null on the first run.
async function findNews(stateRef, state) {
  const [js, html] = await Promise.all([fetchText("news-data.js"), fetchText("games.html")]);
  const articles = parseArticles(js);
  const games = parseGames(html);
  // Finding none means the page layout changed, not that everything is gone.
  if (!articles.length || !games.length) throw new Error("Couldn't find the articles or games on the site.");

  const seenArticles = state ? state.seenArticles : articles.map((a) => a.id).filter((id) => id <= LAST_OLD_ARTICLE);
  const seenGames = state ? state.seenGames : games.map((g) => g.id);
  const newArticles = articles.filter((a) => !seenArticles.includes(a.id));
  const newGames = games.filter((g) => !seenGames.includes(g.id));
  if (!state) console.log(`Newsletter: first run, noted ${seenArticles.length} articles and ${seenGames.length} games.`);
  const anyNew = newArticles.length || newGames.length;
  if (state && !anyNew) return null;

  const issue = anyNew ? { articles: newArticles, games: newGames, createdMs: Date.now(), cursor: "", sent: 0 } : null;
  await setDoc(stateRef, {
    seenArticles: [...seenArticles, ...newArticles.map((a) => a.id)],
    seenGames: [...seenGames, ...newGames.map((g) => g.id)],
    issue,
  });
  return issue;
}

// ---- Sending ----

// Goes through the subscribers in order of document id, saving how far it got,
// so the next run carries on from there.
async function sendIssue(db, stateRef, issue, deadline) {
  const makeEmail = newsletterEmail(issue);
  let { cursor, sent } = issue;
  let size = BATCH;
  let oneByOne = 0; // how many more to send alone, to find a bad address
  let refused = 0;

  while (Date.now() < deadline) {
    const snap = await getDocs(query(
      collection(db, SUBSCRIBERS), where("status", "==", "active"), orderBy(documentId()),
      ...(cursor ? [startAfter(cursor)] : []), limit(size),
    ));
    if (snap.empty) {
      // Refused for everyone: the fault is in our settings or the email, not
      // the addresses. Keep it, so it goes out once that's fixed.
      if (refused && !sent) return;
      await updateDoc(stateRef, { issue: null });
      console.log(`Newsletter: done, sent to ${sent}.`);
      return;
    }

    const res = await sendEmails(
      snap.docs.map((d) => makeEmail({ id: d.id, email: d.get("email"), token: d.get("token") })),
    );
    if (res.ok) {
      sent += snap.docs.length;
    } else if (res.status !== 400 && res.status !== 422) {
      // Usually the daily limit. The next run tries again from here.
      console.error("Newsletter: paused until the next run", res.status, res.error);
      return;
    } else if (snap.docs.length > 1) {
      // One bad address sinks the whole batch.
      oneByOne = snap.docs.length;
      size = 1;
      continue;
    } else {
      refused++;
      console.error(`Newsletter: skipped subscriber ${snap.docs[0].id}`, res.status, res.error);
    }

    cursor = snap.docs.at(-1).id;
    if (sent) await updateDoc(stateRef, { "issue.cursor": cursor, "issue.sent": sent });
    if (size === 1 && --oneByOne <= 0) size = BATCH;
  }
}

// Forgets addresses that were typed in but never confirmed.
async function deleteUnconfirmed(db) {
  const old = await getDocs(query(
    collection(db, SUBSCRIBERS), where("pendingMs", "<", Date.now() - CONFIRM_TTL_MS), limit(100),
  ));
  await Promise.all(old.docs.map((d) => deleteDoc(d.ref)));
}

export default async () => {
  const deadline = Date.now() + RUN_MS;
  const missing = missingConfig();
  if (missing.length) {
    console.error(`Newsletter isn't configured (missing ${missing.join(", ")}).`);
    return;
  }
  const db = await openDb();
  const stateRef = doc(db, STATE, "main");
  const snap = await getDoc(stateRef);
  const state = snap.exists() ? snap.data() : null;

  let issue = state?.issue || null;
  if (!issue && (!state || new Date().getUTCHours() === SEND_HOUR)) {
    await deleteUnconfirmed(db);
    issue = await findNews(stateRef, state);
  }
  if (issue) await sendIssue(db, stateRef, issue, deadline);
};

export const config = { schedule: "@hourly" };
