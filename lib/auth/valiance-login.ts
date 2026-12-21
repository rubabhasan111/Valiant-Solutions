import { cookies } from "next/headers";
import { newPendingLogin, readPendingLogin, type PendingLogin, type ValianceMode } from "@/lib/valiance";

const COOKIE = "hs_valiance";
// Set when they last came from the main Valiance site rather than Payment Plans' own.
const MAIN_COOKIE = "hs_valiance_main";

export const usesMainSite = async (): Promise<boolean> => (await cookies()).has(MAIN_COOKIE);

// Starts a trip to Valiance. Returns where to send the browser. The cookie lasts an hour, the
// same as the sign-in link Valiance may have to email them. `main` says which Valiance site they
// use; left out, it's the one they used last.
export async function beginValianceLogin(mode: ValianceMode, to: string, options: { retry?: boolean; main?: boolean } = {}): Promise<string> {
  const store = await cookies();
  const main = options.main ?? store.has(MAIN_COOKIE);
  const { pending, url } = newPendingLogin(mode, to, { retry: options.retry, main });
  if (main) {
    store.set(MAIN_COOKIE, "1", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 30 * 24 * 60 * 60,
    });
  } else {
    store.delete(MAIN_COOKIE);
  }
  store.set(COOKIE, JSON.stringify(pending), {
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
