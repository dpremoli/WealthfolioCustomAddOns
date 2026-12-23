import type { AddonContext } from "@wealthfolio/addon-sdk";
import { StatusBadge, type StatusState } from "@wf-addons/kit/ui";
import { useQuery } from "@tanstack/react-query";
import { Trading212Client, isForbidden, isUnauthorized } from "../lib/t212-client";
import { connectionConfig } from "../hooks/use-config";
import type { T212Connection, T212Settings } from "../types";

export type HealthState = "checking" | "ok" | "auth" | "scope" | "err" | "creds";

/** Health probe — calls /account/summary and maps the outcome to a UI state. */
export function useConnectionHealth(
  ctx: AddonContext,
  settings: T212Settings | undefined,
  conn: T212Connection,
) {
  return useQuery({
    // Credentials can change without the connection id changing, so key on the last 4 too.
    queryKey: ["t212_status", conn.id, conn.keyIdLast4, !!conn.needsCredentials, settings?.env],
    queryFn: async (): Promise<HealthState> => {
      if (conn.needsCredentials) return "creds";
      if (!settings) return "err";
      try {
        await new Trading212Client(ctx, connectionConfig(settings, conn)).getAccountSummary();
        return "ok";
      } catch (err) {
        return isUnauthorized(err) ? "auth" : isForbidden(err) ? "scope" : "err";
      }
    },
    enabled: !!settings || !!conn.needsCredentials,
    // The account check is light and the result rarely changes — cache it briefly so
    // navigating between Settings and Dashboard doesn't refetch unnecessarily.
    staleTime: 30_000,
  });
}

const CONFIG: Record<HealthState, { label: string; state: StatusState; hint?: string }> = {
  checking: { label: "Checking…", state: "busy" },
  ok: { label: "Connected", state: "ok" },
  auth: { label: "Key rejected", state: "error", hint: "Trading 212 rejected the API key. Enter a new one under Edit." },
  scope: { label: "Missing permission", state: "error", hint: "The API key lacks a permission the add-on needs. Create a key with all read permissions." },
  err: { label: "Can't reach Trading 212", state: "attention", hint: "Trading 212 didn't answer. Try again later." },
  creds: { label: "Needs a new API key", state: "attention", hint: "Enter the API key ID and secret under Edit." },
};

/** The connection's health as a shared status badge (see the kit's `StatusBadge`). */
export function HealthBadge({ state }: { state: HealthState }) {
  const c = CONFIG[state];
  return (
    <StatusBadge state={c.state} title={c.hint}>
      {c.label}
    </StatusBadge>
  );
}

/** Convenience: render the health badge directly for a connection (does its own query). */
export function ConnectionHealth({
  ctx,
  settings,
  conn,
}: {
  ctx: AddonContext;
  settings: T212Settings | undefined;
  conn: T212Connection;
}) {
  const { data } = useConnectionHealth(ctx, settings, conn);
  return <HealthBadge state={data ?? "checking"} />;
}
