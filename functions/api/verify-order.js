import { isAccessCodeEmail, isNetflixService, retrieveAccessCode } from "../lib/access-code.js";
import { createAttemptLimits } from "../lib/attempt-limits.js";
import { checkCustomerId, isVerificationRequired } from "../lib/customer-verification.js";

export async function onRequestPost(context) {
  const request = context.request;
  const origin = request.headers.get("Origin");

  if (origin) {
    try {
      if (new URL(origin).origin !== new URL(request.url).origin) {
        return json({ ok: false, verified: false, message: "Request not allowed." }, 403);
      }
    } catch {
      return json({ ok: false, verified: false, message: "Request not allowed." }, 403);
    }
  }

  // The internal endpoint has already checked its own bearer token. Everyone
  // else is rate limited. Without working limits, refuse to answer at all.
  const isCustomer = context.internalRequest !== true;
  let limits = null;
  if (isCustomer) {
    const { RATE_LIMIT_DB, INVENTORY_INTERNAL_TOKEN } = context.env;
    if (!RATE_LIMIT_DB || !INVENTORY_INTERNAL_TOKEN) {
      console.error("verify-order: attempt limits are not configured");
      return unavailable();
    }
    try {
      limits = await createAttemptLimits({
        db: RATE_LIMIT_DB,
        secret: INVENTORY_INTERNAL_TOKEN,
        ip: request.headers.get("CF-Connecting-IP")
      });
      const wait = await limits.request();
      if (wait) return tooManyAttempts(wait);
    } catch (err) {
      console.error("verify-order limits failed:", err?.name || "Error");
      return unavailable();
    }
  }

  let body;
  try {
    const raw = await request.text();
    if (raw.length > 2048) {
      return json({ ok: false, verified: false, message: "Request is too large." }, 413);
    }
    body = JSON.parse(raw);
  } catch {
    return json({ ok: false, verified: false, message: "Invalid request." }, 400);
  }

  const salesId = String(body?.salesId || "").trim().toUpperCase();
  const customerId = String(body?.customerId || "").trim();

  if (!salesId || salesId.length > 64) {
    return json({ ok: false, verified: false, message: "Enter a valid Sales ID." }, 400);
  }

  // Answered before any lookup, so it reveals nothing about the order.
  const mustVerify = isCustomer && isVerificationRequired(context.env);
  if (mustVerify && !customerId) {
    return json({
      ok: true,
      verified: false,
      message: "Enter your Customer ID as well. If you don't have it, contact support with your Order number."
    }, 200);
  }

  const { INVENTORY_DB, MAIL_DB } = context.env;
  if (!INVENTORY_DB || !MAIL_DB) {
    return unavailable();
  }

  try {
    if (limits) {
      const wait = await limits.attempt(salesId);
      if (wait) return tooManyAttempts(wait);
    }

    const inventory = await INVENTORY_DB.prepare(
      `SELECT i.account_email, i.otp_url, i.expiry_date, i.original_start_date, i.term_months, i.legacy_status, i.renewal_decision, i.is_vip, cp.is_vip customer_is_vip, cp.customer_code, s.name service_name
       FROM inventory i LEFT JOIN customer_profiles cp ON cp.id = i.customer_profile_id
       LEFT JOIN services s ON s.id = i.service_id
       WHERE i.sales_id = ? LIMIT 1`
    )
      .bind(salesId)
      .first();

    // Keep unknown IDs and blocked IDs indistinguishable to customers.
    const unavailableMessage =
      "This Order number is unavailable. If your subscription is active, please contact support.";

    // Check the Customer ID before revealing anything about the order. An
    // unknown order, a wrong ID and a record without a usable ID all get the
    // same answer. Only the server log says which records need fixing.
    let customerVerified = false;
    if (isCustomer && (mustVerify || customerId)) {
      const result = inventory ? await checkCustomerId(customerId, inventory.customer_code) : "mismatch";
      if (result === "not_configured") {
        console.warn("verify-order: order has no usable Customer ID; link it to a customer profile in Account Inventory");
      }
      if (result !== "verified") {
        return json({
          ok: true,
          verified: false,
          message: "We couldn't verify those details. Check your Order number and Customer ID. If they are correct, contact support so we can check or update your customer record."
        }, 200);
      }
      customerVerified = true;
    }

    if (!inventory) {
      return json({
        ok: true,
        verified: false,
        message: unavailableMessage
      }, 200);
    }

    if (limits) await limits.succeeded(customerVerified);

    // Enforce the cutoff when a valid expiry date is available. Some older,
    // migrated active records have no expiry metadata; do not disable those
    // customers solely because the legacy date fields are blank.
    const expiryDate = resolveInventoryExpiry(inventory);
    const rawExpiry = String(inventory.expiry_date || "").trim();
    const rawStart = String(inventory.original_start_date || "").trim();
    const rawTerm = inventory.term_months;
    const hasExpiryInputs = Boolean(rawExpiry || rawStart || (rawTerm !== null && rawTerm !== undefined && String(rawTerm) !== "" && Number(rawTerm) > 0));
    const remainingDays = expiryDate ? daysUntilExpiryInManila(expiryDate) : null;
    const status = String(inventory.legacy_status || "").trim().toLowerCase();
    const explicitlyExpired = status === "expired";
    const invalidExpiryMetadata = hasExpiryInputs && !expiryDate;

    const refundSelected = String(inventory.renewal_decision || "").trim().toLowerCase() === "refund";

    // Customer-facing eligibility remains unchanged. Only the token-protected
    // internal route can set internalAdminOverride after Account Inventory has
    // consumed a one-time, administrator-session grant.
    const restriction = refundSelected ? "refunded"
      : explicitlyExpired ? "expired"
      : invalidExpiryMetadata ? "invalid_expiry"
      : (remainingDays !== null && remainingDays <= 1) ? "expiry_cutoff"
      : null;
    if (restriction && context.internalAdminOverride !== true) {
      return json({
        ok: true,
        verified: false,
        message: unavailableMessage,
        ...(context.internalRequest === true ? { restricted: true, restriction } : {})
      }, 200);
    }

    // Prefer TOTP if otp_url contains a secret
    const totpCode = await generateTotpFromUrl(inventory.otp_url);
    if (totpCode) {
      return json({
        ok: true,
        verified: true,
        code: totpCode,
        message: "Code retrieved."
      }, 200);
    }

    // Fall back to email sign-in code. Public emails retain the existing
    // matching rules for every customer. VIP records may additionally retrieve
    // a private email only when it was delivered directly to this exact
    // inventory record's linked account_email.
    const email = String(inventory.account_email || "").trim().toLowerCase();
    if (!email || !email.includes("@")) {
      return json({
        ok: true,
        verified: true,
        code: null,
        message: "No email is linked to this Sales ID."
      }, 200);
    }

    // Search a wider recent window for existing services, then apply Loklok's
    // shorter five-minute validity window to its specific OTP messages.
    const fifteenMinutesAgo = Math.floor(Date.now() / 1000) - 15 * 60;
    const fiveMinutesAgo = Math.floor(Date.now() / 1000) - 5 * 60;
    const emailPattern = `%${email}%`;

    // Public messages retain direct-recipient and forwarded-address matching.
    // Private messages are considered only for VIPs and only on exact direct
    // recipient match, preventing access to unrelated private mailbox content.
    const { results } = await MAIL_DB.prepare(
      `SELECT from_address, subject, text_content, html_content, received_at, to_address
       FROM emails
       WHERE received_at >= ?
         AND (
           (
             is_public = 1
             AND (
               LOWER(to_address) = ?
               OR LOWER(COALESCE(subject, '')) LIKE ?
               OR LOWER(COALESCE(text_content, '')) LIKE ?
               OR LOWER(COALESCE(html_content, '')) LIKE ?
             )
           )
           OR (
             ? = 1
             AND is_public = 0
             AND LOWER(to_address) = ?
           )
         )
       ORDER BY received_at DESC
       LIMIT 12`
    )
      .bind(fifteenMinutesAgo, email, emailPattern, emailPattern, emailPattern, (isVipInventoryRecord(inventory.is_vip) || isVipInventoryRecord(inventory.customer_is_vip)) ? 1 : 0, email)
      .all();

    // Customer Netflix requests: an access-code email contains a link, not a
    // sign-in code. Skip it here so digits in its greeting or links cannot be
    // mistaken for a sign-in code and block the fallback below.
    const canUseAccessCode = isCustomer && isNetflixService(inventory.service_name);
    const signInEmails = (results || []).filter((row) => !canUseAccessCode || !isAccessCodeEmail(row.subject));

    let code = null;
    for (const row of signInEmails) {
      const sender = String(row.from_address || "").trim().toLowerCase();
      const subject = String(row.subject || "").trim().toLowerCase();
      const receivedAt = Number(row.received_at || 0);
      const isLoklokOtp =
        sender === "notify@shanxixi.com" &&
        subject.includes("otp for email verification");

      // Loklok OTPs expire after five minutes. Do not fall through to generic
      // extraction for an old Loklok message, even if it remains in the mailbox.
      if (isLoklokOtp && receivedAt < fiveMinutesAgo) continue;

      const combined = [
        row.subject,
        row.text_content,
        stripHtml(row.html_content)
      ].filter(Boolean).join("\n");

      // Disney+ places its six-digit passcode well below the introductory
      // phrase, after explanatory and expiry text. Handle its known template
      // before the shorter generic OTP extractors.
      code = extractDisneyPlusCode(combined, sender, subject);
      if (!code && isLoklokOtp) {
        code = extractLoklokCode(combined);
      } else if (!code) {
        if (!looksLikeSignInCodeEmail(combined)) continue;
        code = extractBestCode(combined);
      }

      if (code) break;
    }

    // Additive fallback: only run when all existing service-specific rules fail.
    // The SQL result set contains public messages matching the linked address,
    // plus private messages delivered directly to the linked address for VIPs.
    if (!code) {
      for (const row of signInEmails) {
        const sender = String(row.from_address || "").trim().toLowerCase();
        const subject = String(row.subject || "").trim().toLowerCase();
        const receivedAt = Number(row.received_at || 0);
        const isLoklokOtp =
          sender === "notify@shanxixi.com" &&
          subject.includes("otp for email verification");

        // Preserve Loklok's explicit five-minute expiry in the fallback too.
        if (isLoklokOtp && receivedAt < fiveMinutesAgo) continue;

        const combined = [
          row.subject,
          row.text_content,
          stripHtml(row.html_content)
        ].filter(Boolean).join("\n");

        code = extractDisneyPlusCode(combined, sender, subject) || extractUniversalCode(combined);
        if (code) break;
      }
    }

    // Customer requests only: fall back to the Netflix Access Code once every
    // eligibility check above has passed and no sign-in code was found.
    // An access code always needs a verified Customer ID, also during rollout.
    const tryAccessCode = !code && canUseAccessCode && customerVerified;
    if (tryAccessCode) {
      const accessCode = await retrieveAccessCode({ inventoryDb: INVENTORY_DB, mailDb: MAIL_DB, salesId });
      if (accessCode) {
        return json({
          ok: true,
          verified: true,
          code: accessCode,
          codeType: "access",
          message: "Code retrieved."
        }, 200);
      }
    }

    return json({
      ok: true,
      verified: true,
      code: code || null,
      message: code
        ? "Code retrieved."
        : tryAccessCode
          ? "No recent sign-in or access code found. Please request a new code and try again."
          : canUseAccessCode
            ? "No recent sign-in code found. To check for an access code too, enter your Customer ID."
            : "No recent sign-in code found. Please request a new code and try again."
    }, 200);
  } catch (err) {
    console.error("verify-order error:", err);
    return unavailable();
  }
}

function unavailable() {
  return json({ ok: false, verified: false, message: "Verification is temporarily unavailable." }, 502);
}

function tooManyAttempts(seconds) {
  const minutes = Math.ceil(seconds / 60);
  const wait = minutes >= 120 ? `${Math.ceil(minutes / 60)} hours` : minutes === 1 ? "1 minute" : `${minutes} minutes`;
  const response = json({
    ok: false,
    verified: false,
    message: `Too many attempts. Please try again in about ${wait}, or contact support.`
  }, 429);
  response.headers.set("Retry-After", String(seconds));
  return response;
}

/**
 * Return a validated YYYY-MM-DD expiry date. Older rows without a stored
 * expiry can be resolved from original_start_date + cumulative term_months.
 */
function resolveInventoryExpiry(row) {
  const stored = String(row?.expiry_date || "").trim().slice(0, 10);
  if (stored) return isValidDateOnly(stored) ? stored : null;

  const start = String(row?.original_start_date || "").trim().slice(0, 10);
  const term = Number(row?.term_months);
  if (!isValidDateOnly(start) || !Number.isInteger(term) || term < 1) return null;

  const [year, month, day] = start.split("-").map(Number);
  const monthIndex = year * 12 + (month - 1) + term;
  const targetYear = Math.floor(monthIndex / 12);
  const targetMonthIndex = monthIndex % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonthIndex + 1, 0)).getUTCDate();
  return [
    String(targetYear).padStart(4, "0"),
    String(targetMonthIndex + 1).padStart(2, "0"),
    String(Math.min(day, lastDay)).padStart(2, "0")
  ].join("-");
}

function isValidDateOnly(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
}

function daysUntilExpiryInManila(expiryDate) {
  if (!isValidDateOnly(expiryDate)) return null;

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const today = Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day));
  const [year, month, day] = expiryDate.split("-").map(Number);
  const expiry = Date.UTC(year, month - 1, day);
  return Math.round((expiry - today) / 86400000);
}

/**
 * Extract secret from otp_url and generate current 6-digit TOTP.
 * Supports URLs like https://vmtotp.vaqzvasquez.workers.dev/?secret=BASE32SECRET
 */
async function generateTotpFromUrl(otpUrl) {
  if (!otpUrl || typeof otpUrl !== "string") return null;
  const trimmed = otpUrl.trim();
  if (!trimmed) return null;

  let secret;
  try {
    const url = new URL(trimmed);
    secret = url.searchParams.get("secret");
  } catch {
    // Not a full URL — try to treat the whole string as a secret if it looks like base32
    if (/^[A-Z2-7]+=*$/i.test(trimmed)) secret = trimmed;
    else return null;
  }

  if (!secret) return null;
  secret = secret.toUpperCase().replace(/[^A-Z2-7]/g, "");
  if (secret.length < 16) return null;

  try {
    return await generateTotp(secret);
  } catch {
    return null;
  }
}

/**
 * RFC 6238 TOTP (SHA1, 30s step, 6 digits)
 */
async function generateTotp(base32Secret) {
  const key = base32ToBytes(base32Secret);
  const counter = Math.floor(Date.now() / 1000 / 30);
  const counterBytes = new Uint8Array(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) {
    counterBytes[i] = c & 0xff;
    c = Math.floor(c / 256);
  }

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"]
  );
  const hmac = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, counterBytes));

  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const otp = binary % 1000000;
  return otp.toString().padStart(6, "0");
}

function base32ToBytes(base32) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of base32) {
    const val = alphabet.indexOf(char);
    if (val === -1) continue;
    bits += val.toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return new Uint8Array(bytes);
}

function stripHtml(value) {
  return String(value || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function extractLoklokCode(text) {
  if (!text) return null;
  const normalized = stripHtml(text).replace(/\s+/g, " ");
  const match = normalized.match(
    /verification\s+code\s+(?:on|for)\s+loklok\s*[:：-]?\s*(?:is\s*)?(\d{4,6})/i
  );
  if (!match) return null;
  const candidate = match[1];
  return /^0+$/.test(candidate) ? null : candidate;
}

/**
 * Disney+ places the passcode after a longer explanatory paragraph, so a
 * short-distance generic OTP pattern can miss it. Restrict this extractor
 * to Disney+ messages and a six-digit value following the known template.
 */
function extractDisneyPlusCode(text, sender = "", subject = "") {
  if (!text) return null;
  const isDisneyMessage =
    String(sender).toLowerCase().includes("disneyplus") ||
    /one[- ]time\s+passcode\s+for\s+disney\+/i.test(String(subject));
  if (!isDisneyMessage) return null;

  // Remove links first: Disney's tracking URLs contain six-digit fragments
  // such as "-000000/" that sit before the real passcode and were being
  // picked up instead of it.
  const normalized = stripHtml(text)
    .replace(/\[?\s*https?:\/\/[^\s\]]+\]?/gi, " ")
    .replace(/[\u00a0\u200b-\u200d\ufeff]/g, " ")
    .replace(/\s+/g, " ");

  // Preferred: the code that directly follows the "expire in N minutes" line.
  const afterExpiry = normalized.match(
    /expire[sd]?\s+in\s+\d+\s+minutes?\.?\s*(\d{6})\b/i
  );
  if (afterExpiry && !/^0+$/.test(afterExpiry[1])) return afterExpiry[1];

  // Otherwise check every six-digit number after the heading, skipping
  // placeholder values instead of giving up on the first one.
  const heading = /one[- ]time\s+passcode\s+for\s+disney\+/gi;
  let h;
  while ((h = heading.exec(normalized)) !== null) {
    const windowText = normalized.slice(h.index + h[0].length, h.index + h[0].length + 500);
    for (const m of windowText.matchAll(/\b(\d{6})\b/g)) {
      if (!/^0+$/.test(m[1])) return m[1];
    }
  }
  return null;
}

/**
 * Treat the supported database representations of the VIP flag consistently.
 */
function isVipInventoryRecord(value) {
  return value === true || value === 1 ||
    ["1", "true", "yes", "vip"].includes(String(value ?? "").trim().toLowerCase());
}

/**
 * Broad, service-agnostic OTP fallback.
 * Requires an authentication/verification context near the number; it never
 * returns arbitrary four-to-eight digit numbers from an email.
 */
function extractUniversalCode(text) {
  if (!text) return null;
  const normalized = stripHtml(text)
    .replace(/[\u00a0\u200b-\u200d\ufeff]/g, " ")
    .replace(/\s+/g, " ");

  const patterns = [
    /(?:otp|one[- ]time(?: password| code)?|verification(?:\s+code)?|security(?:\s+code)?|login(?:\s+code)?|sign[- ]?in(?:\s+code)?|authentication(?:\s+code)?|passcode|code)\D{0,45}(\d{4,8})(?!\d)/i,
    /(\d{4,8})(?!\d)\D{0,35}(?:is your|as your|is the|as the)?\s*(?:otp|one[- ]time|verification|security|login|sign[- ]?in|authentication)\s*(?:password|code)?/i
  ];

  for (const regex of patterns) {
    const match = normalized.match(regex);
    if (!match || !match[1]) continue;
    const candidate = match[1];
    if (/^0+$/.test(candidate)) continue;

    // Reject obvious date/time fragments and numbers embedded in longer IDs.
    const index = match.index ?? 0;
    const before = normalized.slice(Math.max(0, index - 18), index);
    if (/\b(?:20\d{2}[-/]\d{1,2}[-/]\d{1,2}|(?:order|ticket|reference|transaction)\s*(?:no\.?|number|#)?)\s*$/i.test(before)) {
      continue;
    }
    return candidate;
  }
  return null;
}

function looksLikeSignInCodeEmail(text) {
  if (!text) return false;
  const lower = text.toLowerCase();
  return (
    lower.includes("sign in") ||
    lower.includes("sign-in") ||
    lower.includes("signin") ||
    lower.includes("enter this code") ||
    lower.includes("your code") ||
    lower.includes("verification code") ||
    lower.includes("one-time") ||
    lower.includes("netflix")
  );
}

function extractBestCode(text) {
  if (!text) return null;

  const normalized = text.replace(/\s+/g, " ");

  const contextPatterns = [
    /Enter this code to sign in[:\s]*([\d\s]{4,20})/i,
    /sign[- ]?in code[:\s]*([\d\s]{4,20})/i,
    /your code[:\s]*([\d\s]{4,20})/i,
    /verification code[:\s]*([\d\s]{4,20})/i,
    /code[:\s]*([\d\s]{4,15})/i
  ];

  for (const regex of contextPatterns) {
    const match = normalized.match(regex);
    if (match && match[1]) {
      const digits = match[1].replace(/\D/g, "");
      if ((digits.length === 4 || digits.length === 6) && !/^0+$/.test(digits)) {
        return digits;
      }
    }
  }

  const spaced = [
    /\b(\d)\s+(\d)\s+(\d)\s+(\d)\s+(\d)\s+(\d)\b/,
    /\b(\d)\s+(\d)\s+(\d)\s+(\d)\b/
  ];

  for (const regex of spaced) {
    const matches = text.match(regex);
    if (matches && matches.length > 0) {
      const candidate = matches[matches.length - 1].replace(/\s/g, "");
      if ((candidate.length === 4 || candidate.length === 6) && !/^0+$/.test(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, max-age=0",
      "X-Content-Type-Options": "nosniff"
    }
  });
}