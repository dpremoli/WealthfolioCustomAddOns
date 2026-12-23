import type { AddonContext } from "@wealthfolio/addon-sdk";
import {
  AlertFeedback,
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  Icons,
  ScrollArea,
  Separator,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  cn,
} from "@wealthfolio/ui";
import { useQuery } from "@tanstack/react-query";
import { connectionKind, getSymbolMap, getSyncState, kindLabel } from "../hooks/use-config";
import type { ConnectionSyncState, SyncResult, T212Connection, T212Settings } from "../types";
import { LastSynced, Notice, SectionTitle, StatTiles, SyncLog, type Stat } from "@wf-addons/kit/ui";
import { exchangeLabel, parseSymbolMap } from "../lib/format";
import { ConnectionHealth } from "./connection-status";

interface ConnectionCardProps {
  ctx: AddonContext;
  settings: T212Settings | undefined;
  conn: T212Connection;
  result?: SyncResult;
  isSyncing: boolean;
}

const TYPE_ICON = {
  BUY: "TrendingUp", SELL: "TrendingDown", DIVIDEND: "HandCoins", INTEREST: "Percent",
  DEPOSIT: "ArrowDown", WITHDRAWAL: "ArrowUp", FEE: "Receipt", TRANSFER_IN: "ArrowDownLeft",
  TRANSFER_OUT: "ArrowUpRight", Card: "CreditCard", Holdings: "Briefcase",
} as const;

/** A connection's sync state, refreshed when a sync starts or finishes. */
export function useConnectionSyncState(
  ctx: AddonContext,
  conn: T212Connection,
  isSyncing: boolean,
  result: SyncResult | undefined,
) {
  return useQuery({
    queryKey: ["t212_sync_state", conn.id, isSyncing, result?.finishedAt],
    queryFn: () => getSyncState(ctx, conn.id),
  });
}

export function ConnectionCard({ ctx, settings, conn, result, isSyncing }: ConnectionCardProps) {
  const { data: syncState } = useConnectionSyncState(ctx, conn, isSyncing, result);
  const lastSync = syncState?.lastSync;
  const kind = connectionKind(conn);

  const mode = conn.trackingMode ?? "TRANSACTIONS";
  const stats: Stat[] = result
    ? buildStats(result)
    : [];

  return (
    <Card>
      <CardHeader className="space-y-2 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <SectionTitle>{conn.name}</SectionTitle>
          <Badge variant="outline" className="gap-1">
            <Icons.Wallet size={12} weight="duotone" aria-hidden="true" />
            {kindLabel(kind)}
          </Badge>
          <Badge variant={mode === "HOLDINGS" ? "info" : "secondary"} className="gap-1">
            <Icons.Activity size={12} weight="duotone" aria-hidden="true" />
            {mode === "HOLDINGS" ? "Holdings" : "Transactions"}
          </Badge>
          <div className="ms-auto">
            <ConnectionHealth ctx={ctx} settings={settings} conn={conn} />
          </div>
        </div>
        <CardDescription className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <LastSynced iso={lastSync ?? null} />
          {mode === "TRANSACTIONS" && syncState?.verification && <VerificationBadge v={syncState.verification} />}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {conn.needsCredentials && !result?.error && (
          <Notice tone="warning" title="Needs a new API key">
            This account was set up with an old single API key, which Trading 212 no longer accepts, so it isn't
            synced. Enter its API key ID and secret under Settings → Edit.
          </Notice>
        )}
        {result?.error && (
          <ResultProblem result={result} />
        )}
        {!result && !isSyncing && !conn.needsCredentials && (
          <p className="text-muted-foreground flex items-center gap-1.5 text-sm">
            <Icons.Clock size={16} weight="duotone" aria-hidden="true" />
            Ready to sync.
          </p>
        )}
        {stats.length > 0 && <StatTiles stats={stats} />}
        {/* Also after an error: it says "see the log", so the Log tab must be there. */}
        {result && <DetailTabs ctx={ctx} result={result} />}
      </CardContent>
    </Card>
  );
}

/** Whether the account matched Trading 212's positions and cash when last checked. */
/**
 * What went wrong in the last sync. A sync that ran to the end but left rows out, or whose totals
 * differ from Trading 212's, did import: calling that "Sync failed" would send the user looking
 * for a problem with the connection.
 */
function ResultProblem({ result }: { result: SyncResult }) {
  const v = result.verification;
  if (v && !v.ok && result.error?.startsWith("Does not match Trading 212")) {
    const MAX = 5;
    return (
      <Notice tone="warning" title="Synced, but it doesn't match Trading 212">
        <ul className="list-disc space-y-0.5 ps-4">
          {v.mismatches.slice(0, MAX).map((m) => (
            <li key={m} className="break-words">
              {m}
            </li>
          ))}
        </ul>
        {v.mismatches.length > MAX && <p className="mt-1">…and {v.mismatches.length - MAX} more.</p>}
        <p className="mt-1">Every sync checks again, and this goes away once they match.</p>
      </Notice>
    );
  }
  // Only a sync that reached its end has a breakdown.
  return (
    <AlertFeedback variant="error" title={result.breakdown ? "Synced, but something was left out" : "Sync failed"}>
      {result.error}
    </AlertFeedback>
  );
}

function VerificationBadge({ v }: { v: NonNullable<ConnectionSyncState["verification"]> }) {
  // Saved before the check ran: it holds no differences to show, so it must not read as a mismatch.
  if (v.pending) {
    return (
      <Badge variant="secondary" className="gap-1">
        <Icons.Clock size={12} weight="duotone" aria-hidden="true" />
        Not checked against Trading 212 yet
      </Badge>
    );
  }
  const badge = v.ok ? (
    <Badge variant="success" className="gap-1">
      <Icons.CheckCircle size={12} weight="duotone" aria-hidden="true" />
      Matches Trading 212
    </Badge>
  ) : (
    <Badge variant="warning" className="gap-1">
      <Icons.AlertTriangle size={12} weight="duotone" aria-hidden="true" />
      {v.mismatches.length} difference{v.mismatches.length === 1 ? "" : "s"} from Trading 212
    </Badge>
  );
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger render={<span tabIndex={0} className="cursor-default rounded-sm" />}>{badge}</TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-md">
          {v.ok ? (
            `${v.positions} positions and the cash balance matched on ${new Date(v.checkedAt).toLocaleString()}.`
          ) : (
            <ul className="list-disc space-y-0.5 ps-4">
              {v.mismatches.slice(0, 12).map((m) => (
                <li key={m}>{m}</li>
              ))}
              {v.mismatches.length > 12 && <li>…and {v.mismatches.length - 12} more (see the sync log)</li>}
            </ul>
          )}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function buildStats(r: SyncResult): Stat[] {
  const out: Stat[] = [
    { label: "Imported", value: r.imported, icon: "CheckCircle", tone: "success" },
    { label: "Already imported", value: r.duplicates, icon: "Copy", tone: "muted" },
  ];
  if (r.unresolved > 0)
    out.push({ label: "Skipped: no matching symbol", value: r.unresolved, icon: "AlertTriangle", tone: "warning" });
  return out;
}

function DetailTabs({ ctx, result }: { ctx: AddonContext; result: SyncResult }) {
  const hasBreakdown = result.breakdown && Object.keys(result.breakdown).length > 0;
  const hasLog = result.log && result.log.length > 0;
  return (
    <Tabs defaultValue={result.error && hasLog ? "log" : hasBreakdown ? "summary" : hasLog ? "log" : "symbols"}>
      <TabsList className="grid w-full grid-cols-3">
        <TabsTrigger value="summary" disabled={!hasBreakdown}>Summary</TabsTrigger>
        <TabsTrigger value="symbols">Symbols</TabsTrigger>
        <TabsTrigger value="log" disabled={!hasLog}>Log</TabsTrigger>
      </TabsList>
      <TabsContent value="summary" className="mt-3">
        {hasBreakdown ? <BreakdownList breakdown={result.breakdown!} /> : null}
      </TabsContent>
      <TabsContent value="symbols" className="mt-3">
        <SymbolsTable ctx={ctx} />
      </TabsContent>
      <TabsContent value="log" className="mt-3">
        {hasLog ? (
          <SyncLog lines={result.log} />
        ) : null}
      </TabsContent>
    </Tabs>
  );
}

function BreakdownList({ breakdown }: { breakdown: Record<string, number> }) {
  const rows = Object.entries(breakdown)
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1]);
  if (rows.length === 0) return <p className="text-muted-foreground text-sm">No activity.</p>;
  return (
    <div className="space-y-1">
      {rows.map(([type, count], i) => {
        const iconName = (TYPE_ICON as Record<string, string>)[type] ?? "Dot";
        const Icon = (Icons as Record<string, typeof Icons.Dot>)[iconName] ?? Icons.Dot;
        return (
          <div key={type}>
            {i > 0 && <Separator />}
            <div className="flex items-center justify-between py-1.5 text-sm">
              <span className="flex items-center gap-2">
                <Icon size={14} weight="duotone" className="text-muted-foreground" />
                {labelFor(type)}
              </span>
              <span className="tabular-nums font-medium">{count}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function labelFor(type: string): string {
  switch (type) {
    case "BUY": return "Buys";
    case "SELL": return "Sells";
    case "DIVIDEND": return "Dividends";
    case "INTEREST": return "Interest";
    case "DEPOSIT": return "Deposits";
    case "WITHDRAWAL": return "Withdrawals";
    case "FEE": return "Fees";
    case "TRANSFER_IN": return "Transfers in";
    case "TRANSFER_OUT": return "Transfers out";
    case "Card": return "Card transactions";
    case "Holdings": return "Holdings snapshot";
    default: return type;
  }
}

function SymbolsTable({ ctx }: { ctx: AddonContext }) {
  const { data: map } = useQuery({
    queryKey: ["t212_symbol_map"],
    queryFn: () => getSymbolMap(ctx),
  });
  if (!map) return <p className="text-muted-foreground text-sm">Loading…</p>;
  const entries = parseSymbolMap(map);
  if (entries.length === 0)
    return (
      <p className="text-muted-foreground text-sm">
        No ticker resolutions cached yet — sync once to populate this.
      </p>
    );
  const matched = entries.filter((e) => e.symbol);
  const missed = entries.filter((e) => !e.symbol);
  return (
    <ScrollArea className="h-56 rounded-md border">
      <div className="divide-y">
        {matched.map((e) => (
          <div key={e.ticker} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
            <span className="text-muted-foreground font-mono text-xs">{e.ticker}</span>
            <div className="flex items-center gap-2">
              <span className="font-medium">{e.symbol}</span>
              {e.exchangeMic && (
                <Badge variant="outline" className="font-mono text-xs">
                  {exchangeLabel(e.exchangeMic)}
                </Badge>
              )}
              <Icons.CheckCircle size={14} className="text-success" weight="duotone" aria-hidden="true" />
            </div>
          </div>
        ))}
        {missed.length > 0 && matched.length > 0 && <Separator />}
        {missed.map((e) => (
          <div key={e.ticker} className={cn("flex items-center justify-between gap-2 px-3 py-2 text-sm")}>
            <span className="text-muted-foreground font-mono text-xs">{e.ticker}</span>
            <span className="text-warning flex items-center gap-1.5 text-xs">
              <Icons.AlertTriangle size={12} weight="duotone" aria-hidden="true" /> No match
            </span>
          </div>
        ))}
      </div>
    </ScrollArea>
  );
}
