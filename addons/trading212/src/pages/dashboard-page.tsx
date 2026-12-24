import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertFeedback,
  Button,
  Card,
  CardContent,
  EmptyPlaceholder,
  Icons,
} from "@wealthfolio/ui";
import { Fragment, useEffect, useState } from "react";
import { addonRoute, type AddonPageProps } from "@wf-addons/kit";
import { Notice, PageShell, StatTiles, SyncActivity, type SyncPhase } from "@wf-addons/kit/ui";
import { ADDON_ID } from "../constants";
import { useSync } from "../hooks/use-sync";
import { activeCardAccountId, ensureMigrated, getConnections, getSettings } from "../hooks/use-config";
import type { SyncPhaseId, SyncResult, T212TrackingMode } from "../types";
import { ConnectionCard } from "../components/connection-card";
import { CardAccountCard, CashIsaCard } from "../components/account-cards";
import { useCashIsa } from "../hooks/use-cash-isa";

const PHASES: SyncPhase<SyncPhaseId>[] = [
  { phase: "export", label: "Fetch", icon: "Download" },
  { phase: "map", label: "Match", icon: "Search" },
  { phase: "import", label: "Import", icon: "Import" },
  // Holdings and cash are compared with Trading 212's in this phase: it is not over yet.
  { phase: "done", label: "Check", icon: "CheckCircle" },
];

interface ModeDrift {
  id: string;
  name: string;
  from: T212TrackingMode;
  to: T212TrackingMode;
}

const modeLabel = (m: T212TrackingMode) => (m === "HOLDINGS" ? "Holdings" : "Transactions");

export default function DashboardPage({ ctx }: AddonPageProps) {
  const queryClient = useQueryClient();
  const { isSyncing, isBusy, results, error, errorIsBusy, previousError, progress, steps, syncAll } =
    useSync(ctx, { restore: true });
  const [migrated, setMigrated] = useState(false);
  const [pendingDrifts, setPendingDrifts] = useState<ModeDrift[]>([]);

  useEffect(() => {
    // The v1 → v2 storage migration runs on enable; wait for it before reading storage.
    ensureMigrated(ctx)
      .catch(() => undefined)
      .finally(() => setMigrated(true));
  }, [ctx]);

  const { data: connections } = useQuery({
    queryKey: ["t212_connections", migrated, isSyncing],
    queryFn: () => getConnections(ctx),
    enabled: migrated,
  });

  const { data: settings } = useQuery({
    queryKey: ["t212_settings", migrated],
    queryFn: () => getSettings(ctx),
    enabled: migrated,
  });

  // Every Wealthfolio account the add-on fills: names of card accounts, and the Cash ISA.
  const { data: accounts } = useQuery({
    queryKey: ["wf_accounts"],
    queryFn: () => ctx.api.accounts.getAll(),
    enabled: migrated,
  });
  const { data: cashIsa, isPending: cashIsaPending } = useCashIsa(ctx, migrated);
  const listedCashIsa = cashIsa?.listed ? cashIsa.account : null;

  // A sync can create a card account; pick it up once the sync finishes.
  useEffect(() => {
    if (!isSyncing) void queryClient.invalidateQueries({ queryKey: ["wf_accounts"] });
  }, [isSyncing, queryClient]);

  const connected = (connections?.length ?? 0) > 0;
  const needCredentials = (connections ?? []).filter((c) => c.needsCredentials);
  const syncable = (connections ?? []).some((c) => !c.needsCredentials);
  const canSync = connected && syncable && !isBusy;
  // A refusal never hides what was on screen: the error from before it stays, with the notice.
  const failure = errorIsBusy ? previousError : error;
  const resultFor = (id: string): SyncResult | undefined =>
    results?.perAccount.find((r) => r.connectionId === id);

  function openSettings() {
    ctx.api.navigation.navigate(addonRoute(ADDON_ID, "settings"));
  }

  // Detect accounts whose tracking mode was changed in Wealthfolio after setup. The
  // add-on can't change it back, so re-syncing means clearing the old mode's data —
  // confirm that destructive step before running.
  async function handleSync() {
    const conns = connections ?? [];
    const accounts = await ctx.api.accounts.getAll();
    const drifts: ModeDrift[] = [];
    for (const c of conns) {
      const live = accounts.find((a) => a.id === c.accountId)?.trackingMode;
      const current = (c.trackingMode ?? "TRANSACTIONS") as T212TrackingMode;
      if (live && live !== "NOT_SET" && live !== current) {
        drifts.push({ id: c.id, name: c.name, from: current, to: live });
      }
    }
    if (drifts.length > 0) {
      setPendingDrifts(drifts);
      return;
    }
    syncAll();
  }

  function confirmDrifts() {
    const ids = new Set(pendingDrifts.map((d) => d.id));
    setPendingDrifts([]);
    syncAll(ids);
  }

  function cancelDrifts() {
    setPendingDrifts([]);
    syncAll(new Set());
  }

  return (
    <>
      <AlertDialog open={pendingDrifts.length > 0} onOpenChange={(o) => !o && setPendingDrifts([])}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Tracking mode changed</AlertDialogTitle>
            <AlertDialogDescription render={<div className="space-y-2" />}>
                <p>
                  The tracking mode of {pendingDrifts.length > 1 ? "these accounts was" : "this account was"}{" "}
                  changed in Wealthfolio. Re-syncing rebuilds {pendingDrifts.length > 1 ? "them" : "it"} in
                  the new mode:
                </p>
                <ul className="list-disc ps-5">
                  {pendingDrifts.map((d) => (
                    <li key={d.id}>
                      <strong>{d.name}</strong>: {modeLabel(d.from)} → {modeLabel(d.to)}.{" "}
                      {d.from === "TRANSACTIONS" ? (
                        <>
                          The imported activities are <strong>deleted</strong>.
                        </>
                      ) : (
                        <>
                          The full history is imported; the Holdings snapshots are kept (unused in
                          Transactions mode).
                        </>
                      )}
                    </li>
                  ))}
                </ul>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={cancelDrifts}>Skip these</AlertDialogCancel>
            <AlertDialogAction onClick={confirmDrifts}>Re-sync</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <PageShell
        iconName="TrendingUp"
        heading="Trading 212"
        description="Sync your Trading 212 activity into Wealthfolio."
        actions={
          <>
            <Button className="flex-1 sm:flex-none" variant="outline" onClick={openSettings}>
              <Icons.Settings size={16} className="me-1" weight="duotone" aria-hidden="true" />
              Settings
            </Button>
            <Button className="flex-1 sm:flex-none" onClick={handleSync} disabled={!canSync}>
              <Icons.Refresh size={16} className={`me-1 ${isSyncing || isBusy ? "animate-spin" : ""}`} weight="duotone" aria-hidden="true" />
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
            {failure}
          </AlertFeedback>
        )}

        {needCredentials.length > 0 && (
          <Notice tone="warning" title={needCredentials.length > 1 ? "Some accounts need a new API key" : "An account needs a new API key"}>
            <p>
              {needCredentials.map((c) => c.name).join(", ")} {needCredentials.length > 1 ? "were" : "was"} set up
              with an old single API key, which Trading 212 no longer accepts, so{" "}
              {needCredentials.length > 1 ? "they aren't" : "it isn't"} synced. Enter the API key ID and secret under
              Settings → Edit.
            </p>
            <Button variant="outline" size="sm" className="mt-2" onClick={openSettings}>
              Open settings
            </Button>
          </Notice>
        )}

        <SyncActivity phases={PHASES} isSyncing={isSyncing} progress={progress} steps={steps} />

        {!connected && !listedCashIsa && migrated && !cashIsaPending && (
          <Card>
            <CardContent className="py-10">
              <EmptyPlaceholder
                icon={<Icons.TrendingUp size={28} weight="duotone" aria-hidden="true" />}
                title="Connect a Trading 212 account"
                description="Add your API key ID and secret in Settings to sync trades, dividends, deposits, withdrawals, fees and (optionally) card spending — or import a Cash ISA from its CSV export."
              >
                <Button className="mt-4" onClick={openSettings}>
                  <Icons.Plus size={16} className="me-1" weight="duotone" aria-hidden="true" />
                  Open settings
                </Button>
              </EmptyPlaceholder>
            </CardContent>
          </Card>
        )}

        {connections?.map((conn) => {
          const result = resultFor(conn.id);
          const cardId = activeCardAccountId(conn, settings);
          const cardAccount = cardId ? accounts?.find((a) => a.id === cardId) : undefined;
          return (
            <Fragment key={conn.id}>
              <ConnectionCard
                ctx={ctx}
                settings={settings ?? undefined}
                conn={conn}
                result={result}
                isSyncing={isSyncing}
              />
              {cardAccount && (
                <CardAccountCard
                  ctx={ctx}
                  conn={conn}
                  name={cardAccount.name}
                  accountType={cardAccount.accountType}
                  result={result}
                  isSyncing={isSyncing}
                />
              )}
            </Fragment>
          );
        })}

        {listedCashIsa && (
          <CashIsaCard
            ctx={ctx}
            name={listedCashIsa.name}
            lastImport={cashIsa?.lastImport ?? null}
          />
        )}

        {results && results.perAccount.length > 1 && (
          <div role="status">
            <StatTiles
              stats={[
                { label: "Imported, all accounts", value: results.totals.imported, icon: "CheckCircle", tone: "success" },
                { label: "Already imported", value: results.totals.duplicates, icon: "Copy", tone: "muted" },
                ...(results.totals.unresolved > 0
                  ? [{ label: "Skipped: no matching symbol", value: results.totals.unresolved, icon: "AlertTriangle" as const, tone: "warning" as const }]
                  : []),
              ]}
            />
          </div>
        )}
      </PageShell>
    </>
  );
}
