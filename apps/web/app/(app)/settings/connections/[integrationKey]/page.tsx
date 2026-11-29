import { redirect } from "next/navigation";
import { ConnectionScreen } from "@/features/settings/connection-screen";
import { apiOrigin, getSession } from "@/lib/session";

export const dynamic = "force-dynamic";

export default async function ConnectionPage({
  params,
  searchParams,
}: {
  params: Promise<{ integrationKey: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const session = await getSession();
  if (!session) redirect("/sign-in");
  const { integrationKey } = await params;
  // A Reconnect's callback comes back here with the reason when it didn't work.
  const { error } = await searchParams;

  return (
    <ConnectionScreen
      apiOrigin={apiOrigin()}
      integrationKey={integrationKey}
      returnedError={error}
    />
  );
}
