import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { db, type MembershipRole, type ServiceCentre } from "@/lib/db";
import { WORKSHOP_SESSION_COOKIE } from "@/lib/auth/session";
import { userForSession } from "@/lib/valiance";

// valiance: they log in with Valiance, so their email and role come from there.
export type WorkshopUser = { id: number; name: string; email: string; has_password: boolean; valiance: boolean };

export type WorkshopContext = {
  user: WorkshopUser;
  centre: ServiceCentre;
  role: MembershipRole;
};

// The secure session check: the cookie token must match an unexpired session row, and
// the user's workshop must not be suspended by a Halfshaft admin. Someone who logs in with Valiance
// must still be on the team there.
export const getWorkshopUser = cache(async (): Promise<WorkshopUser | null> => {
  const token = (await cookies()).get(WORKSHOP_SESSION_COOKIE)?.value;
  if (!token) return null;

  return userForSession(token);
});

// The logged-in user and the centre they belong to, or null. For API routes that
// answer with a status code instead of redirecting.
export const getWorkshopContext = cache(async (): Promise<WorkshopContext | null> => {
  const user = await getWorkshopUser();
  if (!user) return null;

  const row = await db.one<ServiceCentre & { membership_role: MembershipRole }>(
    `SELECT sc.*, m.role AS membership_role
       FROM memberships m
       JOIN service_centres sc ON sc.id = m.service_centre_id
      WHERE m.user_id = $1
      ORDER BY m.created_at
      LIMIT 1`,
    [user.id],
  );
  if (!row) return null;

  const { membership_role: role, ...centre } = row;
  return { user, centre, role };
});

// Every dashboard page, route and action goes through this (or getWorkshopContext), so
// all data is scoped to the logged-in user's centre. Never trust a centre ID from the URL.
export const requireWorkshop = cache(async (): Promise<WorkshopContext> => {
  if (!(await getWorkshopUser())) redirect("/login");
  const context = await getWorkshopContext();
  if (!context) redirect("/shop/signup");
  return context;
});
