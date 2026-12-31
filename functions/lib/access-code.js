/**
 * Netflix Access Code fallback.
 *
 * Resolves the mailbox entry using email alone for sole-customer accounts,
 * and email plus profile name for shared accounts. The existing temp-mail
 * endpoint retains sole ownership of the one-time claim and cache.
 *
 * Every doubt returns null. The browser never sees an email id, link or address.
 */
const RETRIEVE_URL = "https://api.vaqzmobiz.com/api/access-codes";
const NETFLIX_SERVICES = ["netflix", "netx solo", "netx sh"];
const SERVICE_LIST = NETFLIX_SERVICES.map((name) => `'${name}'`).join(",");
// Same window as the access-code feed.
const MAX_AGE_SECONDS = 15 * 60;
const EMAIL_PATTERN = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/g;

// \p{Cf} drops invisible characters (zero-width space etc.) that would make two
// identical-looking profile names or addresses compare as different.
const normalize = (value) =>
  String(value || "").normalize("NFKC").replace(/\p{Cf}/gu, "").trim().toLowerCase().replace(/\s+/g, " ");

export function isNetflixService(name) {
  return NETFLIX_SERVICES.includes(normalize(name));
}

/** Same subject rule as temp-mail. These emails hold a link, never a code. */
export function isAccessCodeEmail(subject) {
  const value = String(subject || "").toLowerCase();
  return value.includes("netflix") && value.includes("temporary access code");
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
  const customerId = String(order.customer_profile_id || "").trim();
  const customerOf = (other) => String(other.customer_profile_id || "").trim();
  const soleCustomer = sameAccountOrders.every((other) =>
    customerId && customerOf(other) === customerId
  );

  if (soleCustomer) return { email, profile: null, matchMode: "email" };
  // Shared account: every order on it needs a known customer, and this order
  // needs a profile name.
  if (!profile || !customerId || !sameAccountOrders.every(customerOf)) return null;

  // Another customer on the same profile is a conflict. So is another customer
  // with no profile recorded, because they could be using this one.
  const profileConflict = sameAccountOrders.some((other) =>
    customerOf(other) !== customerId &&
    ["", profile].includes(normalize(other.profile_name))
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

async function requestCode(entry, profile, accessToken, fetchImpl, wait) {
  const url = `${RETRIEVE_URL}/${encodeURIComponent(entry.id)}/retrieve`;
  // "processing" means someone else already holds the claim. Asking again only
  // reads the cached result; it never opens the one-time link a second time.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await wait(2000);
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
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
  accessToken,
  fetchImpl = (...args) => fetch(...args),
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Math.floor(Date.now() / 1000)
}) {
  if (!accessToken) {
    console.error("access-code fallback: ACCESS_CODES_TOKEN is not configured");
    return null;
  }
  try {
    const owner = await resolveOwner(inventoryDb, salesId);
    if (!owner) return null;
    const entry = await findEntry(inventoryDb, mailDb, owner, now);
    if (!entry) return null;
    return await requestCode(entry, owner.matchMode === "profile" ? owner.profile : null, accessToken, fetchImpl, wait);
  } catch (error) {
    console.error("access-code fallback failed:", error?.name || "Error");
    return null;
  }
}
