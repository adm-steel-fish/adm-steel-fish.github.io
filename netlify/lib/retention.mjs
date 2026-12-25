// How long we keep things. privacy-policy.html promises these times to players,
// so change both together. netlify/functions/cleanup.mjs does the deleting.

const DAY_MS = 24 * 60 * 60 * 1000;

export const LOGIN_TTL_MS = 15 * 60 * 1000;      // a login that was started but not finished
export const WEB_SESSION_MS = 60 * DAY_MS;       // website logins, counted from logging in
export const GAME_SESSION_MS = 365 * DAY_MS;     // game logins, counted from when last used
export const LETTER_TTL_MS = 365 * DAY_MS;       // letters nobody picked up
export const NEWSLETTER_PENDING_MS = 7 * DAY_MS; // same as CONFIRM_TTL_MS in newsletter.mjs
export const ONLINE_TTL_MS = DAY_MS;             // co-op rooms and their counters

// session is the data of an account_sessions document. Game sessions from
// before lastUsedMs existed count from when they were made.
export function sessionExpired(session, now = Date.now()) {
  return session.kind === "web"
    ? now - session.createdMs > WEB_SESSION_MS
    : now - (session.lastUsedMs || session.createdMs) > GAME_SESSION_MS;
}

// Noting every use would cost a write per request; once a day is plenty.
export function sessionNeedsTouch(session, now = Date.now()) {
  return session.kind !== "web" && now - (session.lastUsedMs || session.createdMs) > DAY_MS;
}
