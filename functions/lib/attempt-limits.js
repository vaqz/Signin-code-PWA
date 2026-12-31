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
  // Every request from one connection, including successful ones: with only a
  // Sales ID to check, a lucky guess looks the same as a real customer. Mobile
  // networks share IPs between customers, so this is not set to just a handful.
  ip: { max: 30, window: HOUR, cooldowns: [15 * MINUTE, HOUR, 6 * HOUR, 24 * HOUR] },
  // Requests for one Sales ID that returned no code, from anywhere. Unknown and
  // real orders count the same. Capped at one hour because a stranger can
  // trigger it for someone else's order.
  order: { max: 10, window: HOUR, cooldowns: [5 * MINUTE, 15 * MINUTE, HOUR, HOUR] }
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
  const ipBucket = await bucketName(secret, "ip", clientNetwork(ip));
  let orderBucket = null;

  /** Count one attempt. Returns seconds left to wait, or 0 when allowed. */
  async function count(kind, bucket) {
    const { max, window, cooldowns } = LIMITS[kind];
    const row = await db.prepare(COUNT_ATTEMPT)
      .bind(bucket, now, window, max, ...cooldowns, STRIKE_MEMORY_SECONDS)
      .first();
    if (!row) throw new Error("Attempt could not be counted");
    return Math.max(0, Number(row.blocked_until) - now);
  }

  return {
    /** Call first, for every request. */
    async request() {
      if (Math.random() < 0.01) {
        await db.prepare("DELETE FROM verify_attempts WHERE updated_at < ? AND blocked_until < ?")
          .bind(now - KEEP_SECONDS, now).run();
      }
      return count("ip", ipBucket);
    },
    /** Call before looking the order up. Counts as failed until succeeded(). */
    async attempt(salesId) {
      orderBucket = await bucketName(secret, "order", salesId);
      return count("order", orderBucket);
    },
    /** A code was found, so do not count this against the Sales ID. */
    async succeeded() {
      await db.prepare(
        "UPDATE verify_attempts SET attempts = MAX(0, attempts - 1) WHERE bucket = ? AND blocked_until <= ?"
      ).bind(orderBucket, now).run();
    }
  };
}
