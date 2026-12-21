import { createHash, randomBytes } from "node:crypto";
import { hashSessionToken } from "@/lib/auth/tokens";
import { saveCrmKey, VALIANCE_URL, valianceHome } from "@/lib/crm";
import { db, isUniqueViolation, transaction, type MembershipRole } from "@/lib/db";

// Workshops log in here with their Valiance account.
//
// The browser goes to Valiance, which sends it back with a one-time code. This server swaps
// the code, plus a secret only it has, for who the person is and which workshop they're in.
// It also gets a grant, and asks Valiance every few minutes whether it still holds, so
// removing someone from the team there removes them here.
//
// Logins from before this keep their password. They're joined to a Valiance account only by
// someone who has logged in to both: never by matching email addresses, which aren't checked here.

// login: just log in. link: join the login already open here. new: first visit, set the workshop
// up here. connect: send plans to the CRM again after it was disconnected.
export type ValianceMode = "login" | "link" | "new" | "connect";

export type ValianceIdentity = {
  user_id: string;
  email: string;
  name: string | null;
  role: "owner" | "front_desk" | "mechanic";
  workshop_id: string;
  workshop: string;
  phone: string | null;
  // Only for owners, when asked to connect the CRM.
  key?: string;
  grant: string;
};

export type PendingLogin = { state: string; verifier: string; mode: ValianceMode; to: string };

const token = (prefix = "") => prefix + randomBytes(32).toString("base64url");

// Only ever into the dashboard, so a crafted address can't send people off-site.
export function safeNext(value: unknown): string {
  return typeof value === "string" && /^\/dashboard(\/[\w\-/]*)?$/.test(value) ? value : "/dashboard";
}

// The secret stays in a cookie on this site; only its hash goes to Valiance. A state that
// starts with "r" is a second try, so two failures in a row can't loop forever. An "m" after
// that means they log in on the main Valiance site, not Payment Plans' own.
export function newPendingLogin(
  mode: ValianceMode,
  to: string,
  { retry = false, main = false }: { retry?: boolean; main?: boolean } = {},
): { pending: PendingLogin; url: string } {
  const pending = { state: token(`${retry ? "r" : "s"}${main ? "m" : ""}_`), verifier: token(), mode, to };
  const url = new URL("/dashboard/open/payment-plans", valianceHome(main));
  url.searchParams.set("state", pending.state);
  url.searchParams.set("challenge", createHash("sha256").update(pending.verifier).digest("hex"));
  if (mode !== "login") url.searchParams.set("connect", "1");
  return { pending, url: url.toString() };
}

export const isRetry = (state: string) => /^rm?_/.test(state);
export const isFromMain = (state: string) => /^[rs]m_/.test(state);

export function readPendingLogin(cookie: string | undefined): PendingLogin | null {
  try {
    const p = JSON.parse(cookie ?? "");
    return typeof p.state === "string" && typeof p.verifier === "string" && ["login", "link", "new", "connect"].includes(p.mode)
      ? { ...p, to: safeNext(p.to) }
      : null;
  } catch {
    return null;
  }
}

async function post(path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${VALIANCE_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  return { status: res.status, json: ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown> };
}

// Null if the code is wrong, late or already used. Throws if Valiance can't be reached.
export async function swapCode(code: string, verifier: string): Promise<ValianceIdentity | null> {
  const { status, json } = await post("/api/login", { app: "payment-plans", code, verifier });
  if (status === 400) return null;
  if (status !== 200 || typeof json.user_id !== "string" || typeof json.grant !== "string") throw new Error(`Valiance answered ${status}`);
  return json as unknown as ValianceIdentity;
}

const roleHere = (role: ValianceIdentity["role"]): MembershipRole => (role === "owner" ? "owner" : "staff");

export type SignInProblem =
  | "choose" // An owner whose workshop isn't here yet: set it up, or join the login they have?
  | "has-login" // Their email already has a login here that isn't joined up yet.
  | "ask-owner" // The workshop isn't here yet, and they can't set it up.
  | "not-owner" // Only the workshop's owner can join the two.
  | "other-workshop" // The workshop or person here is already joined to someone else.
  | "paused"; // Suspended by a Halfshaft admin.

type Centre = { id: number; suspended_at: string | null };

// Decides which login here the Valiance person gets, creating or joining it if that's what was
// asked for. currentUserId is who is logged in here already, for "link".
export async function signInFromValiance(
  who: ValianceIdentity,
  mode: ValianceMode,
  currentUserId: number | null,
): Promise<{ userId: number; centreId: number } | { problem: SignInProblem }> {
  const email = who.email.toLowerCase();
  const name = who.name?.trim() || email.split("@")[0];
  const role = roleHere(who.role);

  const run = () =>
    transaction(async (tx): Promise<{ userId: number; centreId: number } | { problem: SignInProblem }> => {
      let centre = await tx.one<Centre>("SELECT id, suspended_at FROM service_centres WHERE valiance_workshop_id = $1 FOR UPDATE", [who.workshop_id]);
      let user = await tx.one<{ id: number }>("SELECT id FROM users WHERE valiance_user_id = $1 FOR UPDATE", [who.user_id]);

      if (!centre && mode === "link") {
        const mine = currentUserId
          ? await tx.one<Centre & { role: MembershipRole; valiance_workshop_id: string | null; valiance_user_id: string | null }>(
              `SELECT sc.id, sc.suspended_at, sc.valiance_workshop_id, m.role, u.valiance_user_id
                 FROM memberships m JOIN service_centres sc ON sc.id = m.service_centre_id JOIN users u ON u.id = m.user_id
                WHERE m.user_id = $1 ORDER BY m.created_at LIMIT 1 FOR UPDATE OF sc, u`,
              [currentUserId],
            )
          : undefined;
        if (!mine) return { problem: "has-login" };
        if (mine.role !== "owner" || role !== "owner") return { problem: "not-owner" };
        if (mine.valiance_workshop_id || (mine.valiance_user_id && mine.valiance_user_id !== who.user_id) || (user && user.id !== currentUserId)) {
          return { problem: "other-workshop" };
        }
        await tx.run("UPDATE service_centres SET valiance_workshop_id = $1, updated_at = now() WHERE id = $2", [who.workshop_id, mine.id]);
        await tx.run("UPDATE users SET valiance_user_id = $1 WHERE id = $2", [who.user_id, currentUserId]);
        centre = mine;
        user = { id: currentUserId! };
      }

      const sameEmail = user
        ? undefined
        : await tx.one<{ id: number; centre_id: number | null; valiance_user_id: string | null }>(
            `SELECT u.id, u.valiance_user_id, (SELECT service_centre_id FROM memberships WHERE user_id = u.id ORDER BY created_at LIMIT 1) AS centre_id
               FROM users u WHERE u.email = $1 FOR UPDATE OF u`,
            [email],
          );

      if (!centre) {
        if (role !== "owner") return { problem: "ask-owner" };
        if (sameEmail) return { problem: "has-login" };
        if (mode !== "new") return { problem: "choose" };
        // Someone may have a workshop here under this email, or have moved workshops on Valiance.
        if (user || (await tx.one("SELECT 1 FROM service_centres WHERE email = $1", [email]))) return { problem: "other-workshop" };
        centre = await tx.one<Centre>(
          "INSERT INTO service_centres (name, email, phone, valiance_workshop_id) VALUES ($1, $2, $3, $4) RETURNING id, suspended_at",
          [who.workshop.slice(0, 80), email, who.phone, who.workshop_id],
        );
      }
      if (centre!.suspended_at) return { problem: "paused" };
      const centreId = centre!.id;

      if (!user && sameEmail) {
        if (sameEmail.centre_id !== centreId || sameEmail.valiance_user_id) return { problem: "other-workshop" };
        // A colleague's password login under this email. Valiance has checked the address, which
        // was never checked here, so whoever chose that password can't keep it.
        await tx.run("UPDATE users SET valiance_user_id = $1, password_hash = NULL WHERE id = $2", [who.user_id, sameEmail.id]);
        await tx.run("DELETE FROM user_sessions WHERE user_id = $1", [sameEmail.id]);
        user = sameEmail;
      }
      user ??= await tx.one<{ id: number }>("INSERT INTO users (name, email, valiance_user_id) VALUES ($1, $2, $3) RETURNING id", [
        name,
        email,
        who.user_id,
      ]);

      // One workshop per login: follow them if they've changed workshops on Valiance.
      await tx.run("DELETE FROM memberships WHERE user_id = $1 AND service_centre_id <> $2", [user!.id, centreId]);
      await tx.run(
        `INSERT INTO memberships (user_id, service_centre_id, role) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, service_centre_id) DO UPDATE SET role = EXCLUDED.role`,
        [user!.id, centreId, role],
      );
      await tx.run("UPDATE users SET valiance_grant = $1, valiance_checked_at = now(), valiance_ended_at = NULL WHERE id = $2", [
        who.grant,
        user!.id,
      ]);
      return { userId: user!.id, centreId };
    });

  let result;
  try {
    result = await run();
  } catch (err) {
    // Two tabs finishing at once: the second finds what the first made.
    if (!isUniqueViolation(err)) throw err;
    result = await run();
  }
  if ("userId" in result && who.key) await saveCrmKey(result.centreId, who.key, who.workshop);
  return result;
}

const CHECK_EVERY_MINUTES = 10;
// If Valiance can't be reached, people keep working for this long before having to log in again.
const TRUST_FOR_HOURS = 12;

export type ValianceLink = { id: number; valiance_grant: string | null; valiance_checked_at: string | null };

// For someone who logs in with Valiance: are they still on the team? Asks at most every ten
// minutes, and keeps their role here the same as there.
export async function stillWelcome(user: ValianceLink): Promise<boolean> {
  if (!user.valiance_grant) return true;
  const age = Date.now() - Date.parse(user.valiance_checked_at ?? "1970-01-01");
  if (age < CHECK_EVERY_MINUTES * 60_000) return true;

  let answer;
  try {
    const { status, json } = await post("/api/login/check", { app: "payment-plans", grant: user.valiance_grant });
    if (status !== 200 || typeof json.active !== "boolean") throw new Error(`answered ${status}`);
    answer = json as unknown as { active: false } | ({ active: true } & ValianceIdentity);
  } catch (err) {
    console.error("Checking a Valiance login failed:", err instanceof Error ? err.message : err);
    return age < TRUST_FOR_HOURS * 3_600_000;
  }

  // Off the team, or moved to another workshop: they have to log in through Valiance again.
  const same =
    answer.active &&
    (await db.one(
      `SELECT 1 FROM memberships m JOIN service_centres sc ON sc.id = m.service_centre_id
        WHERE m.user_id = $1 AND sc.valiance_workshop_id = $2`,
      [user.id, answer.workshop_id],
    ));
  if (!answer.active || !same) {
    await db.run("UPDATE users SET valiance_ended_at = now() WHERE id = $1 AND valiance_grant = $2", [user.id, user.valiance_grant]);
    return false;
  }
  await db.run("UPDATE memberships SET role = $1 WHERE user_id = $2 AND role <> $1", [roleHere(answer.role), user.id]);
  await db.run("UPDATE users SET valiance_checked_at = now() WHERE id = $1", [user.id]);
  return true;
}

// The login a session cookie belongs to, unless it has run out, the workshop is suspended, or
// they've left the team on Valiance.
export async function userForSession(sessionToken: string): Promise<{ id: number; name: string; email: string; has_password: boolean; valiance: boolean } | null> {
  const row = await db.one<ValianceLink & { name: string; email: string; has_password: boolean; valiance: boolean }>(
    `SELECT u.id, u.name, u.email, u.password_hash IS NOT NULL AS has_password, u.valiance_user_id IS NOT NULL AS valiance,
            u.valiance_grant, u.valiance_checked_at
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now() AND u.valiance_ended_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM memberships m
            JOIN service_centres sc ON sc.id = m.service_centre_id
           WHERE m.user_id = u.id AND sc.suspended_at IS NOT NULL
        )`,
    [hashSessionToken(sessionToken)],
  );
  if (!row || !(await stillWelcome(row))) return null;
  return { id: row.id, name: row.name, email: row.email, has_password: row.has_password, valiance: row.valiance };
}
