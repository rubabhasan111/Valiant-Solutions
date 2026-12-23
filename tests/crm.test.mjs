// The link to a workshop's Valiance CRM, against a throwaway database and a stand-in CRM.
// Run with: npm test
import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import { startDatabase } from "./setup.mjs";

const KEY = "k".repeat(32);

const received = [];
let mode = "ok";
let planOpen = true;
const fake = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const reply = (status, json) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(json));
  if (mode === "down") return reply(503, {});
  if (mode === "revoked" || req.headers.authorization !== `Bearer ${KEY}`) return reply(401, { error: "no" });
  const plan = JSON.parse(body);
  if (req.url === "/api/open") return reply(200, { open: planOpen, app: plan.app });
  if (mode === "refuse2" && plan.description === "Second") return reply(400, { error: "no", field: "description" });
  received.push(plan);
  reply(200, { ok: true });
});

let stopDatabase, db, crm, plans, actions, closeDb;
let centre, other, first;
const quiet = console.error;

before(async () => {
  stopDatabase = await startDatabase(54330);
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  process.env.VALIANCE_URL = `http://127.0.0.1:${fake.address().port}`;
  console.error = () => {}; // Expected failures are logged.
  ({ db, closeDb } = await import("../lib/db.ts"));
  crm = await import("../lib/crm.ts");
  plans = await import("../lib/plans.ts");
  actions = await import("../lib/plan-actions.ts");
  for (const name of ["one", "two"]) {
    const row = await db.one("INSERT INTO service_centres (name, email) VALUES ($1, $2) RETURNING id", [name, `${name}@example.com`]);
    if (name === "one") centre = row.id;
    else other = row.id;
  }
  first = await newPlan(centre, "First", "a@example.com");
});

after(async () => {
  console.error = quiet;
  await closeDb?.();
  fake.close();
  await stopDatabase?.();
});

const newPlan = (centreId, description, email) =>
  plans.createPlan(
    centreId,
    { fullName: "Ana Test", email, phone: "+61412345678", vehicleRego: "abc 12" },
    { description, totalCents: 100000, instalmentCount: 3, frequency: "weekly", startDate: "2030-01-07" },
  );
const problem = async () => (await crm.getCrmConnection(centre)).problem;

test("nothing is sent before a workshop connects", async () => {
  assert.equal(await crm.syncPlansToCrm(), 0);
  assert.equal(received.length, 0);
});

test("a workshop whose Valiance plan has ended can't start new plans, but an outage never stops one", async () => {
  assert.equal(await crm.canStartPlans(centre), true, "not connected, so not billed there");
  await crm.saveCrmKey(centre, KEY, "Test Motors");
  assert.equal(await crm.canStartPlans(centre), true);
  planOpen = false;
  assert.equal(await crm.canStartPlans(centre), false);
  assert.equal(await crm.canStartPlans(other), true);
  mode = "down";
  assert.equal(await crm.canStartPlans(centre), true);
  mode = "ok";
  planOpen = true;
});

test("the key is saved, and never read back out", async () => {
  await crm.saveCrmKey(centre, KEY, "Test Motors");
  const connection = await crm.getCrmConnection(centre);
  assert.equal(connection.workshop_name, "Test Motors");
  assert.ok(!JSON.stringify(connection).includes(KEY));
});

test("a plan is sent once, then only when something changes", async () => {
  await newPlan(other, "Not connected", "b@example.com");
  assert.equal(await crm.syncPlansToCrm(), 1);
  assert.equal(await crm.syncPlansToCrm(), 0);
  const { as_of, ...plan } = received[0];
  assert.ok(Date.parse(as_of));
  assert.deepEqual(plan, {
    ref: first, status: "draft", description: "First", name: "Ana Test", phone: "+61412345678", email: "a@example.com", plate: "abc 12",
    total: 100000, payments: 3, paid: 0, payments_paid: 0, late: false, next_on: null, next: null,
  });

  await db.run("UPDATE payment_plans SET status = 'active' WHERE id = $1", [first]);
  await crm.syncPlansToCrm(centre);
  assert.deepEqual([received.at(-1).status, received.at(-1).next_on], ["active", "2030-01-07"]);
  assert.ok(received.at(-1).next > 33000);
});

test("a failed payment stays late while it's tried again, then clears", async () => {
  const set = (text) => db.run(`UPDATE instalments SET ${text} WHERE payment_plan_id = $1 AND sequence = 1`, [first]);
  const late = async () => (await crm.syncPlansToCrm(centre), received.at(-1).late);
  await set("status = 'processing', attempt_count = 1");
  assert.equal(await late(), false);
  await set("status = 'failed', next_retry_on = '2030-01-09'");
  assert.equal(await late(), true);
  assert.equal(received.at(-1).next_on, "2030-01-09");
  await set("status = 'processing', attempt_count = 2");
  assert.equal(await late(), true);
  await set("status = 'paid'");
  assert.equal(await late(), false);
  assert.deepEqual([received.at(-1).payments_paid, received.at(-1).next_on], [1, "2030-01-14"]);
});

test("anything missed while the CRM is down goes out later", async () => {
  mode = "down";
  assert.deepEqual(await actions.cancelPlan(centre, first), { ok: true });
  assert.equal(await crm.syncPlansToCrm(), 0);
  assert.equal(await problem(), "unreachable");
  mode = "ok";
  assert.equal(await crm.syncPlansToCrm(), 1);
  assert.equal(received.at(-1).status, "cancelled");
  assert.equal(await problem(), null);
});

test("one refused plan doesn't hold up the rest", async () => {
  await newPlan(centre, "Second", "c@example.com");
  await newPlan(centre, "Third", "d@example.com");
  mode = "refuse2";
  assert.equal(await crm.syncPlansToCrm(), 1);
  assert.equal(received.at(-1).description, "Third");
  assert.equal(await problem(), "refused");
  mode = "ok";
  assert.equal(await crm.syncPlansToCrm(), 1);
});

test("a replaced key is reported, and reconnecting sends running plans again", async () => {
  mode = "revoked";
  await db.run("UPDATE payment_plans SET description = 'Second, changed' WHERE description = 'Second'");
  assert.equal(await crm.syncPlansToCrm(), 0);
  assert.equal(await problem(), "key");
  mode = "ok";
  await crm.disconnectCrm(centre);
  assert.equal(await crm.syncPlansToCrm(), 0);
  await crm.saveCrmKey(centre, KEY, "Test Motors");
  // The cancelled plan stays out: a new connection only gets plans still running.
  assert.equal(await crm.syncPlansToCrm(), 2);
});
