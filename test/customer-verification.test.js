import test from "node:test";
import assert from "node:assert/strict";
import { onRequestPost as internalPost } from "../functions/api/internal/verify-order.js";
import { LIMITS, clientNetwork } from "../functions/lib/attempt-limits.js";
import { CODES, EMAIL, NOW, accessMail, api, order, send, setup } from "../test-support/harness.js";

const ROLLOUT = { CUSTOMER_VERIFICATION: "rollout" };
const wrongId = (n) => `VM-CUS-${n.toString(16).toUpperCase().padStart(12, "0")}`;
const ipOf = (n) => `198.51.100.${n}`;

function signInMail(mail) {
  mail.prepare("INSERT INTO emails VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    "s1", "info@account.netflix.com", EMAIL, "Netflix sign-in code", NOW() - 30,
    "", "Enter this code to sign in 1357", 1);
}

/** One eligible order with both kinds of code waiting to be stolen. */
function ready({ signIn = true } = {}) {
  const dbs = setup(); order(dbs.inv); accessMail(dbs.mail);
  if (signIn) signInMail(dbs.mail);
  return dbs;
}

const ask = async (dbs, body, options = {}) => {
  const response = await send(dbs, { body, fetchImpl: api().fetchImpl, ...options });
  return { status: response.status, retryAfter: Number(response.headers.get("Retry-After")), ...(await response.json()) };
};
const good = { salesId: "ORDER1", customerId: CODES.c1 };

// --- Second factor ---------------------------------------------------------

test("Sales ID alone never returns a sign-in code, access code or TOTP code", async () => {
  for (const fields of [{}, { otp_url: "JBSWY3DPEHPK3PXPJBSWY3DP" }]) {
    for (const signIn of [true, false]) {
      const dbs = ready({ signIn });
      dbs.inv.prepare("UPDATE inventory SET otp_url = ?").run(fields.otp_url ?? null);
      for (const customerId of [undefined, null, "", "   ", 0, false]) {
        const result = await ask(dbs, { salesId: "ORDER1", customerId });
        assert.equal(result.verified, false);
        assert.equal(result.code, undefined);
      }
    }
  }
});

test("the right Customer ID returns the code, in any reasonable format", async () => {
  for (const customerId of [CODES.c1, CODES.c1.toLowerCase(), ` ${CODES.c1} `, "A1B2C3D4E5F6", "vm cus a1b2 c3d4 e5f6"]) {
    assert.equal((await ask(ready(), { salesId: "ORDER1", customerId })).code, "1357");
  }
  const access = await ask(ready({ signIn: false }), good);
  assert.equal(access.code, "4821");
  assert.equal(access.codeType, "access");
});

test("invalid Customer IDs are refused", async () => {
  for (const customerId of ["VM-CUS-", "A1B2C3D4E5F", "A1B2C3D4E5F60", "F6", "%", "' OR 1=1 --", wrongId(1), { a: 1 }, ["x"]]) {
    const result = await ask(ready(), { salesId: "ORDER1", customerId });
    assert.equal(result.verified, false, String(customerId));
    assert.equal(result.code, undefined);
  }
});

test("another customer's Sales ID cannot be opened with your own Customer ID", async () => {
  const dbs = ready();
  order(dbs.inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: "c2", account_email: "two@example.com" });
  const result = await ask(dbs, { salesId: "ORDER1", customerId: CODES.c2 });
  assert.equal(result.verified, false);
  assert.equal(result.code, undefined);
});

test("shared account: each customer reaches only their own order and profile", async () => {
  const dbs = ready({ signIn: false });
  order(dbs.inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: "c2", profile_name: "VM 2" });
  assert.equal((await ask(dbs, good)).code, "4821");
  assert.equal((await ask(dbs, { salesId: "ORDER1", customerId: CODES.c2 })).verified, false);
  assert.equal((await ask(dbs, { salesId: "ORDER2", customerId: CODES.c1 })).verified, false);
  // Verified for ORDER2, but the only waiting email belongs to profile VM 1.
  const own = await ask(dbs, { salesId: "ORDER2", customerId: CODES.c2 });
  assert.equal(own.verified, true);
  assert.equal(own.code, null);
});

test("one customer uses the same Customer ID for all their orders", async () => {
  const dbs = ready(); order(dbs.inv, { id: "o2", sales_id: "ORDER2" });
  assert.equal((await ask(dbs, good)).code, "1357");
  assert.equal((await ask(dbs, { ...good, salesId: "ORDER2" })).code, "1357");
});

test("orders without a usable Customer ID fail securely", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  for (const customer_profile_id of [null, "missing", "c3"]) {
    for (const customerId of ["null", "VM-CUS-", wrongId(0)]) {
      const dbs = setup(); order(dbs.inv, { customer_profile_id }); signInMail(dbs.mail);
      const result = await ask(dbs, { salesId: "ORDER1", customerId });
      assert.equal(result.verified, false);
      assert.match(result.message, /contact support so we can check or update/);
    }
  }
  assert.equal(warn.mock.callCount(), 9);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls.map((c) => c.arguments)), /ORDER1|example\.com/);
});

test("unknown, wrong, unconfigured and expired orders are indistinguishable without the right ID", async (t) => {
  t.mock.method(console, "warn", () => {});
  const answers = [];
  for (const fields of [null, {}, { customer_profile_id: "c3" }, { legacy_status: "Expired" }, { renewal_decision: "refund" }]) {
    const dbs = setup(); if (fields) order(dbs.inv, fields);
    answers.push(JSON.stringify(await ask(dbs, { salesId: "ORDER1", customerId: wrongId(5) })));
  }
  assert.equal(new Set(answers).size, 1);
});

test("the Customer ID is never returned or logged", async (t) => {
  const logs = ["log", "warn", "error"].map((name) => t.mock.method(console, name, () => {}));
  const bodies = [await ask(ready(), good), await ask(ready(), { salesId: "ORDER1", customerId: wrongId(1) })];
  const seen = JSON.stringify([bodies, logs.map((l) => l.mock.calls.map((c) => c.arguments))]);
  assert.doesNotMatch(seen, /A1B2C3D4E5F6|VM-CUS|customer_code/);
});

// --- Rollout mode ----------------------------------------------------------

test("rollout: Sales ID alone gives sign-in codes but never access codes", async () => {
  assert.equal((await ask(ready(), { salesId: "ORDER1" }, { env: ROLLOUT })).code, "1357");
  const { calls, fetchImpl } = api();
  const result = await ask(ready({ signIn: false }), { salesId: "ORDER1" }, { env: ROLLOUT, fetchImpl });
  assert.equal(result.code, null);
  assert.match(result.message, /enter your Customer ID/);
  assert.equal(calls.length, 0);
  assert.equal((await ask(ready({ signIn: false }), good, { env: ROLLOUT })).code, "4821");
});

test("rollout: a wrong Customer ID is refused, not ignored", async () => {
  const result = await ask(ready(), { salesId: "ORDER1", customerId: CODES.c2 }, { env: ROLLOUT });
  assert.equal(result.verified, false);
});

test("a mistyped setting still requires the Customer ID", async () => {
  for (const value of ["", "Rollout", "off", "false", "rollout "]) {
    const result = await ask(ready(), { salesId: "ORDER1" }, { env: { CUSTOMER_VERIFICATION: value } });
    assert.equal(result.verified, false);
  }
});

test("rollout: walking through real Sales IDs is stopped", async () => {
  const dbs = setup(); signInMail(dbs.mail);
  for (let i = 0; i < 40; i++) order(dbs.inv, { id: `o${i}`, sales_id: `${10000 + i}` });
  let codes = 0;
  for (let i = 0; i < 40; i++) if ((await ask(dbs, { salesId: `${10000 + i}` }, { env: ROLLOUT })).code) codes++;
  assert.equal(codes, LIMITS.ipFailures.max);
});

// --- Attempt limits --------------------------------------------------------

test("guessing Customer IDs for one order: blocked, and then even the right ID must wait", async () => {
  const dbs = ready();
  for (let i = 0; i < LIMITS.orderFailures.max; i++) {
    assert.equal((await ask(dbs, { salesId: "ORDER1", customerId: wrongId(i) }, { ip: ipOf(i) })).status, 200);
  }
  const blocked = await ask(dbs, good, { ip: ipOf(99) });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.retryAfter, 300);
  assert.equal(blocked.code, undefined);
});

test("guessing Sales IDs from one IP: blocked for every order, other IPs unaffected", async () => {
  const dbs = ready();
  for (let i = 0; i < LIMITS.ipFailures.max; i++) {
    assert.equal((await ask(dbs, { salesId: `9${i}`, customerId: wrongId(i) })).status, 200);
  }
  const blocked = await ask(dbs, good);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.retryAfter, 900);
  assert.equal((await ask(dbs, good, { ip: ipOf(1) })).code, "1357");
});

test("parallel guesses cannot get past the limit", async () => {
  const dbs = ready();
  const results = await Promise.all(Array.from({ length: 30 }, (_, i) =>
    send(dbs, { body: { salesId: "ORDER1", customerId: wrongId(i) }, ip: ipOf(i) })));
  assert.equal(results.filter((r) => r.status === 200).length, LIMITS.orderFailures.max);
});

test("cooldowns grow, end on time, are not extended by retrying, and reset after a quiet day", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const dbs = ready();
  const failUntilBlocked = async () => {
    for (let i = 0; i < 50; i++) {
      const result = await ask(dbs, { salesId: "ORDER1", customerId: wrongId(i) }, { ip: `192.0.2.${i}` });
      if (result.status === 429) return result.retryAfter;
      dbs.limits.exec("DELETE FROM verify_attempts WHERE bucket LIKE 'ip%'");
    }
  };
  for (const expected of [300, 900, 3600, 3600]) {
    assert.equal(await failUntilBlocked(), expected);
    t.mock.timers.tick((expected - 60) * 1000);
    const retry = await ask(dbs, good, { ip: ipOf(1) });
    assert.equal(retry.status, 429);
    assert.equal(retry.retryAfter, 60);
    t.mock.timers.tick(60 * 1000);
  }
  t.mock.timers.tick(25 * 3600 * 1000);
  assert.equal(await failUntilBlocked(), 300);
});

test("IP cooldowns grow to a day", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const dbs = ready();
  for (const expected of [900, 3600, 21600, 86400, 86400]) {
    let result, n = 0;
    do {
      result = await ask(dbs, { salesId: `X${expected}${n++}`, customerId: wrongId(n) });
    } while (result.status !== 429 && n < 50);
    assert.equal(result.retryAfter, expected);
    t.mock.timers.tick(expected * 1000);
  }
});

test("a customer can check many times, and a few typos do not lock them out", async () => {
  const dbs = ready();
  for (let i = 0; i < 3; i++) await ask(dbs, { salesId: "ORDER1", customerId: wrongId(i) });
  for (let i = 0; i < 25; i++) assert.equal((await ask(dbs, good)).code, "1357");
});

test("a valid order does not reset an attacker's failure count", async () => {
  const dbs = ready();
  let blockedAfter = 0;
  for (let i = 0; i < 20; i++) {
    if ((await ask(dbs, { salesId: `7${i}`, customerId: wrongId(i) })).status === 429) { blockedAfter = i; break; }
    if (i % 4 === 0) assert.equal((await ask(dbs, good)).code, "1357");
  }
  assert.equal(blockedAfter, LIMITS.ipFailures.max);
});

test("all requests from one IP are capped, including malformed ones", async () => {
  const dbs = ready();
  for (let i = 0; i < LIMITS.ipRequests.max; i++) assert.equal((await ask(dbs, null)).status, 400);
  assert.equal((await ask(dbs, good)).status, 429);
});

test("one IPv6 /64 counts as one connection", async () => {
  assert.equal(clientNetwork("2001:db8:1:2:aaaa::1"), clientNetwork("2001:0db8:0001:0002:bbbb:1:2:3"));
  assert.notEqual(clientNetwork("2001:db8:1:2::1"), clientNetwork("2001:db8:1:3::1"));
  assert.equal(clientNetwork("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(clientNetwork("203.0.113.7"), "203.0.113.7");
  const dbs = ready();
  for (let i = 0; i < LIMITS.ipFailures.max; i++) {
    await ask(dbs, { salesId: `9${i}`, customerId: wrongId(i) }, { ip: `2001:db8:1:2::${i + 1}` });
  }
  assert.equal((await ask(dbs, good, { ip: "2001:db8:1:2:ffff::9" })).status, 429);
});

test("the limits database holds no raw IP, Sales ID or Customer ID", async () => {
  const dbs = ready(); await ask(dbs, { salesId: "ORDER1", customerId: wrongId(1) });
  const rows = JSON.stringify(dbs.limits.prepare("SELECT * FROM verify_attempts").all());
  assert.equal(dbs.limits.prepare("SELECT COUNT(*) n FROM verify_attempts").get().n, 3);
  assert.doesNotMatch(rows, /203\.0\.113\.7|ORDER1|VM-CUS|000000000001/);
});

test("missing or broken limits refuse every customer request", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const env of [{ RATE_LIMIT_DB: undefined }, { INVENTORY_INTERNAL_TOKEN: undefined }]) {
    for (const mode of [{}, ROLLOUT]) {
      const result = await ask(ready(), good, { env: { ...env, ...mode } });
      assert.equal(result.status, 502);
      assert.equal(result.code, undefined);
    }
  }
  const dbs = ready(); dbs.limits.exec("DROP TABLE verify_attempts");
  assert.equal((await ask(dbs, good)).status, 502);
});

test("the internal endpoint still works with its token and no Customer ID or limits", async () => {
  const dbs = ready();
  const options = { handler: internalPost, headers: { Authorization: "Bearer t" }, env: { RATE_LIMIT_DB: undefined } };
  for (let i = 0; i < 50; i++) assert.equal((await ask(dbs, { salesId: "ORDER1" }, options)).code, "1357");
  assert.equal((await ask(dbs, { salesId: "ORDER1" }, { ...options, headers: { Authorization: "Bearer no" } })).status, 401);
});
