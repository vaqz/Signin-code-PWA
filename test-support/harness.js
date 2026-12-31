import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { onRequestPost } from "../functions/api/verify-order.js";
import { retrieveAccessCode } from "../functions/lib/access-code.js";

// Real SQLite behind the small part of the D1 API the functions use.
export function d1(db) {
  return {
    prepare(sql) {
      let args = [];
      const statement = {
        bind(...values) { args = values; return statement; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async run() { return db.prepare(sql).run(...args); }
      };
      return statement;
    }
  };
}

export const NOW = () => Math.floor(Date.now() / 1000);
export const EMAIL = "acct_one@example.com";
// Invented Customer IDs in the real format.
export const CODES = { c1: "VM-CUS-A1B2C3D4E5F6", c2: "VM-CUS-0F1E2D3C4B5A" };

export function setup() {
  const inv = new DatabaseSync(":memory:");
  inv.exec(`
    CREATE TABLE services (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE customer_profiles (id TEXT PRIMARY KEY, is_vip INTEGER, customer_code TEXT);
    CREATE TABLE inventory_profile_lifecycle (inventory_id TEXT PRIMARY KEY, state TEXT);
    CREATE TABLE inventory (id TEXT PRIMARY KEY, sales_id TEXT, service_id TEXT, account_email TEXT,
      profile_name TEXT, otp_url TEXT, expiry_date TEXT, original_start_date TEXT, term_months INTEGER,
      legacy_status TEXT, renewal_decision TEXT, is_vip INTEGER, customer_profile_id TEXT, archived_at TEXT,
      master_account_id TEXT);
    INSERT INTO services VALUES ('nf', 'NETX SH'), ('dp', 'Disney');
    INSERT INTO customer_profiles VALUES ('c1', 0, '${CODES.c1}'), ('c2', 0, '${CODES.c2}'), ('c3', 0, NULL);
  `);
  const mail = new DatabaseSync(":memory:");
  mail.exec(`CREATE TABLE emails (id TEXT PRIMARY KEY, from_address TEXT, to_address TEXT, subject TEXT,
    received_at INTEGER, html_content TEXT, text_content TEXT, is_public INTEGER)`);
  const limits = new DatabaseSync(":memory:");
  limits.exec(readFileSync(new URL("../migrations/rate-limit/0001_verify_attempts.sql", import.meta.url), "utf8"));
  return { inv, mail, limits };
}

export function order(inv, fields = {}) {
  const row = {
    id: "o1", sales_id: "ORDER1", service_id: "nf", account_email: EMAIL, profile_name: "VM 1",
    otp_url: null, expiry_date: "2099-01-01", original_start_date: null, term_months: 1,
    legacy_status: "Active", renewal_decision: "pending", is_vip: 0, customer_profile_id: "c1",
    archived_at: null, ...fields
  };
  const keys = Object.keys(row);
  inv.prepare(`INSERT INTO inventory (${keys}) VALUES (${keys.map(() => "?")})`).run(...Object.values(row));
}

export function accessMail(mail, { id = "m1", to = EMAIL, profile = "VM 1", age = 60, text, isPublic = 1 } = {}) {
  mail.prepare("INSERT INTO emails VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    id, "info@account.netflix.com", to, "Your Netflix temporary access code", NOW() - age,
    `<p>Hi <span>${profile}</span>,</p>`, text ?? "Get your code", isPublic
  );
}

export function api(response = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const body = { status: "success", accessCode: "4821", profile: "VM 1", ...response };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { calls, fetchImpl };
}

export const retrieve = ({ inv, mail }, fetchImpl, salesId = "ORDER1") =>
  retrieveAccessCode({ inventoryDb: d1(inv), mailDb: d1(mail), salesId, fetchImpl, wait: async () => {} });

/** POST to the endpoint and return the whole response. */
export async function send(dbs, { body, ip = "203.0.113.7", fetchImpl = async () => { throw new Error("no network"); },
  handler = onRequestPost, headers = {}, env = {} } = {}) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await handler({
      request: new Request("https://ss.vaqzmobiz.com/api/verify-order", {
        method: "POST", headers: { "CF-Connecting-IP": ip, ...headers }, body: JSON.stringify(body)
      }),
      env: {
        INVENTORY_DB: d1(dbs.inv), MAIL_DB: d1(dbs.mail), RATE_LIMIT_DB: d1(dbs.limits),
        INVENTORY_INTERNAL_TOKEN: "t", ...env
      }
    });
  } finally {
    globalThis.fetch = original;
  }
}

/** A correctly verified customer request; returns the parsed answer. */
export async function call(dbs, fetchImpl, options = {}) {
  const response = await send(dbs, { body: { salesId: "order1", customerId: CODES.c1 }, fetchImpl, ...options });
  return await response.json();
}
