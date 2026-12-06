// Token login for the dashboard. The browser never stores the token itself: a successful
// login sets an HttpOnly cookie holding a value derived from it, so changing the token
// signs every browser out.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const COOKIE_NAME = "akt_dash";
export const TOKEN_HEADER = "x-dashboard-token";

const digest = (value) => createHash("sha256").update(String(value)).digest();

/** Constant-time comparison of two strings of any length. */
export function safeEqual(a, b) {
  return timingSafeEqual(digest(a), digest(b));
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

export function createAuth({ token, now = Date.now, maxFailures = 10, windowMs = 60_000, maxAgeSec = 30 * 86_400 }) {
  const session = createHmac("sha256", token).update("akt-dashboard-session-v1").digest("base64url");
  let failures = [];

  const recentFailures = () => {
    failures = failures.filter((at) => now() - at < windowMs);
    return failures;
  };

  return {
    /** True when the request carries the session cookie or the token header. */
    isAuthorized(req) {
      const header = req.headers[TOKEN_HEADER];
      if (typeof header === "string" && header !== "" && safeEqual(header, token)) return true;
      const cookie = parseCookies(req.headers.cookie)[COOKIE_NAME];
      return typeof cookie === "string" && cookie !== "" && safeEqual(cookie, session);
    },

    /** Check a token typed into the login form. Too many wrong attempts lock the form for a minute. */
    login(candidate) {
      const recent = recentFailures();
      if (recent.length >= maxFailures) {
        return { ok: false, limited: true, retryAfterSec: Math.ceil((windowMs - (now() - recent[0])) / 1000) };
      }
      if (typeof candidate === "string" && candidate !== "" && safeEqual(candidate, token)) return { ok: true };
      failures.push(now());
      return { ok: false, limited: false };
    },

    sessionCookie({ secure }) {
      return `${COOKIE_NAME}=${session}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
    },

    clearCookie({ secure }) {
      return `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
    },
  };
}
