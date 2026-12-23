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
  Badge,
  Button,
  Card,
  CardContent,
  EmptyPlaceholder,
  Icons,
} from "@wealthfolio/ui";
import { Fragment, useEffect, useState } from "react";
import { addonRoute, type AddonPageProps } from "@wf-addons/kit";
import { PageShell, SyncActivity, type SyncPhase } from "@wf-addons/kit/ui";
import { ADDON_ID, SETTINGS_ADD_CASH_ISA } from "../constants";
import { useSync } from "../hooks/use-sync";
import { activeCardAccountId, ensureMigrated, getConnections, getSettings } from "../hooks/use-config";
import type { SyncPhaseId, SyncResult, T212TrackingMode } from "../types";
import { ConnectionCard } from "../components/connection-card";
import { CardAccountCard, CashIsaCard } from "../components/account-cards";
import { useCashIsa } from "../hooks/use-cash-isa";

const PHASES: SyncPhase<SyncPhaseId>[] = [
  { phase: "export", label: "Fetching", icon: "Download" },
  { phase: "map", label: "Matching", icon: "Search" },
  { phase: "import", label: "Importing", icon: "Import" },
  { phase: "done", label: "Done", icon: "CheckCircle" },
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
  const { isSyncing, results, error, progress, steps, syncAll } = useSync(ctx, { restore: true });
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
  const canSync = connected && syncable && !isSyncing;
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
            <Button className="flex-1 sm:flex-none" variant="outline" size="lg" onClick={openSettings}>
              <Icons.Settings size={16} className="me-1" weight="duotone" />
              Settings
            </Button>
            <Button className="flex-1 sm:flex-none" onClick={handleSync} disabled={!canSync} size="lg">
              <Icons.Refresh size={16} className={`me-1 ${isSyncing ? "animate-spin" : ""}`} weight="bold" />
              {isSyncing ? "Syncing…" : "Sync All"}
            </Button>
          </>
        }
      >
        {error && (
          <Card className="border-destructive">
            <CardContent className="pt-6 flex items-start gap-2 text-sm" role="alert">
              <Icons.AlertTriangle size={18} className="shrink-0 text-destructive" weight="duotone" />
              <span>{error}</span>
            </CardContent>
          </Card>
        )}

        {needCredentials.length > 0 && (
          <Card className="border-warning/40">
            <CardContent className="flex flex-wrap items-center justify-between gap-3 pt-6 text-sm">
              <div className="flex items-start gap-2">
                <Icons.AlertTriangle size={18} className="mt-0.5 shrink-0 text-warning" weight="duotone" />
                <span>
                  {needCredentials.map((c) => c.name).join(", ")}{" "}
                  {needCredentials.length > 1 ? "need" : "needs"} credentials: re-enter the API key
                  ID and secret in Settings. Legacy single-key access is no longer supported, so{" "}
                  {needCredentials.length > 1 ? "these are" : "this is"} skipped until then.
                </span>
              </div>
              <Button variant="outline" size="sm" onClick={openSettings}>
                Open Settings
              </Button>
            </CardContent>
          </Card>
        )}

        <SyncActivity phases={PHASES} isSyncing={isSyncing} progress={progress} steps={steps} />

        {!connected && !listedCashIsa && migrated && !cashIsaPending && (
          <Card>
            <CardContent className="py-10">
              <EmptyPlaceholder
                icon={
                  <div className="rounded-full bg-muted p-4">
                    <Icons.TrendingUp size={28} weight="duotone" />
                  </div>
                }
                title="Connect a Trading 212 account"
                description="Add your API key ID and secret in Settings to sync trades, dividends, deposits, withdrawals, fees and (optionally) card spending — or import a Cash ISA from its CSV export."
              >
                <Button className="mt-4" onClick={openSettings}>
                  <Icons.Plus size={16} className="me-1" weight="bold" />
                  Open Settings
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
            name={listedCashIsa.name}
            lastImport={cashIsa?.lastImport ?? null}
            onImport={() => ctx.api.navigation.navigate(addonRoute(ADDON_ID, SETTINGS_ADD_CASH_ISA))}
          />
        )}

        {results && results.perAccount.length > 1 && (
          <div className="text-muted-foreground flex flex-wrap justify-center gap-3 text-sm">
            <Badge variant="success" className="gap-1">
              <Icons.CheckCircle size={11} weight="duotone" />
              {results.totals.imported} imported
            </Badge>
            <Badge variant="secondary" className="gap-1">
              <Icons.Copy size={11} weight="duotone" />
              {results.totals.duplicates} duplicates
            </Badge>
            {results.totals.unresolved > 0 && (
              <Badge variant="warning" className="gap-1">
                <Icons.AlertTriangle size={11} weight="duotone" />
                {results.totals.unresolved} unmatched
              </Badge>
            )}
          </div>
        )}
      </PageShell>
    </>
  );
}
