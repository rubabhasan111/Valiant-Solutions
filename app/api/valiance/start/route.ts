import { redirect } from "next/navigation";
import type { NextRequest } from "next/server";
import { beginValianceLogin } from "@/lib/auth/valiance-login";
import { safeNext } from "@/lib/valiance";

// The login button, and the links into this site from Valiance. Links on the main Valiance site
// add at=main, so people log in where they came from. Only ever logs in: anything that joins or creates a workshop starts from a button on this site.
export async function GET(request: NextRequest) {
  // Even if someone is logged in here: on a shared computer it may not be the same person.
  const { searchParams } = request.nextUrl;
  redirect(await beginValianceLogin("login", safeNext(searchParams.get("to")), { main: searchParams.get("at") === "main" }));
}
