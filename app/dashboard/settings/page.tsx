import type { Metadata } from "next";
import type { ReactNode } from "react";
import { requireWorkshop } from "@/lib/auth/dal";
import { usesMainSite } from "@/lib/auth/valiance-login";
import { getCrmConnection, valianceHome, type CrmConnection } from "@/lib/crm";
import { formatDate, formatTimestamp } from "@/lib/schedule";
import { listPendingStaffInvites, listTeam } from "@/lib/workshop-team";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { ConfirmButton } from "@/components/forms/ConfirmButton";
import { SubmitButton } from "@/components/forms/SubmitButton";
import { cancelStaffInvite, connectValiance, removeCrmKey, removeStaff } from "./actions";
import { BusinessForm, InviteStaffForm, PasswordForm, ProfileForm } from "./forms";

export const metadata: Metadata = { title: "Settings" };

const TEAM_NOTICES = {
  removed: "Removed. They've been signed out and can't log in any more.",
  "invite-cancelled": "Invite cancelled. That link no longer works.",
  nothing: "Nothing changed: that person or invite was already gone.",
} as const;

const CRM_PROBLEMS: Record<NonNullable<CrmConnection["problem"]>, string> = {
  key: "Your CRM no longer accepts this key, so plans have stopped updating there. Press Connect again to fix it.",
  unreachable: "Your CRM couldn't be reached just now. Changes are sent again automatically.",
  refused: "Your CRM couldn't accept one of your plans. The rest are up to date. Please let us know.",
};

function Section({ title, description, children }: { title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-3xl border border-edge bg-surface p-5 md:p-7">
      <h2 className="text-lg font-bold">{title}</h2>
      {description && <p className="mt-1 max-w-[62ch] text-sm leading-relaxed text-body">{description}</p>}
      <div className="mt-5">{children}</div>
    </section>
  );
}

export default async function SettingsPage({ searchParams }: PageProps<"/dashboard/settings">) {
  const { user, centre, role } = await requireWorkshop();
  const owner = role === "owner";
  const home = valianceHome(await usesMainSite());
  const { team: teamParam } = await searchParams;
  const teamNotice =
    typeof teamParam === "string" && teamParam in TEAM_NOTICES ? TEAM_NOTICES[teamParam as keyof typeof TEAM_NOTICES] : null;

  const [team, invites, crm] = owner
    ? await Promise.all([listTeam(centre.id), listPendingStaffInvites(centre.id), getCrmConnection(centre.id)])
    : [[], [], undefined];

  return (
    <main className="mx-auto w-full max-w-4xl px-5 py-8 md:px-10 md:py-12">
      <PageHeader title="Settings" description={owner ? "Your login, your workshop's details, and your team." : "Your login."} />

      <div className="mt-8 grid gap-6">
        <Section title="Business details" description={owner ? undefined : "Only the workshop's owner can change these."}>
          {owner ? (
            <BusinessForm name={centre.name} phone={centre.phone ?? ""} email={centre.email} />
          ) : (
            <dl className="grid gap-3 text-sm">
              {[
                ["Business name", centre.name],
                ["Phone number for customers", centre.phone ?? "Not set"],
                ["Business email", centre.email],
              ].map(([label, value]) => (
                <div key={label}>
                  <dt className="text-mute">{label}</dt>
                  <dd className="font-semibold">{value}</dd>
                </div>
              ))}
            </dl>
          )}
          {owner && (
            <p className="mt-4 text-xs leading-relaxed text-mute">
              The name on your customers&apos; bank statements and your payout bank account are managed by Stripe, under
              Payouts.
            </p>
          )}
        </Section>

        {owner && (
          <Section
            title="Team"
            description="Staff can create plans and customers, put plans on hold, and record payments. They can't change these settings, see the payment export, or change where Stripe pays you."
          >
            {teamNotice && (
              <p role="status" className="mb-5 rounded-2xl bg-accent-pale px-4 py-3 text-sm font-semibold text-accent-ink">
                {teamNotice}
              </p>
            )}

            <ul className="divide-y divide-edge rounded-2xl border border-edge">
              {team.map((member) => (
                <li key={member.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-sm">
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold">
                      {member.name}
                      {member.id === user.id && <span className="ml-2 text-xs font-normal text-mute">(you)</span>}
                    </p>
                    <p className="text-xs text-mute">
                      {member.email} · {member.role === "owner" ? "Owner" : "Staff"} ·{" "}
                      {member.last_login_at ? `last signed in ${formatTimestamp(member.last_login_at)}` : "not signed in recently"}
                    </p>
                  </div>
                  {member.valiance && <span className="text-xs text-mute">Managed in Valiance</span>}
                  {member.role === "staff" && !member.valiance && (
                    <form action={removeStaff.bind(null, member.id)}>
                      <ConfirmButton
                        className="text-sm font-semibold text-danger underline-offset-2 hover:underline"
                        pendingLabel="Removing"
                        confirmMessage={`Remove ${member.name}? They're signed out straight away and can't log in again.`}
                      >
                        Remove
                      </ConfirmButton>
                    </form>
                  )}
                </li>
              ))}
            </ul>

            {invites.length > 0 && (
              <>
                <h3 className="mt-6 text-sm font-bold">Invites not used yet</h3>
                <ul className="mt-2 divide-y divide-edge rounded-2xl border border-edge">
                  {invites.map((invite) => (
                    <li key={invite.email} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-sm">
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold">
                          {invite.name} <span className="font-normal text-mute">{invite.email}</span>
                        </p>
                        <p className="text-xs text-mute">
                          Invited {formatTimestamp(invite.created_at)}, expires {formatDate(invite.expires_at)}
                        </p>
                      </div>
                      <form action={cancelStaffInvite.bind(null, invite.email)}>
                        <SubmitButton
                          pendingLabel="Cancelling"
                          className="text-sm font-semibold text-danger underline-offset-2 hover:underline"
                        >
                          Cancel invite
                        </SubmitButton>
                      </form>
                    </li>
                  ))}
                </ul>
              </>
            )}

            <h3 className="mt-6 text-sm font-bold">Add someone</h3>
            {centre.valiance_workshop_id ? (
              <p className="mt-1 text-sm text-body">
                Invite them on{" "}
                <a href={`${home}/dashboard/team`} className="font-semibold text-ink underline underline-offset-2">
                  your Valiance Team page
                </a>
                . Everyone on your team there can open this site with the same login, and taking them off the team there
                stops it.
              </p>
            ) : (
              <>
                <p className="mt-1 text-sm text-body">
                  You&apos;ll get a link to send them. They choose their own password, so you never share yours.
                </p>
                <div className="mt-4">
                  <InviteStaffForm />
                </div>
              </>
            )}
          </Section>
        )}

        {owner && (
          <Section
            title="Valiance"
            description={
              (centre.valiance_workshop_id ? "This site uses your Valiance login. " : "Use one login for this site and your Valiance dashboard. ") +
              "Your plans show there too. If you use our CRM, they're also on the customer's record, with missed payments on the call list. Valiance gets the customer's name, contact details and rego, what the plan is for, and what's paid. It never gets bank details, and it can't change a plan."
            }
          >
            {crm ? (
              <div className="grid gap-4 text-sm">
                <p>
                  Connected to <span className="font-semibold">{crm.workshop_name}</span> since {formatTimestamp(crm.connected_at)}.{" "}
                  {crm.last_sent_at ? `Last update sent ${formatTimestamp(crm.last_sent_at)}.` : "Nothing sent yet."}
                </p>
                {crm.problem && (
                  <p role="status" className="rounded-2xl border border-danger px-4 py-3 font-semibold text-danger">
                    {CRM_PROBLEMS[crm.problem]}
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-5">
                  <a href={`${home}/dashboard/payment-plans`} target="_blank" rel="noopener noreferrer" className="font-semibold underline underline-offset-2">
                    See your plans in Valiance<span className="sr-only"> (opens in a new tab)</span>
                  </a>
                  {(crm.problem === "key" || !centre.valiance_workshop_id) && (
                    <form action={connectValiance}>
                      <SubmitButton pendingLabel="Opening Valiance" className="font-semibold underline underline-offset-2">
                        {centre.valiance_workshop_id ? "Connect again" : "Use my Valiance login"}
                      </SubmitButton>
                    </form>
                  )}
                  <form action={removeCrmKey}>
                    <ConfirmButton
                      className="font-semibold text-danger underline-offset-2 hover:underline"
                      pendingLabel="Disconnecting"
                      confirmMessage="Disconnect your CRM? Plans stop updating there. Payments aren't affected."
                    >
                      Disconnect
                    </ConfirmButton>
                  </form>
                </div>
              </div>
            ) : (
              <form action={connectValiance}>
                <SubmitButton pendingLabel="Opening Valiance">
                  {centre.valiance_workshop_id ? "Connect my CRM" : "Use my Valiance login"}
                </SubmitButton>
              </form>
            )}
          </Section>
        )}

        <Section title="Your login">
          <ProfileForm name={user.name} email={user.email} valiance={user.valiance} />
        </Section>

        {user.has_password && (
          <Section title="Password" description="Changing it signs you out everywhere else.">
            <PasswordForm />
          </Section>
        )}
      </div>
    </main>
  );
}
