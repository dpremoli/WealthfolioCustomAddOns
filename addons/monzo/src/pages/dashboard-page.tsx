import { useQuery } from "@tanstack/react-query";
import { AlertFeedback, Button, Card, CardContent, EmptyPlaceholder, Icons } from "@wealthfolio/ui";
import { addonRoute, jsonStore, relativeTime, type AddonPageProps } from "@wf-addons/kit";
import { Notice, PageShell, SyncActivity, type SyncPhase } from "@wf-addons/kit/ui";
import { StatusCard } from "../components/status-card";
import { ADDON_ID, KEY_LAST_RUN, KEY_LAST_SYNC } from "../constants";
import { loadAutoSyncError } from "../lib/auto-sync";
import { getConnectionStatus } from "../lib/auth";
import { ensureMigrated } from "../lib/migrate";
import { useSync } from "../hooks/use-sync";
import type { SyncPhaseId } from "../types";

const PHASES: SyncPhase<SyncPhaseId>[] = [
  { phase: "fetch", label: "Fetch", icon: "Download" },
  { phase: "import", label: "Import", icon: "Import" },
  { phase: "done", label: "Done", icon: "CheckCircle" },
];

export default function DashboardPage({ ctx }: AddonPageProps) {
  const { isSyncing, isBusy, lastResult, error, errorIsBusy, previousError, progress, steps, sync } =
    useSync(ctx, { restore: true });

  const { data: status } = useQuery({
    queryKey: ["monzo_status", isBusy],
    queryFn: async () => {
      await ensureMigrated(ctx);
      return getConnectionStatus(ctx);
    },
  });

  const { data: lastSyncIso } = useQuery({
    queryKey: ["monzo_last_run", isBusy],
    queryFn: async () => {
      const store = jsonStore(ctx.api.storage);
      // KEY_LAST_RUN is when the sync finished; the watermark is the fallback (v1 data).
      return (
        (await store.get<string | null>(KEY_LAST_RUN, null)) ??
        (await store.get<string | null>(KEY_LAST_SYNC, null))
      );
    },
  });

  const { data: autoSyncError } = useQuery({
    queryKey: ["monzo_auto_sync_error", isBusy, lastSyncIso],
    queryFn: () => loadAutoSyncError(ctx, lastSyncIso),
  });

  const openSettings = () => ctx.api.navigation.navigate(addonRoute(ADDON_ID, "settings"));
  const openImport = () => ctx.api.navigation.navigate(addonRoute(ADDON_ID, "import"));

  const connected = !!status?.connected;
  const canSync = connected && !isBusy;
  // Decided from the error text: worth a link to Settings when it is about the connection. A
  // refusal or stop by the sync lock is not about the connection, whatever its wording.
  // A refusal never hides what was on screen: the error from before it stays, with the notice.
  const failure = errorIsBusy ? previousError : error;
  const needsSettings = /mapping|settings|reconnect|client|approve|connect/i.test(failure ?? "");

  return (
    <PageShell
      iconName="Wallet"
      heading="Monzo"
      description="Sync your Monzo transactions into Wealthfolio."
      actions={
        <>
          <Button className="flex-1 sm:flex-none" variant="outline" onClick={openSettings}>
            <Icons.Settings size={16} className="me-1" weight="duotone" aria-hidden="true" />
            Settings
          </Button>
          <Button className="flex-1 sm:flex-none" variant="outline" onClick={openImport}>
            <Icons.Import size={16} className="me-1" weight="duotone" aria-hidden="true" />
            Import CSV
          </Button>
          <Button className="flex-1 sm:flex-none" onClick={sync} disabled={!canSync}>
            {isSyncing || isBusy ? (
              <Icons.Spinner size={16} className="me-1 animate-spin" aria-hidden="true" />
            ) : (
              <Icons.Refresh size={16} className="me-1" weight="duotone" aria-hidden="true" />
            )}
            {isSyncing ? "Syncing…" : isBusy ? "Busy…" : "Sync now"}
          </Button>
        </>
      }
    >
      {error && errorIsBusy && (
        <Notice tone="info" role="status">
          {error}
        </Notice>
      )}

      {failure && (
        <AlertFeedback variant="error" title="Sync failed">
          <div className="space-y-2">
            <p>{failure}</p>
            {needsSettings && (
              <Button variant="link" size="sm" className="h-auto px-0" onClick={openSettings}>
                Open settings
              </Button>
            )}
          </div>
        </AlertFeedback>
      )}

      {autoSyncError && !failure && (
        <Notice tone="warning" title="Automatic sync failed">
          The last automatic sync ({relativeTime(autoSyncError.at)}) failed: {autoSyncError.message}{" "}
          {autoSyncError.slow
            ? "It tries again by itself."
            : "Press Sync now to see the details, or check the connection in Settings."}
        </Notice>
      )}

      <SyncActivity phases={PHASES} isSyncing={isSyncing} progress={progress} steps={steps} />

      {!connected ? (
        <Card>
          <CardContent className="py-10">
            <EmptyPlaceholder
              icon={<Icons.Wallet size={28} weight="duotone" aria-hidden="true" />}
              title="Connect your Monzo account"
              description="Add your Monzo developer client in Settings and connect your account to sync transactions into Wealthfolio. Cash accounts are created for you. You can also import a Monzo CSV export."
            >
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                <Button onClick={openSettings}>
                  <Icons.Settings size={16} className="me-1" weight="duotone" aria-hidden="true" />
                  Open settings
                </Button>
                <Button variant="outline" onClick={openImport}>
                  <Icons.Import size={16} className="me-1" weight="duotone" aria-hidden="true" />
                  Import CSV
                </Button>
              </div>
            </EmptyPlaceholder>
          </CardContent>
        </Card>
      ) : (
        <StatusCard
          connected={connected}
          lastSyncIso={lastSyncIso ?? null}
          result={lastResult}
          isSyncing={isSyncing}
        />
      )}
    </PageShell>
  );
}
