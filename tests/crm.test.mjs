// The link to a workshop's Valiance CRM, against a throwaway database and a stand-in CRM.
// Run with: npm test
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import EmbeddedPostgres from "embedded-postgres";

// Lets Node load the app's own files, which import each other as "@/lib/...".
registerHooks({
  resolve: (specifier, context, next) =>
    next(specifier.startsWith("@/") ? pathToFileURL(path.resolve(`${specifier.slice(2)}.ts`)).href : specifier, context),
});

const PORT = 54330;
const KEY = "k".repeat(32);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "halfshaft-crm-"));
const server = new EmbeddedPostgres({
  databaseDir: path.join(dir, "db"), user: "postgres", password: "local", port: PORT,
  persistent: true, // Deleted below, once it has shut down.
  initdbFlags: ["--encoding=UTF8", "--locale=C"], onLog: () => {}, onError: () => {},
});

const received = [];
let mode = "ok";
const fake = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const reply = (status, json) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(json));
  if (mode === "down") return reply(503, {});
  if (mode === "moved") return res.writeHead(302, { location: "/elsewhere" }).end();
  if (mode === "revoked" || req.headers.authorization !== `Bearer ${KEY}`) return reply(401, { error: "no" });
  if (req.method === "GET") return reply(200, { workshop: "Test Motors" });
  const plan = JSON.parse(body);
  if (mode === "refuse2" && plan.description === "Second") return reply(400, { error: "no", field: "description" });
  received.push(plan);
  reply(200, { ok: true });
});

let db, crm, plans, actions, closeDb;
let centre, other, first;
const quiet = console.error;

before(async () => {
  await server.initialise();
  await server.start();
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  process.env.DATABASE_URL = `postgres://postgres:local@localhost:${PORT}/postgres`;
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
  // On Windows the package kills Postgres outright, which can leave a worker holding the port.
  const pgCtl = path.resolve("node_modules/@embedded-postgres/windows-x64/native/bin/pg_ctl.exe");
  if (process.platform === "win32") {
    execFileSync(pgCtl, ["stop", "-D", path.join(dir, "db"), "-m", "fast", "-w", "-t", "20"], { stdio: "ignore" });
    server.process = undefined;
  } else await server.stop();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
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

test("a key is checked before it's saved", async () => {
  for (const bad of ["", "short", "demo_" + "x".repeat(27), "z".repeat(32)]) assert.equal((await crm.connectCrm(centre, bad)).ok, false);
  mode = "down";
  assert.match((await crm.connectCrm(centre, KEY)).error, /couldn't reach/);
  mode = "moved";
  assert.match((await crm.connectCrm(centre, KEY)).error, /couldn't reach/);
  mode = "ok";
  assert.equal(await crm.getCrmConnection(centre), undefined);
  assert.deepEqual(await crm.connectCrm(centre, ` ${KEY}\n`), { ok: true });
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
  await crm.connectCrm(centre, KEY);
  // The cancelled plan stays out: a new connection only gets plans still running.
  assert.equal(await crm.syncPlansToCrm(), 2);
});
