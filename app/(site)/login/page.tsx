import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getWorkshopUser } from "@/lib/auth/dal";
import { safeNext } from "@/lib/valiance";
import { LoginForm } from "./LoginForm";

export const metadata: Metadata = { title: "Log in" };

export default async function LoginPage({ searchParams }: PageProps<"/login">) {
  if (await getWorkshopUser()) redirect("/dashboard");
  const { next: nextParam, join: joinParam } = await searchParams;
  const next = safeNext(nextParam);
  const join = joinParam === "1";

  return (
    <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-5 py-16">
      <h1 className="text-4xl font-extrabold leading-[1.05] tracking-tight">{join ? "Join your two logins" : "Log in to your workshop"}</h1>
      <p className="mt-4 text-lg leading-relaxed text-body">{join ? "Log in once with your password for this site. After that, your Valiance login opens it." : "The same email works for every Valiance tool your workshop uses."}</p>

      <div className="mt-8 rounded-3xl border border-edge bg-surface p-6 md:p-8">
        {!join && (
          <>
            <a href={`/api/valiance/start?to=${encodeURIComponent(next)}`} className="btn btn-primary w-full">
              Log in to Payment Plans
            </a>
            <p className="my-6 text-center text-sm text-mute">Or with a password for this site</p>
          </>
        )}
        <LoginForm next={next} join={join} />
      </div>

      <p className="mt-6 text-center text-sm text-body">
        New to Halfshaft?{" "}
        <Link href="/shop/signup" className="font-semibold text-ink underline underline-offset-2">
          Sign up your workshop
        </Link>
      </p>
      <p className="mt-3 text-center text-sm text-body">
        Paying off a repair?{" "}
        <Link href="/account/login" className="font-semibold text-ink underline underline-offset-2">
          See your payments
        </Link>
      </p>
    </main>
  );
}
