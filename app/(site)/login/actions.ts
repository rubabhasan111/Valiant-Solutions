"use server";

import { redirect } from "next/navigation";
import { getDummyHash, verifyPassword } from "@/lib/auth/password";
import { callerAddress } from "@/lib/auth/caller";
import {
  checkRateLimit,
  clearAttempts,
  recordFailedAttempt,
  tooManyAttemptsMessage,
} from "@/lib/auth/rate-limit";
import { createWorkshopSession } from "@/lib/auth/session";
import { beginValianceLogin } from "@/lib/auth/valiance-login";
import { db } from "@/lib/db";
import { safeNext } from "@/lib/valiance";

export type LoginState = { error?: string; email?: string } | undefined;

export async function login(_prev: LoginState, formData: FormData): Promise<LoginState> {
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const password = String(formData.get("password") ?? "");

  if (!email || !password) return { error: "Enter your email and password.", email };

  const address = await callerAddress();
  const limit = await checkRateLimit("workshop_login", email, address);
  if (!limit.allowed) return { error: tooManyAttemptsMessage(limit.retryAfterMinutes), email };

  const user = await db.one<{ id: number; password_hash: string | null; ended: boolean; suspended: boolean }>(
    `SELECT u.id, u.password_hash, u.valiance_ended_at IS NOT NULL AS ended,
            EXISTS (
              SELECT 1 FROM memberships m
                JOIN service_centres sc ON sc.id = m.service_centre_id
               WHERE m.user_id = u.id AND sc.suspended_at IS NOT NULL
            ) AS suspended
       FROM users u
      WHERE u.email = $1`,
    [email],
  );

  const valid = await verifyPassword(password, user?.password_hash ?? (await getDummyHash()));
  if (!user || !valid) {
    await recordFailedAttempt("workshop_login", email, address);
    return { error: "That email and password don't match an account.", email };
  }
  // Only revealed after a correct password, so it doesn't confirm which emails have accounts.
  if (user.suspended) {
    return { error: "Halfshaft access for this workshop is paused. Contact Halfshaft to restore it.", email };
  }

  if (user.ended) return { error: "This login now works through Valiance. Use Log in to Payment Plans above.", email };

  await clearAttempts("workshop_login", email);
  await createWorkshopSession(user.id);
  // They came to join this login to their Valiance one.
  if (formData.get("join")) redirect(await beginValianceLogin("link", "/dashboard"));
  redirect(safeNext(formData.get("next")));
}
