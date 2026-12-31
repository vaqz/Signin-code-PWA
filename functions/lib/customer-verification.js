/**
 * Second factor: the VM Customer ID (customer_profiles.customer_code).
 *
 * Account Inventory generates it as "VM-CUS-" plus 12 random hex characters
 * for every customer. It is compared here only; never return it or log it.
 */
const PREFIX = "VMCUS";
const SECRET_PART = /^[0-9A-F]{12}$/;

/** Accept lower case, spaces and a missing "VM-CUS-" prefix. */
function secretPart(value) {
  const compact = String(value || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
  const part = compact.startsWith(PREFIX) ? compact.slice(PREFIX.length) : compact;
  return SECRET_PART.test(part) ? part : null;
}

async function sameValue(a, b) {
  const digest = async (value) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  const [left, right] = await Promise.all([digest(a), digest(b)]);
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

/**
 * "required" unless the setting is exactly "rollout", so a missing or
 * mistyped setting can never weaken the check.
 */
export function isVerificationRequired(env) {
  return env.CUSTOMER_VERIFICATION !== "rollout";
}

/** Returns "verified", "not_configured" (record needs fixing) or "mismatch". */
export async function checkCustomerId(supplied, stored) {
  const expected = secretPart(stored);
  if (!expected) return "not_configured";
  const given = secretPart(supplied);
  return given && await sameValue(given, expected) ? "verified" : "mismatch";
}
