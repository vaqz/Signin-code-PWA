import test from "node:test";
import assert from "node:assert/strict";
import { onRequestPost as internalPost } from "../functions/api/internal/verify-order.js";
import { LIMITS, clientNetwork } from "../functions/lib/attempt-limits.js";
import { EMAIL, NOW, accessMail, api, order, send, setup } from "../test-support/harness.js";

const ipOf = (n) => `198.51.100.${n}`;
const OTP_KEY = "JBSWY3DPEHPK3PXPJBSWY3DP";

function signInMail(mail, to = EMAIL) {
  mail.prepare("INSERT INTO emails VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    "s1", "info@account.netflix.com", to, "Netflix sign-in code", NOW() - 30,
    "", "Enter this code to sign in 1357", 1);
}

function ready({ signIn = true } = {}) {
  const dbs = setup(); order(dbs.inv); accessMail(dbs.mail);
  if (signIn) signInMail(dbs.mail);
  return dbs;
}

const ask = async (dbs, salesId, options = {}) => {
  const response = await send(dbs, { body: { salesId }, fetchImpl: api().fetchImpl, ...options });
  return { status: response.status, retryAfter: Number(response.headers.get("Retry-After")), ...(await response.json()) };
};

// --- Order Number only, both retrieval paths -------------------------------

test("an Order Number alone retrieves a sign-in code first, then an access code", async () => {
  const signIn = await ask(ready(), "ORDER1");
  assert.equal(signIn.code, "1357");
  assert.equal(signIn.codeType, undefined);
  const access = await ask(ready({ signIn: false }), "ORDER1");
  assert.equal(access.code, "4821");
  assert.equal(access.codeType, "access");
});

test("shared account: each order gets only its own profile's access code", async () => {
  const dbs = ready({ signIn: false });
  order(dbs.inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: "c2", profile_name: "VM 2" });
  assert.equal((await ask(dbs, "ORDER1")).code, "4821");
  const { calls, fetchImpl } = api();
  assert.equal((await ask(dbs, "ORDER2", { fetchImpl })).code, undefined);
  assert.equal(calls.length, 0);
});

test("an order on another account gets no code from this one", async () => {
  const dbs = ready();
  order(dbs.inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: "c2", account_email: "two@example.com" });
  assert.equal((await ask(dbs, "ORDER2")).code, undefined);
});

// --- Generic answers -------------------------------------------------------

test("unknown, expired, refunded, unlinked and waiting orders all get the same answer", async () => {
  const cases = [null, {}, { legacy_status: "Expired" }, { renewal_decision: "refund" }, { expiry_date: "2020-01-01" },
    { expiry_date: "bad" }, { account_email: null }, { service_id: "dp" }, { archived_at: "2026-01-01" }];
  const answers = [];
  for (const fields of cases) {
    const dbs = setup(); if (fields) order(dbs.inv, fields);
    answers.push(JSON.stringify(await ask(dbs, "ORDER1")));
  }
  assert.equal(new Set(answers).size, 1);
  assert.doesNotMatch(answers[0], /expired|refund|ORDER1|@/i);
});

test("the cooldown pattern does not reveal whether an order exists either", async () => {
  const pattern = async (exists) => {
    const dbs = setup(); if (exists) order(dbs.inv);
    const seen = [];
    for (let i = 0; i < 13; i++) seen.push(JSON.stringify(await ask(dbs, "ORDER1", { ip: ipOf(i) })));
    return seen;
  };
  assert.deepEqual(await pattern(true), await pattern(false));
});

test("errors and logs contain no order, email, code or link", async (t) => {
  const logs = ["log", "warn", "error"].map((name) => t.mock.method(console, name, () => {}));
  const dbs = ready();
  const secret = `D1 failed for ${EMAIL} ORDER1 4821 https://www.netflix.com/x`;
  const broken = { prepare() { throw new Error(secret); } };
  const answers = [
    await ask(dbs, "ORDER1", { env: { MAIL_DB: broken } }),
    await ask(dbs, "ORDER1", { env: { INVENTORY_DB: broken } }),
    await ask(dbs, "ORDER1", { env: { RATE_LIMIT_DB: broken } }),
    await ask(ready({ signIn: false }), "ORDER1", { fetchImpl: async () => { throw new Error(secret); } })
  ];
  assert.deepEqual(answers.map((a) => a.status), [502, 502, 502, 200]);
  const seen = JSON.stringify([answers, logs.map((l) => l.mock.calls.map((c) => c.arguments.map(String)))]);
  assert.doesNotMatch(seen, /@|ORDER1|4821|https?:|D1 failed/);
  assert.ok(logs[2].mock.callCount() >= 4);
});

// --- Limits ----------------------------------------------------------------

test("guessing unknown Sales IDs from one IP is blocked; other IPs are unaffected", async () => {
  const dbs = ready();
  for (let i = 0; i < LIMITS.ip.max; i++) assert.equal((await ask(dbs, `9${i}`)).status, 200);
  const blocked = await ask(dbs, "ORDER1");
  assert.equal(blocked.status, 429);
  assert.equal(blocked.retryAfter, 900);
  assert.equal(blocked.code, undefined);
  assert.equal((await ask(dbs, "ORDER1", { ip: ipOf(1) })).code, "1357");
});

test("walking through real Sales IDs is blocked too, even though every guess works", async () => {
  const dbs = setup();
  for (let i = 0; i < 50; i++) order(dbs.inv, { id: `o${i}`, sales_id: `${10000 + i}`, otp_url: OTP_KEY });
  let codes = 0;
  for (let i = 0; i < 50; i++) if ((await ask(dbs, `${10000 + i}`)).code) codes++;
  assert.equal(codes, LIMITS.ip.max);
});

test("repeated failures on one Sales ID are blocked across IPs", async () => {
  const dbs = setup(); order(dbs.inv);
  for (let i = 0; i < LIMITS.order.max; i++) assert.equal((await ask(dbs, "ORDER1", { ip: ipOf(i) })).status, 200);
  // Different spelling of the same Sales ID is still the same Sales ID.
  const blocked = await ask(dbs, " order1 ", { ip: ipOf(99) });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.retryAfter, 300);
  assert.equal((await ask(dbs, "ORDER2", { ip: ipOf(99) })).status, 200);
});

test("a customer can try while waiting for the email, and successes do not count against the order", async () => {
  const dbs = setup(); order(dbs.inv);
  for (let i = 0; i < 5; i++) assert.equal((await ask(dbs, "ORDER1")).status, 200);
  signInMail(dbs.mail);
  for (let i = 0; i < 20; i++) assert.equal((await ask(dbs, "ORDER1")).code, "1357");
});

test("every kind of success is given back to the Sales ID", async () => {
  const totp = setup(); order(totp.inv, { otp_url: OTP_KEY });
  for (const dbs of [totp, ready(), ready({ signIn: false })]) {
    for (let i = 0; i < 15; i++) assert.ok((await ask(dbs, "ORDER1")).code);
  }
});

test("parallel guesses cannot get past either limit", async () => {
  const dbs = setup();
  const sameOrder = await Promise.all(Array.from({ length: 30 }, (_, i) => ask(dbs, "ORDER1", { ip: ipOf(i) })));
  assert.equal(sameOrder.filter((r) => r.status === 200).length, LIMITS.order.max);
  const sameIp = await Promise.all(Array.from({ length: 60 }, (_, i) => ask(dbs, `5${i}`)));
  assert.equal(sameIp.filter((r) => r.status === 200).length, LIMITS.ip.max);
});

test("cooldowns grow, end on time, are not extended by retrying, and reset after a quiet day", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (const [kind, cooldowns, salesId, ip] of [
    ["order", [300, 900, 3600, 3600], () => "ORDER1", (i) => `192.0.2.${i}`],
    ["ip", [900, 3600, 21600, 86400, 86400], (i) => `A${i}`, () => "192.0.2.1"]
  ]) {
    const dbs = setup(); let n = 0;
    const other = kind === "order" ? "ip" : "order";
    const untilBlocked = async () => {
      for (let i = 0; i < 60; i++, n++) {
        const result = await ask(dbs, salesId(n), { ip: ip(n % 250) });
        if (result.status === 429) return result.retryAfter;
        dbs.limits.exec(`DELETE FROM verify_attempts WHERE bucket LIKE '${other}:%'`);
      }
    };
    for (const expected of cooldowns) {
      assert.equal(await untilBlocked(), expected);
      t.mock.timers.tick((expected - 60) * 1000);
      assert.equal((await ask(dbs, salesId(n), { ip: ip(n % 250) })).retryAfter, 60);
      t.mock.timers.tick(60 * 1000);
    }
    t.mock.timers.tick(25 * 3600 * 1000);
    assert.equal(await untilBlocked(), cooldowns[0]);
  }
});

test("malformed requests count towards the IP limit", async () => {
  const dbs = ready();
  for (let i = 0; i < LIMITS.ip.max; i++) assert.equal((await send(dbs, { body: null })).status, 400);
  assert.equal((await ask(dbs, "ORDER1")).status, 429);
});

test("one IPv6 /64 counts as one connection", async () => {
  assert.equal(clientNetwork("2001:db8:1:2:aaaa::1"), clientNetwork("2001:0db8:0001:0002:bbbb:1:2:3"));
  assert.notEqual(clientNetwork("2001:db8:1:2::1"), clientNetwork("2001:db8:1:3::1"));
  assert.equal(clientNetwork("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(clientNetwork("203.0.113.7"), "203.0.113.7");
});

test("the limits database holds no raw IP or Sales ID", async () => {
  const dbs = ready(); await ask(dbs, "ORDER1");
  const rows = dbs.limits.prepare("SELECT * FROM verify_attempts").all();
  assert.equal(rows.length, 2);
  assert.doesNotMatch(JSON.stringify(rows), /203\.0\.113\.7|ORDER1/);
});

test("missing or broken limits refuse every customer request", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const env of [{ RATE_LIMIT_DB: undefined }, { INVENTORY_INTERNAL_TOKEN: undefined }]) {
    const result = await ask(ready(), "ORDER1", { env });
    assert.equal(result.status, 502);
    assert.equal(result.code, undefined);
  }
  const dbs = ready(); dbs.limits.exec("DROP TABLE verify_attempts");
  assert.equal((await ask(dbs, "ORDER1")).status, 502);
});

// --- Internal endpoint -----------------------------------------------------

test("the internal endpoint is not limited and needs no limits database", async () => {
  const dbs = ready();
  const options = { handler: internalPost, headers: { Authorization: "Bearer t" }, env: { RATE_LIMIT_DB: undefined } };
  for (let i = 0; i < 50; i++) assert.equal((await ask(dbs, "ORDER1", options)).code, "1357");
  assert.equal((await ask(dbs, "ORDER1", { ...options, headers: { Authorization: "Bearer no" } })).status, 401);
});
