# Sign-in Code PWA

A mobile-first Progressive Web App foundation for Vaqz Mobiz order verification.

## Current scope

- Responsive customer interface for entering an order number.
- PWA manifest and offline app-shell caching.
- No customer email addresses or authentication codes are stored in the browser.
- Customer verification is handled server-side by the Cloudflare Pages Function at `POST /api/verify-order`.
- A separate token-protected internal endpoint supports authorized server-to-server requests from Account Inventory.

## Files

- `index.html` — customer-facing interface
- `manifest.webmanifest` — installable PWA metadata
- `sw.js` — static app-shell cache
- `wrangler.toml` — Cloudflare Pages configuration

## Local preview

Serve the repository root with any static HTTP server, for example:

```sh
npx http-server . -p 4173 -c-1
```

Open `http://localhost:4173`.

## Cloudflare Pages

Create a Pages project connected to this repository.

- Production branch: `main`
- Build command: leave empty
- Build output directory: `/`

Attach the custom domain only after the preview is tested.

## Security notes

Do not put service tokens, mailbox credentials, or other secrets in frontend files. The customer endpoint returns only a sign-in code or Netflix access code associated with a verified order. The internal endpoint requires a separate server-side bearer token.

## Protected Account Inventory integration

The customer-facing `POST /api/verify-order` endpoint remains unchanged. A separate server-to-server endpoint is available at:

`POST /api/internal/verify-order`

It accepts the same JSON body (`{ "salesId": "..." }`) but requires an `Authorization: Bearer ...` header. Configure the Cloudflare Pages secret `INVENTORY_INTERNAL_TOKEN` with a long random value. The token must match the Account Inventory Worker secret `SIGNIN_CODE_API_TOKEN`.

Do not expose either secret in frontend code. The internal endpoint reuses the existing order validation, expiry/refund checks, TOTP generation, and email OTP extraction logic.


## Administrator-only restricted retrieval

The customer-facing `POST /api/verify-order` eligibility rules are unchanged. The token-protected internal `POST /api/internal/verify-order` endpoint can accept `allowRestricted: true` only from the authenticated Account Inventory Worker. Account Inventory must first consume a one-time, five-minute administrator-session grant scoped to one linked Sales ID. This internal override bypasses the order's expiry/refund eligibility cutoff only; it does not bypass Sales ID lookup, mailbox matching, OTP extraction, or authentication. Never expose the internal token or override flag in browser code.

## Customer verification and attempt limits

`POST /api/verify-order` takes `{ "salesId": "...", "customerId": "VM-CUS-..." }`. The Customer ID is the existing `customer_profiles.customer_code`, shown as **VM Customer ID** in Account Inventory. It is compared on the server and is never returned or logged. Treat it like a password: send it only in the customer's own chat.

- **Default:** both values are required. An unknown order, a wrong Customer ID and an order without a usable Customer ID all get the same answer.
- **`CUSTOMER_VERIFICATION = "rollout"`:** a Sales ID alone still returns sign-in codes while Customer IDs are being sent out. Access codes always need the Customer ID, and a wrong Customer ID is always refused. Any other value means required.
- **Limits:** per IP (all requests, and failures) and per Sales ID (failures), with longer cooldowns each time. Numbers are in `functions/lib/attempt-limits.js`. Blocked requests get HTTP 429 with `Retry-After`.
- **Setup:** a separate D1 database bound as `RATE_LIMIT_DB` with `migrations/rate-limit/0001_verify_attempts.sql` applied, plus the existing `INVENTORY_INTERNAL_TOKEN` secret, which also keys the hashes of IPs and Sales IDs. If either is missing the endpoint answers 502 and returns no codes.
- **Merging customer profiles** in Account Inventory keeps only the target profile's Customer ID. Send that one to the customer again.

The internal endpoint uses its bearer token and is not affected.

## Netflix Access Code fallback

If `POST /api/verify-order` finds no sign-in code for an eligible Netflix order (`Netflix`, `NETX Solo`, `NETX SH`), it looks for an access-code email from the last 15 minutes and calls the existing temp-mail endpoint `POST /api/access-codes/:id/retrieve`. Matching is hybrid: email-only when the account is associated with one customer (including multiple orders positively linked to that same customer); email plus profile name when multiple customers share the account. Shared-account requests are refused when the order has no profile name, when any order on the account has no customer identity, or when another customer has the same profile name or none recorded. Access-code emails are never read as sign-in codes for these orders. The temp-mail endpoint retains its existing one-time claim and cache; hh.vaqzmobiz.com is unaffected.

The fallback never returns a code when the inventory cannot establish a safe customer match. The internal Account Inventory endpoint does not use the fallback.

Run tests with `node --test` (Node 22.13 or newer).

Note: the profile-name pattern in `functions/lib/access-code.js` mirrors `parseAccessCodeEmail` in temp-mail. Change both together.
