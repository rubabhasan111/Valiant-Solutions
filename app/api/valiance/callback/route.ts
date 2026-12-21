import { redirect } from "next/navigation";
import { after, type NextRequest } from "next/server";
import { getWorkshopUser } from "@/lib/auth/dal";
import { createWorkshopSession, destroyWorkshopSession } from "@/lib/auth/session";
import { beginValianceLogin, takePendingLogin } from "@/lib/auth/valiance-login";
import { syncPlansToCrm } from "@/lib/crm";
import { isFromMain, isRetry, signInFromValiance, swapCode, type ValianceIdentity } from "@/lib/valiance";

// Valiance sends people back here with a one-time code.
export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  const code = searchParams.get("code") ?? "";
  const state = searchParams.get("state") ?? "";
  const pending = await takePendingLogin();

  // Not the trip this browser started, such as a sign-in email opened on another device. They're
  // logged in to Valiance by now, so a fresh start goes straight through. Try that once.
  if (!pending || pending.state !== state || !/^[\w-]{32}$/.test(code)) {
    if (isRetry(state)) redirect("/valiance?problem=failed");
    redirect(await beginValianceLogin("login", pending?.to ?? "/dashboard", { retry: true, main: isFromMain(state) }));
  }

  let who: ValianceIdentity | null = null;
  try {
    who = await swapCode(code, pending.verifier);
  } catch (err) {
    console.error("Logging in with Valiance failed:", err instanceof Error ? err.message : err);
  }
  if (!who) redirect("/valiance?problem=failed");

  const current = await getWorkshopUser();
  const result = await signInFromValiance(who, pending.mode, current?.id ?? null);
  if ("problem" in result) {
    // Already logged in here with a password: offer to join the two.
    const canJoin = current && !current.valiance && (result.problem === "choose" || result.problem === "has-login");
    redirect(`/valiance?problem=${canJoin ? "join" : result.problem}`);
  }

  if (current) await destroyWorkshopSession();
  await createWorkshopSession(result.userId);
  if (who.key) after(() => syncPlansToCrm(result.centreId));
  redirect(pending.to);
}
