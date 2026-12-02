import { redirect } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { listCollections } from "@/lib/collections";
import { DbUnavailable } from "@/components/feedback";
import { OfflineBanner } from "@/components/pwa";
import { publicDemoMode } from "@/lib/env";
import { getReadSessionUser } from "@/lib/session";
import { readSettings, workbenchAccess } from "@/lib/settings";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const readOnly = publicDemoMode();

  let user;
  try {
    user = await getReadSessionUser();
  } catch {
    return <DbUnavailable />;
  }
  if (!user) redirect("/login");

  let settings;
  try {
    settings = await readSettings();
  } catch {
    return <DbUnavailable />;
  }
  if (!settings.setupComplete && !readOnly) redirect("/setup");

  const collections = await listCollections(user.id, { limit: 6 }).catch(() => []);

  return (
    <AppShell
      brand={settings.brand}
      email={user.email}
      readOnly={readOnly}
      isOwner={user.isOwner}
      workbenchAccess={workbenchAccess(settings, user.isOwner)}
      collections={collections}
    >
      <OfflineBanner />
      {children}
    </AppShell>
  );
}
