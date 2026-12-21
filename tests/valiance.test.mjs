// Logging in with Valiance: who gets which login here, joining an existing one, and losing
// access on leaving the team. Against a throwaway database and a stand-in Valiance.
import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import { startDatabase } from "./setup.mjs";

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const person = (n, over = {}) => ({
  user_id: uuid(n), email: `p${n}@example.com`, name: `Person ${n}`, role: "owner", workshop_id: uuid(900), workshop: "Test Motors",
  phone: "0400000000", grant: `g${n}`.padEnd(32, "x"), ...over,
});

let answer = {};
let status = 200;
let asked = 0;
const fake = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  asked += 1;
  assert.equal(JSON.parse(body).app, "payment-plans");
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(answer));
});

let stopDatabase, db, closeDb, v, hash;
const quiet = console.error;

before(async () => {
  stopDatabase = await startDatabase(54331);
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  process.env.VALIANCE_URL = `http://127.0.0.1:${fake.address().port}`;
  console.error = () => {};
  ({ db, closeDb } = await import("../lib/db.ts"));
  v = await import("../lib/valiance.ts");
  ({ hashSessionToken: hash } = await import("../lib/auth/tokens.ts"));
});

after(async () => {
  console.error = quiet;
  await closeDb?.();
  fake.close();
  await stopDatabase?.();
});

const signIn = (who, mode = "login", current = null) => v.signInFromValiance(who, mode, current);
const user = (id) => db.one("SELECT u.*, m.role, m.service_centre_id FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.id = $1", [id]);
async function oldWorkshop(name, email, role = "owner", centre) {
  centre ??= (await db.one("INSERT INTO service_centres (name, email) VALUES ($1, $2) RETURNING id", [name, `shop-${email}`])).id;
  const { id } = await db.one("INSERT INTO users (name, email, password_hash) VALUES ('Old', $1, 'hash') RETURNING id", [email]);
  await db.run("INSERT INTO memberships (user_id, service_centre_id, role) VALUES ($1, $2, $3)", [id, centre, role]);
  return { centre, id };
}
const session = async (userId, token) =>
  db.run("INSERT INTO user_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '1 day')", [hash(token), userId]);
const makeStale = (userId, age = "11 minutes") =>
  db.run("UPDATE users SET valiance_checked_at = now() - $2::interval WHERE id = $1", [userId, age]);

test("a new workshop is only created when its owner asks", async () => {
  assert.deepEqual(await signIn(person(1)), { problem: "choose" });
  assert.deepEqual(await signIn(person(2, { role: "front_desk" }), "new"), { problem: "ask-owner" });
  assert.equal((await db.one("SELECT count(*)::int AS n FROM users")).n, 0);

  const { userId, centreId } = await signIn(person(1, { key: "k".repeat(32) }), "new");
  const row = await user(userId);
  assert.deepEqual([row.role, row.password_hash, row.email], ["owner", null, "p1@example.com"]);
  assert.equal((await db.one("SELECT name FROM service_centres WHERE id = $1", [centreId])).name, "Test Motors");
  assert.equal((await db.one("SELECT api_key FROM crm_connections WHERE service_centre_id = $1", [centreId])).api_key, "k".repeat(32));
  assert.deepEqual(await signIn(person(1)), { userId, centreId });
});

test("the team gets in with their role, and it follows Valiance", async () => {
  const { userId } = await signIn(person(2, { role: "mechanic" }));
  assert.equal((await user(userId)).role, "staff");
  await signIn(person(2, { role: "owner" }));
  assert.equal((await user(userId)).role, "owner");
});

test("an email match alone never opens an existing login", async () => {
  const old = await oldWorkshop("Old Shop", "p10@example.com");
  const who = person(10, { workshop_id: uuid(910) });
  for (const mode of ["login", "new"]) assert.deepEqual(await signIn(who, mode), { problem: "has-login" });
  assert.deepEqual(await signIn(who, "link"), { problem: "has-login" });
  assert.equal((await user(old.id)).valiance_user_id, null);

  // Someone in another workshop can't get in, or be taken over, by email either.
  assert.deepEqual(await signIn(person(10, { role: "front_desk" })), { problem: "other-workshop" });
});

test("joining needs an owner's login on both, and keeps the plans and password", async () => {
  const old = await oldWorkshop("Joined Shop", "boss@example.com");
  const staff = await oldWorkshop("", "desk@example.com", "staff", old.centre);
  const who = person(20, { workshop_id: uuid(920) });
  assert.deepEqual(await signIn(who, "link", staff.id), { problem: "not-owner" });
  assert.deepEqual(await signIn({ ...who, role: "front_desk" }, "link", old.id), { problem: "not-owner" });
  assert.deepEqual(await signIn(who, "link", old.id), { userId: old.id, centreId: old.centre });
  const row = await user(old.id);
  assert.deepEqual([row.email, row.password_hash, row.valiance_user_id], ["boss@example.com", "hash", uuid(20)]);
  assert.deepEqual(await signIn(who), { userId: old.id, centreId: old.centre });

  // Already joined: a different Valiance workshop can't take it.
  assert.deepEqual(await signIn(person(21, { workshop_id: uuid(921) }), "link", old.id), { problem: "other-workshop" });

  // A colleague's old login becomes theirs, and the password nobody checked stops working.
  await session(staff.id, "staff-session");
  const joined = await signIn(person(22, { email: "desk@example.com", role: "front_desk", workshop_id: uuid(920) }));
  assert.equal(joined.userId, staff.id);
  assert.equal((await user(staff.id)).password_hash, null);
  assert.equal(await v.userForSession("staff-session"), null);
});

test("taking someone off the team ends their access within minutes, until they're back", async () => {
  const who = person(30, { role: "front_desk" });
  const { userId } = await signIn(who);
  await session(userId, "s30");
  asked = 0;
  assert.equal((await v.userForSession("s30")).id, userId);
  assert.equal(asked, 0);

  await makeStale(userId);
  answer = { active: true, ...who, role: "owner" };
  assert.equal((await v.userForSession("s30")).valiance, true);
  assert.equal((await user(userId)).role, "owner");
  await v.userForSession("s30");
  assert.equal(asked, 1);

  await makeStale(userId);
  answer = { active: false };
  assert.equal(await v.userForSession("s30"), null);
  answer = { active: true, ...who };
  assert.equal(await v.userForSession("s30"), null);
  await signIn(who);
  assert.equal((await v.userForSession("s30")).id, userId);

  // Moved to another workshop's team.
  await makeStale(userId);
  answer = { active: true, ...who, workshop_id: uuid(999) };
  assert.equal(await v.userForSession("s30"), null);
});

test("if Valiance is down, people keep working for half a day", async () => {
  const { userId } = await signIn(person(31, { role: "front_desk" }));
  await session(userId, "s31");
  status = 503;
  await makeStale(userId, "11 hours");
  assert.equal((await v.userForSession("s31")).id, userId);
  await makeStale(userId, "13 hours");
  assert.equal(await v.userForSession("s31"), null);
  status = 200;
  answer = { active: true, ...person(31, { role: "front_desk" }) };
  assert.equal((await v.userForSession("s31")).id, userId);
});

test("a suspended workshop stays out, and password logins don't ask Valiance", async () => {
  const old = await oldWorkshop("Password Shop", "pw@example.com");
  await session(old.id, "pw");
  asked = 0;
  assert.deepEqual(await v.userForSession("pw"), { id: old.id, name: "Old", email: "pw@example.com", has_password: true, valiance: false });
  assert.equal(asked, 0);
  await db.run("UPDATE service_centres SET suspended_at = now() WHERE valiance_workshop_id = $1", [uuid(900)]);
  assert.deepEqual(await signIn(person(1)), { problem: "paused" });
  assert.equal(await v.userForSession("s31"), null);
});

test("codes are swapped with the secret, and pages outside the dashboard are refused", async () => {
  answer = person(40);
  assert.equal((await v.swapCode("c".repeat(32), "v")).user_id, uuid(40));
  status = 400;
  assert.equal(await v.swapCode("c".repeat(32), "v"), null);
  status = 500;
  await assert.rejects(v.swapCode("c".repeat(32), "v"));
  for (const bad of ["https://evil.example", "//evil.example", "/dashboard/../admin", "/dashboardx", null]) assert.equal(v.safeNext(bad), "/dashboard");
  assert.equal(v.safeNext("/dashboard/plans/12"), "/dashboard/plans/12");
  const { pending, url } = v.newPendingLogin("login", "/dashboard", { retry: true });
  assert.ok(pending.state.startsWith("r_") && !url.includes(pending.verifier) && !url.includes("connect"));
  assert.deepEqual(v.readPendingLogin(JSON.stringify(pending)), pending);
  assert.equal(v.readPendingLogin("nonsense"), null);
});

test("people log in on Payment Plans' own site, or on the main one if they came from it", () => {
  const own = v.newPendingLogin("login", "/dashboard");
  const main = v.newPendingLogin("link", "/dashboard", { retry: true, main: true });
  assert.equal(new URL(own.url).origin, "https://valiance-payments.vercel.app");
  assert.equal(new URL(main.url).origin, process.env.VALIANCE_URL);
  assert.deepEqual([own, main].map((x) => [v.isRetry(x.pending.state), v.isFromMain(x.pending.state)]), [[false, false], [true, true]]);
  assert.match(main.pending.state, /^[\w-]{20,64}$/); // What Valiance accepts.
});
