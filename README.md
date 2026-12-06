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

Do not put service tokens, mailbox credentials, or other secrets in frontend files. The customer endpoint returns only the sign-in code associated with a verified order. The internal endpoint requires a separate server-side bearer token.

## Protected Account Inventory integration

The customer-facing `POST /api/verify-order` endpoint remains unchanged. A separate server-to-server endpoint is available at:

`POST /api/internal/verify-order`

It accepts the same JSON body (`{ "salesId": "..." }`) but requires an `Authorization: Bearer ...` header. Configure the Cloudflare Pages secret `INVENTORY_INTERNAL_TOKEN` with a long random value. The token must match the Account Inventory Worker secret `SIGNIN_CODE_API_TOKEN`.

Do not expose either secret in frontend code. The internal endpoint reuses the existing order validation, expiry/refund checks, TOTP generation, and email OTP extraction logic.


## Administrator-only restricted retrieval

The customer-facing `POST /api/verify-order` eligibility rules are unchanged. The token-protected internal `POST /api/internal/verify-order` endpoint can accept `allowRestricted: true` only from the authenticated Account Inventory Worker. Account Inventory must first consume a one-time, five-minute administrator-session grant scoped to one linked Sales ID. This internal override bypasses the order's expiry/refund eligibility cutoff only; it does not bypass Sales ID lookup, mailbox matching, OTP extraction, or authentication. Never expose the internal token or override flag in browser code.
