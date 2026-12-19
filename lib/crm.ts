import { createHash } from "node:crypto";
import { db, type PlanStatus } from "@/lib/db";

// Keeps the workshop's Valiance CRM up to date with its payment plans.
//
// - The owner makes a key in their Valiance dashboard and pastes it into Settings here. The key
//   can only add and update plans in that one CRM.
// - Information only goes one way. Nothing in the CRM can change a plan or a payment.
// - Each plan's details are compared with what was last sent, so anything missed (the CRM was
//   down, a deploy) goes out on the next run of the scheduled job.
// - Nothing here may ever hold up or break a debit: callers run it last, and it never throws.

const base = () => (process.env.VALIANCE_URL?.trim() || "https://valiance-platform.vercel.app").replace(/\/$/, "");

export const CRM_PLANS_PAGE = `${base()}/dashboard/payment-plans`;

export type CrmConnection = {
  workshop_name: string;
  connected_at: string;
  last_sent_at: string | null;
  // "key": the CRM no longer accepts the key. "unreachable": it couldn't be reached. "refused": a plan wasn't accepted.
  problem: "key" | "unreachable" | "refused" | null;
};

export async function getCrmConnection(centreId: number): Promise<CrmConnection | undefined> {
  // Never selects the key: no page needs it.
  return db.one<CrmConnection>(
    "SELECT workshop_name, connected_at, last_sent_at, problem FROM crm_connections WHERE service_centre_id = $1",
    [centreId],
  );
}

async function call(key: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base()}/api/payment-plans`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
    // Never pass the key on to another address.
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  return { status: res.status, json: ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown> };
}

// Checks the key with the CRM before saving it, and starts with every plan unsent.
export async function connectCrm(centreId: number, input: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const key = input.trim();
  if (!/^[A-Za-z0-9_-]{32}$/.test(key) || key.startsWith("demo_")) {
    return { ok: false, error: "That doesn't look like a connection key. Copy it again from Payment plans in your Valiance dashboard." };
  }
  let workshop: unknown;
  try {
    const { status, json } = await call(key);
    if (status === 401) return { ok: false, error: "That key doesn't work. If it was replaced, copy the new one." };
    workshop = json.workshop;
    if (status !== 200 || typeof workshop !== "string") throw new Error(`answered ${status}`);
  } catch (err) {
    console.error("Checking a CRM key failed:", err instanceof Error ? err.message : err);
    return { ok: false, error: "We couldn't reach your CRM. Please try again in a few minutes." };
  }
  await db.run(
    `INSERT INTO crm_connections (service_centre_id, api_key, workshop_name) VALUES ($1, $2, $3)
     ON CONFLICT (service_centre_id) DO UPDATE
       SET api_key = EXCLUDED.api_key, workshop_name = EXCLUDED.workshop_name, connected_at = now(), last_sent_at = NULL, problem = NULL`,
    [centreId, key, workshop],
  );
  await db.run("UPDATE payment_plans SET crm_sent = NULL WHERE service_centre_id = $1", [centreId]);
  return { ok: true };
}

export async function disconnectCrm(centreId: number) {
  await db.run("DELETE FROM crm_connections WHERE service_centre_id = $1", [centreId]);
}

type Snapshot = {
  ref: number;
  status: PlanStatus;
  description: string;
  name: string;
  phone: string | null;
  email: string;
  plate: string | null;
  total: number;
  paid: number;
  payments: number;
  payments_paid: number;
  next_on: string | null;
  next: number | null;
  late: boolean;
};

// Finished plans are only sent if the CRM already has them. A debit being tried again after it
// failed still counts as late until it clears.
const SNAPSHOTS = `
  SELECT p.crm_sent, clock_timestamp() AS as_of,
         p.id AS ref, p.status, p.description, c.full_name AS name, c.phone, c.email, c.vehicle_rego AS plate,
         p.total_amount_cents AS total, p.instalment_count AS payments,
         COALESCE(SUM(i.amount_cents) FILTER (WHERE i.status = 'paid'), 0) AS paid,
         COUNT(*) FILTER (WHERE i.status = 'paid') AS payments_paid,
         COALESCE(BOOL_OR(i.status = 'failed' OR (i.status = 'processing' AND i.attempt_count > 1)), false) AS late,
         CASE WHEN p.status = 'active' THEN n.due END AS next_on,
         CASE WHEN p.status = 'active' THEN n.amount_cents END AS next
    FROM payment_plans p
    JOIN customers c ON c.id = p.customer_id
    LEFT JOIN instalments i ON i.payment_plan_id = p.id
    LEFT JOIN LATERAL (
      SELECT x.amount_cents, CASE WHEN x.status = 'failed' THEN COALESCE(x.next_retry_on, x.due_date) ELSE x.due_date END AS due
        FROM instalments x
       WHERE x.payment_plan_id = p.id AND x.status IN ('scheduled', 'processing', 'failed')
       ORDER BY x.sequence LIMIT 1
    ) n ON true
   WHERE p.service_centre_id = $1 AND (p.crm_sent IS NOT NULL OR p.status NOT IN ('completed', 'cancelled'))
   GROUP BY p.id, c.id, n.due, n.amount_cents
   ORDER BY p.id`;

const BUSY_CENTRE_LIMIT = 100;

async function sendCentre(centreId: number, key: string, deadline: number): Promise<number> {
  const rows = await db.query<Snapshot & { crm_sent: string | null; as_of: string }>(SNAPSHOTS, [centreId]);
  let sent = 0;
  let problem: CrmConnection["problem"] = null;
  for (const { crm_sent, as_of, ...plan } of rows) {
    const mark = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
    if (mark === crm_sent) continue;
    if (sent >= BUSY_CENTRE_LIMIT || Date.now() > deadline) break; // The next run carries on from here.
    try {
      const { status, json } = await call(key, { ...plan, as_of });
      if (status === 401) problem = "key";
      else if (status === 400) {
        console.error(`CRM refused plan ${plan.ref}: ${json.error ?? ""} ${json.field ?? ""}`);
        problem = "refused";
        continue;
      } else if (status !== 200) throw new Error(`answered ${status}`);
      else {
        await db.run("UPDATE payment_plans SET crm_sent = $1 WHERE id = $2", [mark, plan.ref]);
        sent += 1;
        continue;
      }
    } catch (err) {
      console.error(`Sending plan ${plan.ref} to the CRM failed:`, err instanceof Error ? err.message : err);
      problem = "unreachable";
    }
    break;
  }
  // Only if the key is still the one used here: it may have been replaced meanwhile.
  await db.run(
    `UPDATE crm_connections SET problem = $1, last_sent_at = CASE WHEN $2 THEN now() ELSE last_sent_at END
      WHERE service_centre_id = $3 AND api_key = $4`,
    [problem, sent > 0, centreId, key],
  );
  return sent;
}

// Sends every plan that has changed, for one workshop or all connected ones. Returns how many.
export async function syncPlansToCrm(centreId?: number): Promise<number> {
  const deadline = Date.now() + 25_000;
  let sent = 0;
  try {
    const connections = await db.query<{ service_centre_id: number; api_key: string }>(
      `SELECT service_centre_id, api_key FROM crm_connections
        WHERE $1::int IS NULL OR service_centre_id = $1 ORDER BY last_sent_at NULLS FIRST`,
      [centreId ?? null],
    );
    for (const { service_centre_id, api_key } of connections) {
      if (Date.now() > deadline) break;
      sent += await sendCentre(service_centre_id, api_key, deadline);
    }
  } catch (err) {
    console.error("Updating the CRM failed:", err);
  }
  return sent;
}
