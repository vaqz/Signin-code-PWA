/**
 * Netflix Access Code fallback.
 *
 * Picks the one mailbox entry that belongs to this order (account email AND
 * profile name), then asks the existing temp-mail retrieval endpoint for the
 * code. That endpoint keeps sole ownership of the one-time claim and cache.
 *
 * Every doubt returns null. The browser never sees an email id, link or address.
 */
const RETRIEVE_URL = "https://api.vaqzmobiz.com/api/access-codes";
const NETFLIX_SERVICES = ["netflix", "netx solo", "netx sh"];
const SERVICE_LIST = NETFLIX_SERVICES.map((name) => `'${name}'`).join(",");
// Same window as the access-code feed.
const MAX_AGE_SECONDS = 15 * 60;
const EMAIL_PATTERN = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/g;

const normalize = (value) =>
  String(value || "").normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");

export function isNetflixService(name) {
  return NETFLIX_SERVICES.includes(normalize(name));
}

// Mirrors the profile extraction in temp-mail (src/routes/emailRoutes.ts).
export function parseProfileName(html, text) {
  const match =
    String(html || "").match(/Hi\s*<[^>]*>([^<]+)<\/span>/i) ||
    String(text || "").match(/Hi\s+([^,\r\n]+)/i);
  return (match?.[1] || "").replace(/&amp;/gi, "&").trim();
}

/**
 * Resolve the matching mode for this order.
 * A unique customer on an account can be matched by email alone. If multiple
 * customers share the account, profile name is required and must not collide.
 */
async function resolveOwner(inventoryDb, salesId) {
  const order = await inventoryDb.prepare(
    `SELECT i.id, i.account_email, i.profile_name, i.customer_profile_id, i.master_account_id,
            i.archived_at,
            s.name AS service_name, l.state AS lifecycle_state
     FROM inventory i
     JOIN services s ON s.id = i.service_id
     LEFT JOIN inventory_profile_lifecycle l ON l.inventory_id = i.id
     WHERE i.sales_id = ? LIMIT 1`
  ).bind(salesId).first();

  if (!order || !isNetflixService(order.service_name)) return null;
  if (order.archived_at || normalize(order.lifecycle_state) === "released") return null;

  const email = normalize(order.account_email);
  const profile = normalize(order.profile_name);
  if (!email) return null;

  // Include expired/refunded records until released or archived: a customer
  // who still has an account/profile association must not be ignored.
  const { results: others } = await inventoryDb.prepare(
    `SELECT i.account_email, i.profile_name, i.customer_profile_id, i.master_account_id
     FROM inventory i
     JOIN services s ON s.id = i.service_id
     LEFT JOIN inventory_profile_lifecycle l ON l.inventory_id = i.id
     WHERE i.id <> ?
       AND i.archived_at IS NULL
       AND COALESCE(l.state, 'occupied') <> 'released'
       AND LOWER(s.name) IN (${SERVICE_LIST})`
  ).bind(order.id).all();

  const sameAccountOrders = (others || []).filter((other) =>
    normalize(other.account_email) === email ||
    Boolean(order.master_account_id && other.master_account_id === order.master_account_id)
  );

  // Multiple orders are still a sole-customer account when every row is
  // positively linked to the same customer profile. Missing IDs are ambiguous.
  const soleCustomer = sameAccountOrders.every((other) =>
    Boolean(order.customer_profile_id) &&
    Boolean(other.customer_profile_id) &&
    other.customer_profile_id === order.customer_profile_id
  );

  if (soleCustomer) return { email, profile: null, matchMode: "email" };
  if (!profile) return null;

  // On shared accounts, profile matching is permitted only when no other
  // customer is associated with the same profile. Unknown ownership is a conflict.
  const profileConflict = sameAccountOrders.some((other) =>
    normalize(other.profile_name) === profile &&
    (!order.customer_profile_id || !other.customer_profile_id ||
      other.customer_profile_id !== order.customer_profile_id)
  );

  return profileConflict ? null : { email, profile, matchMode: "profile" };
}

/** Newest access-code email for this account, optionally constrained by profile. */
async function findEntry(inventoryDb, mailDb, owner, now) {
  const { results: mails } = await mailDb.prepare(
    `SELECT id, to_address, text_content, html_content
     FROM emails
     WHERE is_public = 1 AND received_at >= ?
       AND LOWER(subject) LIKE '%netflix%'
       AND LOWER(subject) LIKE '%temporary access code%'
       AND (
         LOWER(to_address) = ?
         OR INSTR(LOWER(COALESCE(text_content, '')), ?) > 0
         OR INSTR(LOWER(COALESCE(html_content, '')), ?) > 0
       )
     ORDER BY received_at DESC
     LIMIT 50`
  ).bind(now - MAX_AGE_SECONDS, owner.email, owner.email, owner.email).all();

  if (!mails?.length) return null;

  const { results: accounts } = await inventoryDb.prepare(
    `SELECT DISTINCT LOWER(TRIM(i.account_email)) AS email
     FROM inventory i JOIN services s ON s.id = i.service_id
     WHERE i.account_email IS NOT NULL AND LOWER(s.name) IN (${SERVICE_LIST})`
  ).all();
  const otherAccounts = new Set((accounts || []).map((row) => normalize(row.email)));
  otherAccounts.delete(owner.email);

  return mails.find((mail) => {
    if (owner.matchMode === "profile" &&
        normalize(parseProfileName(mail.html_content, mail.text_content)) !== owner.profile) return false;

    const to = normalize(mail.to_address);
    const mentioned = `${mail.text_content || ""} ${mail.html_content || ""}`
      .toLowerCase()
      .match(EMAIL_PATTERN) || [];
    // Whole-address match only, and never a message that also names another
    // Netflix account (e.g. forwarded or quoted mail).
    if (to !== owner.email && !mentioned.includes(owner.email)) return false;
    if (otherAccounts.has(to)) return false;
    return !mentioned.some((address) => otherAccounts.has(address));
  }) || null;
}

async function requestCode(entry, profile, fetchImpl, wait) {
  const url = `${RETRIEVE_URL}/${encodeURIComponent(entry.id)}/retrieve`;
  // "processing" means someone else already holds the claim. Asking again only
  // reads the cached result; it never opens the one-time link a second time.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await wait(2000);
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (data.status === "processing") continue;
    const code = String(data.accessCode || "");
    if (data.status !== "success" || !/^\d{4}$/.test(code)) return null;
    return !profile || normalize(data.profile) === profile ? code : null;
  }
  return null;
}

export async function retrieveAccessCode({
  inventoryDb,
  mailDb,
  salesId,
  fetchImpl = (...args) => fetch(...args),
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Math.floor(Date.now() / 1000)
}) {
  try {
    const owner = await resolveOwner(inventoryDb, salesId);
    if (!owner) return null;
    const entry = await findEntry(inventoryDb, mailDb, owner, now);
    if (!entry) return null;
    return await requestCode(entry, owner.matchMode === "profile" ? owner.profile : null, fetchImpl, wait);
  } catch (error) {
    console.error("access-code fallback failed:", error?.name || "Error");
    return null;
  }
}
