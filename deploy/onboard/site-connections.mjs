// The connection numbers of one Azure site (pagefeather#2583). ONE copy: deploy/azure-mysql/site_db.py reads this text
// (Python cannot import .mjs), and onboard.mjs imports it, so the Hyperdrive limit and the MySQL user cap cannot drift.
// Keep each number in the form `export const NAME = <digits>;` on one line: site_db.py reads that form and refuses any other.
//
// SITE_CONNECTION_LIMIT is the Hyperdrive config's origin_connection_limit. Cloudflare allows 5 to 100 on Workers Paid and
// uses 60 when the field is not sent (API reference, configs create, read 2026-12-15). Approach A runs on Workers Paid
// only (deploy/lib/plan-check.sh refuses Free), so the Free range (5 to 20) does not apply.
// 60 is the Paid default, so a Paid config keeps the pool that #2549 w4 measured: 100 uncached clients, 0 errors, at most
// 64 connections open on the server.
//
// SITE_CONNECTION_HEADROOM is added to the limit to give the site user's MAX_USER_CONNECTIONS. The Hyperdrive limit is
// soft: Cloudflare says it may open more connections under load, and w4 read 64 open with a limit of 60. With a user cap
// equal to the limit, MySQL would refuse that overshoot, and a refusal is the c20 failure (#2549). So the cap is 70.
export const SITE_CONNECTION_LIMIT = 60;
export const SITE_CONNECTION_HEADROOM = 10;

// The user cap for a Hyperdrive limit. A whole number from 5 to 100 (the Paid range), else a throw.
export function siteUserCap(limit = SITE_CONNECTION_LIMIT) {
  if (!Number.isInteger(limit) || limit < 5 || limit > 100) throw new Error('the Hyperdrive connection limit must be a whole number from 5 to 100');
  return limit + SITE_CONNECTION_HEADROOM;
}
