// The newsletter's sign-up form, and the links in its emails. See
// netlify/lib/newsletter.mjs for how it works and the settings it needs. The
// checkbox on the account page goes through account-api.mjs instead.
//
//   POST /api/newsletter/subscribe { email }  → { ok: true }, and emails a link to confirm
//   GET  /api/newsletter/confirm?s=…&t=…      → page with a button that POSTs to the same address
//   GET  /api/newsletter/unsubscribe?s=…&t=…  → same; mail apps' own Unsubscribe buttons POST directly
//
// Opening a link never changes anything by itself, because mail scanners open
// every link in an email to check it.

import {
  cleanEmail, confirmSubscription, escapeHtml, missingConfig, openDb, requestConfirmation, SITE, unsubscribe,
} from "../lib/newsletter.mjs";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// Same look as the login pages in account-api.mjs.
function page(title, bodyHtml, status = 200) {
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} - Steel Fish Studios</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #3a6479;
         color: #f2f2f2; font: 18px/1.5 system-ui, sans-serif; padding: 16px; box-sizing: border-box; }
  main { background: #213440; border: 2px solid #59808f; border-radius: 12px; padding: 28px;
         max-width: 440px; width: 100%; text-align: center; box-sizing: border-box; }
  h1 { font-size: 26px; margin: 0 0 12px; }
  a { color: #8fd0de; }
  button { font: inherit; border: 0; border-radius: 8px; padding: 10px 22px; cursor: pointer;
           background: #f2f2f2; color: #213440; font-weight: 600; }
</style></head><body><main><h1>${escapeHtml(title)}</h1>${bodyHtml}</main></body></html>`, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
    },
  });
}

const HOME_LINK = `<p><a href="${SITE}/">Go to steelfishstudios.com</a></p>`;
const ASK = {
  confirm: ["Get our newsletter?", "We'll email you when we release a new game or post a new article.", "Yes, sign me up"],
  unsubscribe: ["Unsubscribe?", "You'll stop getting our newsletter, and we'll delete your address from the list.", "Unsubscribe"],
};

function askPage(action, params) {
  const [title, text, label] = ASK[action];
  const query = new URLSearchParams({ s: params.get("s") || "", t: params.get("t") || "" });
  return page(title, `<p>${text}</p>
    <form method="post" action="/api/newsletter/${action}?${escapeHtml(query)}"><button>${label}</button></form>`);
}

async function subscribe(req, context) {
  const missing = missingConfig();
  if (missing.length) {
    console.error(`Newsletter isn't configured (missing ${missing.join(", ")}).`);
    return json({ error: "The newsletter isn't open yet. Please check back soon." }, 503);
  }
  const body = await req.json().catch(() => null);
  const email = cleanEmail(body?.email);
  if (!email) return json({ error: "Please enter a valid email address." }, 400);
  // A field people can't see. Only bots fill it in, and they needn't know.
  if (body.website) return json({ ok: true });
  await requestConfirmation(await openDb(), email, { ip: context?.ip });
  return json({ ok: true });
}

async function confirm(id, token) {
  return await confirmSubscription(await openDb(), id, token)
    ? page("You're signed up!", `<p>You'll hear from us when there's a new game or article.</p>${HOME_LINK}`)
    : page("This link no longer works", `<p>It has expired or was already used. If you confirmed before, you're all set. Otherwise, please sign up again.</p>${HOME_LINK}`, 410);
}

async function stop(id, token) {
  return await unsubscribe(await openDb(), id, token)
    ? page("You're unsubscribed", `<p>You won't get our newsletter any more.</p>${HOME_LINK}`)
    : page("This link isn't right", "<p>Please use the Unsubscribe link in our latest email, or write to info@steelfishstudios.llc and we'll take you off the list.</p>", 400);
}

export default async (req, context) => {
  const url = new URL(req.url);
  const action = url.pathname.replace(/^\/api\/newsletter\/?/, "").replace(/\/$/, "");
  const id = url.searchParams.get("s");
  const token = url.searchParams.get("t");
  const isPage = Object.hasOwn(ASK, action);
  try {
    if (req.method === "GET" && isPage) return askPage(action, url.searchParams);
    if (req.method === "POST" && action === "subscribe") return await subscribe(req, context);
    if (req.method === "POST" && action === "confirm") return await confirm(id, token);
    if (req.method === "POST" && action === "unsubscribe") return await stop(id, token);
    return json({ error: "Not found." }, 404);
  } catch (err) {
    // Errors with a status were written for the visitor; anything else is ours.
    const status = err.status || 500;
    const message = err.status ? err.message : "Something went wrong. Please try again.";
    if (!err.status) console.error(err);
    return isPage ? page("Sorry", `<p>${escapeHtml(message)}</p>`, status) : json({ error: message }, status);
  }
};

export const config = { path: "/api/newsletter/*" };
