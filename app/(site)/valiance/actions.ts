"use server";

import { redirect } from "next/navigation";
import { beginValianceLogin } from "@/lib/auth/valiance-login";

// The owner chose to set their workshop up here.
export async function setUpWithValiance() {
  // The start route creates the Stripe account and sends the owner to hosted onboarding.
  redirect(await beginValianceLogin("new", "/dashboard/onboarding/start"));
}
