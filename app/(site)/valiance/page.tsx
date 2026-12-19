import type { Metadata } from "next";
import Link from "next/link";
import { connectValiance } from "@/app/dashboard/settings/actions";
import { SubmitButton } from "@/components/forms/SubmitButton";
import { getWorkshopContext } from "@/lib/auth/dal";
import type { SignInProblem } from "@/lib/valiance";
import { setUpWithValiance } from "./actions";

export const metadata: Metadata = { title: "Log in with Valiance", robots: { index: false } };

const MESSAGES: Record<Exclude<SignInProblem, "choose"> | "failed", { title: string; body: string; join?: boolean }> = {
  failed: { title: "That didn't go through", body: "The login took too long or was already used. Please try again." },
  "has-login": {
    title: "You already have a login here",
    body: "Log in once more with your password for this site, and we'll join it to your Valiance login. After that you'll only need Valiance.",
    join: true,
  },
  "ask-owner": {
    title: "Your workshop isn't set up here yet",
    body: "Ask your workshop's owner to open Payment Plans first. Then your Valiance login works here too.",
  },
  "not-owner": {
    title: "Only the owner can do that",
    body: "The workshop's owner has to join this site to Valiance, with an owner's login on both.",
  },
  "other-workshop": {
    title: "That login belongs to another workshop",
    body: "Your workshop or email address is already in use here under a different login. Contact us and we'll sort it out.",
  },
  paused: { title: "Access is paused", body: "Halfshaft access for this workshop is paused. Contact us to restore it." },
};

export default async function ValiancePage({ searchParams }: PageProps<"/valiance">) {
  const { problem } = await searchParams;
  const here = problem === "join" ? await getWorkshopContext() : null;
  if (here && here.role === "owner" && !here.centre.valiance_workshop_id) {
    return (
      <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-5 py-16">
        <h1 className="text-4xl font-extrabold leading-[1.05] tracking-tight">Use one login from now on?</h1>
        <p className="mt-4 text-lg leading-relaxed text-body">
          You&apos;re logged in here as <span className="font-semibold text-ink">{here.user.email}</span> for{" "}
          <span className="font-semibold text-ink">{here.centre.name}</span>. Join it to your Valiance login, and you won&apos;t
          need a separate password. Your plans will also show in your Valiance CRM.
        </p>
        <div className="mt-8 grid gap-3">
          <form action={connectValiance}>
            <SubmitButton pendingLabel="Joining" className="btn btn-primary w-full">
              Yes, join them
            </SubmitButton>
          </form>
          <Link href="/dashboard" className="btn btn-secondary w-full">
            Not now
          </Link>
        </div>
      </main>
    );
  }
  const message = typeof problem === "string" && Object.hasOwn(MESSAGES, problem) ? MESSAGES[problem as keyof typeof MESSAGES] : null;

  return (
    <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-5 py-16">
      <h1 className="text-4xl font-extrabold leading-[1.05] tracking-tight">{message?.title ?? "Is your workshop new here?"}</h1>
      <p className="mt-4 text-lg leading-relaxed text-body">
        {message?.body ?? "You're logged in with Valiance, but your workshop doesn't have payment plans yet."}
      </p>

      <div className="mt-8 grid gap-3">
        {message ? (
          <a href={message.join ? "/login?join=1" : "/api/valiance/start"} className="btn btn-primary w-full">
            {message.join ? "Log in with my password" : "Try again"}
          </a>
        ) : (
          <>
            <form action={setUpWithValiance}>
              <SubmitButton pendingLabel="Setting up" className="btn btn-primary w-full">
                Set up payment plans
              </SubmitButton>
            </form>
            <Link href="/login?join=1" className="btn btn-secondary w-full">
              I already have a login here
            </Link>
            <p className="mt-2 text-xs leading-relaxed text-mute">
              By setting up you agree to the{" "}
              <Link href="/terms" className="font-semibold text-ink underline underline-offset-2">
                terms of use
              </Link>{" "}
              and{" "}
              <Link href="/privacy" className="font-semibold text-ink underline underline-offset-2">
                privacy policy
              </Link>
              . Next, Stripe verifies your business. Your plans will also show in your Valiance CRM.
            </p>
          </>
        )}
      </div>
    </main>
  );
}
