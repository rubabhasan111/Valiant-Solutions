import { cookies } from "next/headers";
import { newPendingLogin, readPendingLogin, type PendingLogin, type ValianceMode } from "@/lib/valiance";

const COOKIE = "hs_valiance";

// Starts a trip to Valiance. Returns where to send the browser. The cookie lasts an hour, the
// same as the sign-in link Valiance may have to email them.
export async function beginValianceLogin(mode: ValianceMode, to: string, retry = false): Promise<string> {
  const { pending, url } = newPendingLogin(mode, to, retry);
  (await cookies()).set(COOKIE, JSON.stringify(pending), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/api/valiance",
    maxAge: 60 * 60,
  });
  return url;
}

// Good for one use: taken out of the browser as it's read.
export async function takePendingLogin(): Promise<PendingLogin | null> {
  const store = await cookies();
  const pending = readPendingLogin(store.get(COOKIE)?.value);
  store.delete({ name: COOKIE, path: "/api/valiance" });
  return pending;
}
