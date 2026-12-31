/**
 * Attempt limits for the customer-facing verify-order endpoint.
 *
 * Counters live in their own D1 database (RATE_LIMIT_DB). Each attempt is
 * counted in one atomic statement BEFORE anything is checked, so parallel
 * guesses cannot slip past a limit. Client IPs and Sales IDs are stored only
 * as keyed hashes.
 */
const MINUTE = 60;
const HOUR = 60 * MINUTE;
const STRIKE_MEMORY_SECONDS = 24 * HOUR;
const KEEP_SECONDS = 2 * 24 * HOUR;

export const LIMITS = {
  // Every request from one connection, successful or not.
  ipRequests: { max: 40, window: 10 * MINUTE, cooldowns: [10 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR] },
  // Failed attempts from one connection, across all Sales IDs. Mobile networks
  // share IPs between customers, so this is not set to just a handful.
  ipFailures: { max: 12, window: HOUR, cooldowns: [15 * MINUTE, HOUR, 6 * HOUR, 24 * HOUR] },
  // Failed attempts on one Sales ID, from anywhere. Capped at one hour because
  // a stranger can trigger it; the Customer ID itself is too long to guess.
  orderFailures: { max: 6, window: HOUR, cooldowns: [5 * MINUTE, 15 * MINUTE, HOUR, HOUR] }
};

// All expressions on the right-hand side read the row as it was before this
// attempt. An attempt during a cooldown changes nothing.
const COUNT_ATTEMPT = `
  INSERT INTO verify_attempts (bucket, attempts, window_start, strikes, blocked_until, updated_at)
  VALUES (?1, 1, ?2, 0, 0, ?2)
  ON CONFLICT (bucket) DO UPDATE SET
    attempts = CASE
      WHEN blocked_until > ?2 THEN attempts
      WHEN window_start <= ?2 - ?3 THEN 1
      WHEN attempts >= ?4 THEN 0
      ELSE attempts + 1 END,
    window_start = CASE
      WHEN blocked_until > ?2 THEN window_start
      WHEN window_start <= ?2 - ?3 OR attempts >= ?4 THEN ?2
      ELSE window_start END,
    strikes = CASE
      WHEN blocked_until > ?2 THEN strikes
      WHEN window_start > ?2 - ?3 AND attempts >= ?4
        THEN CASE WHEN blocked_until <= ?2 - ?9 THEN 1 ELSE strikes + 1 END
      ELSE strikes END,
    blocked_until = CASE
      WHEN blocked_until > ?2 THEN blocked_until
      WHEN window_start > ?2 - ?3 AND attempts >= ?4
        THEN ?2 + CASE CASE WHEN blocked_until <= ?2 - ?9 THEN 0 ELSE strikes END
          WHEN 0 THEN ?5 WHEN 1 THEN ?6 WHEN 2 THEN ?7 ELSE ?8 END
      ELSE blocked_until END,
    updated_at = ?2
  RETURNING blocked_until`;

async function bucketName(secret, kind, value) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(`verify-order-limits:${secret}`),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${kind}:${value}`));
  const hex = [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${kind}:${hex.slice(0, 40)}`;
}

/** One IPv6 customer usually controls a whole /64, so count that as one. */
export function clientNetwork(ip) {
  const value = String(ip || "").trim().toLowerCase();
  if (!value) return "unknown";
  if (!value.includes(":") || value.includes(".")) return value;
  const [head, tail] = value.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = value.includes("::") ? Array(Math.max(0, 8 - left.length - right.length)).fill("0") : [];
  return [...left, ...zeros, ...right].slice(0, 4).map((part) => part.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

export async function createAttemptLimits({ db, secret, ip, now = Math.floor(Date.now() / 1000) }) {
  const network = clientNetwork(ip);
  const ipRequests = await bucketName(secret, "ipRequests", network);
  const ipFailures = await bucketName(secret, "ipFailures", network);
  let orderFailures = null;

  /** Count one attempt. Returns seconds left to wait, or 0 when allowed. */
  async function count(kind, bucket) {
    const { max, window, cooldowns } = LIMITS[kind];
    const row = await db.prepare(COUNT_ATTEMPT)
      .bind(bucket, now, window, max, ...cooldowns, STRIKE_MEMORY_SECONDS)
      .first();
    if (!row) throw new Error("Attempt could not be counted");
    return Math.max(0, Number(row.blocked_until) - now);
  }

  const giveBack = (bucket) => db.prepare(
    "UPDATE verify_attempts SET attempts = MAX(0, attempts - 1) WHERE bucket = ? AND blocked_until <= ?"
  ).bind(bucket, now).run();

  return {
    /** Call first, for every request. */
    async request() {
      if (Math.random() < 0.01) {
        await db.prepare("DELETE FROM verify_attempts WHERE updated_at < ? AND blocked_until < ?")
          .bind(now - KEEP_SECONDS, now).run();
      }
      return count("ipRequests", ipRequests);
    },
    /** Call before looking anything up. Counts as failed until succeeded(). */
    async attempt(salesId) {
      const ipWait = await count("ipFailures", ipFailures);
      if (ipWait) return ipWait;
      orderFailures = await bucketName(secret, "orderFailures", salesId);
      const orderWait = await count("orderFailures", orderFailures);
      // Someone else may have caused this cooldown; do not also punish the IP.
      if (orderWait) await giveBack(ipFailures);
      return orderWait;
    },
    /**
     * The attempt was legitimate. Earlier failures still count. During rollout
     * a Sales ID alone may just be a lucky guess, so it still counts against
     * the IP; otherwise someone could walk through every Sales ID in order.
     */
    async succeeded(verified) {
      if (verified) await giveBack(ipFailures);
      await giveBack(orderFailures);
    }
  };
}
