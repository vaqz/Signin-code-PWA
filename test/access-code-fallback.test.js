import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { onRequestPost } from "../functions/api/verify-order.js";
import { onRequestPost as internalPost } from "../functions/api/internal/verify-order.js";
import { retrieveAccessCode } from "../functions/lib/access-code.js";

// Real SQLite behind the small part of the D1 API the functions use.
function d1(db) {
  return {
    prepare(sql) {
      let args = [];
      const statement = {
        bind(...values) { args = values; return statement; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async all() { return { results: db.prepare(sql).all(...args) }; }
      };
      return statement;
    }
  };
}

const NOW = () => Math.floor(Date.now() / 1000);
const EMAIL = "acct_one@example.com";

function setup() {
  const inv = new DatabaseSync(":memory:");
  inv.exec(`
    CREATE TABLE services (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE customer_profiles (id TEXT PRIMARY KEY, is_vip INTEGER);
    CREATE TABLE inventory_profile_lifecycle (inventory_id TEXT PRIMARY KEY, state TEXT);
    CREATE TABLE inventory (id TEXT PRIMARY KEY, sales_id TEXT, service_id TEXT, account_email TEXT,
      profile_name TEXT, otp_url TEXT, expiry_date TEXT, original_start_date TEXT, term_months INTEGER,
      legacy_status TEXT, renewal_decision TEXT, is_vip INTEGER, customer_profile_id TEXT, archived_at TEXT,
      master_account_id TEXT);
    INSERT INTO services VALUES ('nf', 'NETX SH'), ('dp', 'Disney');
  `);
  const mail = new DatabaseSync(":memory:");
  mail.exec(`CREATE TABLE emails (id TEXT PRIMARY KEY, from_address TEXT, to_address TEXT, subject TEXT,
    received_at INTEGER, html_content TEXT, text_content TEXT, is_public INTEGER)`);
  return { inv, mail };
}

function order(inv, fields = {}) {
  const row = {
    id: "o1", sales_id: "ORDER1", service_id: "nf", account_email: EMAIL, profile_name: "VM 1",
    otp_url: null, expiry_date: "2099-01-01", original_start_date: null, term_months: 1,
    legacy_status: "Active", renewal_decision: "pending", is_vip: 0, customer_profile_id: "c1",
    archived_at: null, ...fields
  };
  const keys = Object.keys(row);
  inv.prepare(`INSERT INTO inventory (${keys}) VALUES (${keys.map(() => "?")})`).run(...Object.values(row));
}

function accessMail(mail, { id = "m1", to = EMAIL, profile = "VM 1", age = 60, text, isPublic = 1 } = {}) {
  mail.prepare("INSERT INTO emails VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    id, "info@account.netflix.com", to, "Your Netflix temporary access code", NOW() - age,
    `<p>Hi <span>${profile}</span>,</p>`, text ?? "Get your code", isPublic
  );
}

function api(response = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const body = { status: "success", accessCode: "4821", profile: "VM 1", ...response };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { calls, fetchImpl };
}

const retrieve = ({ inv, mail }, fetchImpl, salesId = "ORDER1") =>
  retrieveAccessCode({ inventoryDb: d1(inv), mailDb: d1(mail), salesId, fetchImpl, wait: async () => {} });

async function call(dbs, fetchImpl, { handler = onRequestPost, headers = {}, env = {} } = {}) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    const response = await handler({
      request: new Request("https://ss.vaqzmobiz.com/api/verify-order", {
        method: "POST", headers, body: JSON.stringify({ salesId: "order1" })
      }),
      env: { INVENTORY_DB: d1(dbs.inv), MAIL_DB: d1(dbs.mail), ...env }
    });
    return await response.json();
  } finally {
    globalThis.fetch = original;
  }
}

test("returns the access code when there is no sign-in code", async () => {
  const dbs = setup(); order(dbs.inv); accessMail(dbs.mail);
  const { calls, fetchImpl } = api();
  const body = await call(dbs, fetchImpl);
  assert.equal(body.code, "4821");
  assert.equal(body.codeType, "access");
  assert.deepEqual(calls, ["https://api.vaqzmobiz.com/api/access-codes/m1/retrieve"]);
});

test("a sign-in code wins and no access code is retrieved", async () => {
  const dbs = setup(); order(dbs.inv); accessMail(dbs.mail);
  dbs.mail.prepare("INSERT INTO emails VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    "s1", "info@account.netflix.com", EMAIL, "Netflix sign-in code", NOW() - 30,
    "", "Enter this code to sign in 1357", 1);
  const { calls, fetchImpl } = api();
  const body = await call(dbs, fetchImpl);
  assert.equal(body.code, "1357");
  assert.equal(body.codeType, undefined);
  assert.equal(calls.length, 0);
});

test("fails when neither method finds anything", async () => {
  const dbs = setup(); order(dbs.inv);
  const body = await call(dbs, api().fetchImpl);
  assert.equal(body.code, null);
  assert.match(body.message, /sign-in or access code/);
});

for (const [name, fields] of [
  ["expired", { legacy_status: "Expired" }],
  ["refunded", { renewal_decision: "refund" }],
  ["past expiry", { expiry_date: "2020-01-01" }]
]) {
  test(`${name} orders never reach access-code retrieval`, async () => {
    const dbs = setup(); order(dbs.inv, fields); accessMail(dbs.mail);
    const { calls, fetchImpl } = api();
    const body = await call(dbs, fetchImpl);
    assert.equal(body.verified, false);
    assert.equal(calls.length, 0);
  });
}

test("non-Netflix orders on the same email get no Netflix code", async () => {
  const dbs = setup(); order(dbs.inv, { service_id: "dp" }); accessMail(dbs.mail);
  const { calls, fetchImpl } = api();
  const body = await call(dbs, fetchImpl);
  assert.equal(body.code, null);
  assert.equal(body.message, "No recent sign-in code found. Please request a new code and try again.");
  assert.equal(calls.length, 0);
});

test("the internal endpoint does not use the fallback", async () => {
  const dbs = setup(); order(dbs.inv); accessMail(dbs.mail);
  const { calls, fetchImpl } = api();
  const body = await call(dbs, fetchImpl, {
    handler: internalPost, headers: { Authorization: "Bearer t" }, env: { INVENTORY_INTERNAL_TOKEN: "t" }
  });
  assert.equal(body.code, null);
  assert.equal(calls.length, 0);
});

// Each case must return nothing AND leave every one-time link untouched.
const refused = {
  "another customer shares the same email and profile": ({ inv, mail }) => {
    order(inv); order(inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: "c2" }); accessMail(mail);
  },
  "shared account with blank profile name": ({ inv, mail }) => {
    order(inv, { profile_name: " " });
    order(inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: "c2", profile_name: "VM 2" });
    accessMail(mail);
  },
  "an expired order still on the profile counts as sharing": ({ inv, mail }) => {
    order(inv); order(inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: "c2", legacy_status: "Expired" });
    accessMail(mail);
  },
  "shared profile with unknown customers": ({ inv, mail }) => {
    order(inv, { customer_profile_id: null });
    order(inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: null }); accessMail(mail);
  },
  "shared profile hidden by stray whitespace in the stored email": ({ inv, mail }) => {
    order(inv); order(inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: "c2", account_email: `${EMAIL}\t\n` });
    accessMail(mail);
  },
  "shared profile on the same master account under another email": ({ inv, mail }) => {
    order(inv, { master_account_id: "m" });
    order(inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: "c2", master_account_id: "m", account_email: "" });
    accessMail(mail);
  },
  "email is for a different account": ({ inv, mail }) => { order(inv); accessMail(mail, { to: "other@example.com" }); },
  "address only partly matches": ({ inv, mail }) => {
    order(inv); accessMail(mail, { to: "x@fwd.test", text: `to x.${EMAIL}` });
  },
  "forwarded mail names two Netflix accounts": ({ inv, mail }) => {
    order(inv); order(inv, { id: "o2", sales_id: "ORDER2", account_email: "two@example.com" });
    accessMail(mail, { to: "x@fwd.test", text: `${EMAIL} two@example.com` });
  },
  "email is older than 15 minutes": ({ inv, mail }) => { order(inv); accessMail(mail, { age: 16 * 60 }); },
  "email is private": ({ inv, mail }) => { order(inv); accessMail(mail, { isPublic: 0 }); },
  "another customer on the account has no profile recorded": ({ inv, mail }) => {
    order(inv); order(inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: "c2", profile_name: "" });
    accessMail(mail);
  },
  "another order on the account has no customer identity": ({ inv, mail }) => {
    order(inv); order(inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: null, profile_name: "VM 2" });
    accessMail(mail);
  },
  "whitespace-only customer IDs are not a shared identity": ({ inv, mail }) => {
    order(inv, { customer_profile_id: " " });
    order(inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: " ", profile_name: "VM 2" });
    accessMail(mail);
  },
  "shared profile hidden by an invisible character": ({ inv, mail }) => {
    order(inv); order(inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: "c2", profile_name: "VM\u200b 1" });
    accessMail(mail);
  },
  "order was archived": ({ inv, mail }) => { order(inv, { archived_at: "2026-01-01" }); accessMail(mail); },
  "order was released": ({ inv, mail }) => {
    order(inv); inv.exec("INSERT INTO inventory_profile_lifecycle VALUES ('o1', 'released')"); accessMail(mail);
  }
};
for (const [name, arrange] of Object.entries(refused)) {
  test(`refuses: ${name}`, async () => {
    const dbs = setup(); arrange(dbs);
    const { calls, fetchImpl } = api();
    assert.equal(await retrieve(dbs, fetchImpl), null);
    assert.equal(calls.length, 0);
  });
}

test("allows one customer holding two orders, and forwarded mail", async () => {
  const dbs = setup(); order(dbs.inv); order(dbs.inv, { id: "o2", sales_id: "ORDER2" });
  accessMail(dbs.mail, { to: "x@fwd.test", text: `Sent to ${EMAIL}.` });
  assert.equal(await retrieve(dbs, api().fetchImpl), "4821");
});


test("email-only matching works when the account has one customer, even with a blank profile", async () => {
  const dbs = setup(); order(dbs.inv, { profile_name: " " });
  accessMail(dbs.mail, { profile: "A different display name" });
  const { calls, fetchImpl } = api({ profile: "A different display name" });
  assert.equal(await retrieve(dbs, fetchImpl), "4821");
  assert.equal(calls.length, 1);
});

test("email-only matching works for one customer with multiple orders", async () => {
  const dbs = setup();
  order(dbs.inv);
  order(dbs.inv, { id: "o2", sales_id: "ORDER2" });
  accessMail(dbs.mail, { profile: "VM 2" });
  assert.equal(await retrieve(dbs, api({ profile: "VM 2" }).fetchImpl), "4821");
});

test("shared account matches the correct distinct profile", async () => {
  const dbs = setup();
  order(dbs.inv);
  order(dbs.inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: "c2", profile_name: "VM 2" });
  accessMail(dbs.mail, { profile: "VM 1" });
  assert.equal(await retrieve(dbs, api().fetchImpl), "4821");
});

test("shared account refuses when customer identity is unknown", async () => {
  const dbs = setup();
  order(dbs.inv, { customer_profile_id: null });
  order(dbs.inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: "c2", profile_name: "VM 2" });
  accessMail(dbs.mail);
  const { calls, fetchImpl } = api();
  assert.equal(await retrieve(dbs, fetchImpl), null);
  assert.equal(calls.length, 0);
});

test("only the newest matching email is retrieved, even if it fails", async () => {
  const dbs = setup(); order(dbs.inv);
  accessMail(dbs.mail, { id: "old", age: 600 }); accessMail(dbs.mail, { id: "new", age: 30 });
  const { calls, fetchImpl } = api({ status: "failed", accessCode: null });
  assert.equal(await retrieve(dbs, fetchImpl), null);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/new\/retrieve$/);
});

test("waits briefly while another request holds the claim", async () => {
  const dbs = setup(); order(dbs.inv); accessMail(dbs.mail);
  let count = 0;
  const fetchImpl = async () => new Response(JSON.stringify(++count < 3
    ? { status: "processing", profile: "VM 1" }
    : { status: "success", accessCode: "4821", profile: "VM 1" }));
  assert.equal(await retrieve(dbs, fetchImpl), "4821");
  assert.equal(count, 3);
});

test("shared-account response for another profile is rejected, and API errors are safe", async () => {
  const dbs = setup();
  order(dbs.inv);
  order(dbs.inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: "c2", profile_name: "VM 2" });
  accessMail(dbs.mail, { profile: "VM 1" });
  assert.equal(await retrieve(dbs, api({ profile: "VM 2" }).fetchImpl), null);
  assert.equal(await retrieve(dbs, async () => { throw new Error("down"); }), null);
});

// Body wording follows the real Netflix template; all values are invented.
const TEMPLATE = "Your temporary access code\n\nHi VM 1234,\n\nWe received a request.\n\nGet Code\n[https://www.netflix.com/account/travel/verify?nftoken=x]";

test("digits in an access-code email are not mistaken for a sign-in code", async () => {
  const dbs = setup(); order(dbs.inv, { profile_name: "VM 1234" });
  accessMail(dbs.mail, { profile: "VM 1234", text: TEMPLATE });
  const body = await call(dbs, api({ profile: "VM 1234" }).fetchImpl);
  assert.equal(body.code, "4821");
  assert.equal(body.codeType, "access");
});

test("an older sign-in code still wins over a newer access-code email", async () => {
  const dbs = setup(); order(dbs.inv, { profile_name: "VM 1234" });
  accessMail(dbs.mail, { profile: "VM 1234", text: TEMPLATE, age: 10 });
  dbs.mail.prepare("INSERT INTO emails VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    "s1", "info@account.netflix.com", EMAIL, "Netflix sign-in code", NOW() - 120,
    "", "Enter this code to sign in 1357", 1);
  const { calls, fetchImpl } = api();
  const body = await call(dbs, fetchImpl);
  assert.equal(body.code, "1357");
  assert.equal(calls.length, 0);
});

test("released customers free the account for the remaining customer", async () => {
  const dbs = setup(); order(dbs.inv);
  order(dbs.inv, { id: "o2", sales_id: "ORDER2", customer_profile_id: "c2" });
  dbs.inv.exec("INSERT INTO inventory_profile_lifecycle VALUES ('o2', 'released')");
  accessMail(dbs.mail);
  assert.equal(await retrieve(dbs, api().fetchImpl), "4821");
});

test("the customer response exposes only the code, never mailbox details", async () => {
  const dbs = setup(); order(dbs.inv); accessMail(dbs.mail);
  const body = await call(dbs, api({ link: "https://www.netflix.com/secret", message: "x" }).fetchImpl);
  assert.deepEqual(Object.keys(body).sort(), ["code", "codeType", "message", "ok", "verified"]);
  assert.doesNotMatch(JSON.stringify(body), /@|https?:|m1|VM/);
});
