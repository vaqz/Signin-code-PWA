import { onRequestPost as verifyOrder } from "../verify-order.js";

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

async function tokenMatches(supplied, expected) {
  if (!supplied || !expected) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode("signin-code-internal-auth"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const [a, b] = await Promise.all([
    crypto.subtle.sign("HMAC", key, new TextEncoder().encode(supplied)),
    crypto.subtle.sign("HMAC", key, new TextEncoder().encode(expected))
  ]);
  const left = new Uint8Array(a), right = new Uint8Array(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.min(left.length, right.length); i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

export async function onRequestPost(context) {
  const expected = context.env.INVENTORY_INTERNAL_TOKEN;
  if (!expected) {
    return json({ ok: false, verified: false, message: "Internal verification is not configured." }, 503);
  }

  const authorization = context.request.headers.get("Authorization") || "";
  const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!(await tokenMatches(supplied, expected))) {
    return json({ ok: false, verified: false, message: "Request not allowed." }, 401);
  }

  // Parse the internal payload after authenticating the server-to-server token.
  // Account Inventory may set allowRestricted only after consuming its own
  // one-time admin-session grant. Never forward arbitrary client fields.
  let body;
  try {
    const raw = await context.request.text();
    if (raw.length > 2048) return json({ ok: false, verified: false, message: "Request is too large." }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ ok: false, verified: false, message: "Invalid request." }, 400);
  }
  const salesId = String(body?.salesId || "").trim();
  if (!salesId || salesId.length > 64) {
    return json({ ok: false, verified: false, message: "Enter a valid Sales ID." }, 400);
  }
  const request = new Request(context.request.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ salesId })
  });
  return verifyOrder({
    ...context,
    request,
    internalRequest: true,
    internalAdminOverride: body?.allowRestricted === true
  });
}
