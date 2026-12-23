import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  Icons,
  Separator,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@wealthfolio/ui";
import { LastSynced, SectionTitle, StatTiles, StatusBadge, SyncLog, type Stat } from "@wf-addons/kit/ui";
import type { SyncResult } from "../types";

interface StatusCardProps {
  connected: boolean;
  lastSyncIso: string | null;
  result: SyncResult | null;
  isSyncing: boolean;
}

export function StatusCard({ connected, lastSyncIso, result, isSyncing }: StatusCardProps) {
  const stats: Stat[] = result ? buildStats(result) : [];

  return (
    <Card>
      <CardHeader className="space-y-2 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <SectionTitle>Status</SectionTitle>
          <StatusBadge state={connected ? "ok" : "off"}>{connected ? "Connected" : "Not connected"}</StatusBadge>
        </div>
        <CardDescription>
          <LastSynced iso={lastSyncIso} className="text-xs" />
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {!result && !isSyncing && connected && (
          <p className="text-muted-foreground flex items-start gap-1.5 text-sm">
            <Icons.Info size={16} weight="duotone" aria-hidden="true" className="mt-0.5 shrink-0" />
            Ready to sync. Monzo shares your full history only for 5 minutes after you connect, then
            just the last 90 days; use CSV import for anything older.
          </p>
        )}
        {stats.length > 0 && <StatTiles stats={stats} />}
        {result && <DetailTabs result={result} />}
      </CardContent>
    </Card>
  );
}

function buildStats(r: SyncResult): Stat[] {
  const out: Stat[] = [
    { label: "Imported", value: r.imported, icon: "CheckCircle", tone: "success" },
    { label: "Already imported", value: r.duplicates, icon: "Copy", tone: "muted" },
  ];
  if (r.skipped > 0) out.push({ label: "Skipped", value: r.skipped, icon: "AlertTriangle", tone: "warning" });
  return out;
}

function DetailTabs({ result }: { result: SyncResult }) {
  const hasCategories = result.breakdown && Object.keys(result.breakdown).length > 0;
  const hasLog = result.log && result.log.length > 0;
  if (!hasCategories && !hasLog) return null;
  return (
    <Tabs defaultValue={hasCategories ? "categories" : "log"}>
      <TabsList className="grid w-full grid-cols-2">
        <TabsTrigger value="categories" disabled={!hasCategories}>Spending</TabsTrigger>
        <TabsTrigger value="log" disabled={!hasLog}>Log</TabsTrigger>
      </TabsList>
      <TabsContent value="categories" className="mt-3">
        {hasCategories ? <CategoryList breakdown={result.breakdown!} /> : null}
      </TabsContent>
      <TabsContent value="log" className="mt-3">
        {hasLog ? (
          <SyncLog lines={result.log!} label="Log of the last sync" />
        ) : null}
      </TabsContent>
    </Tabs>
  );
}

const CATEGORY_ICON: Record<string, string> = {
  "Eating Out": "Receipt", Groceries: "Store", Transport: "ArrowRightLeft", Shopping: "Package",
  Bills: "FileText", Entertainment: "Star", General: "Dot", Cash: "Coins", Holidays: "Globe",
  Transfers: "ArrowRightLeft", Income: "HandCoins", "Personal Care": "User", Family: "Users",
};

function CategoryList({ breakdown }: { breakdown: Record<string, number> }) {
  const rows = Object.entries(breakdown)
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1]);
  if (rows.length === 0) return <p className="text-muted-foreground text-sm">No spending in this sync.</p>;
  return (
    <div className="space-y-1">
      {rows.map(([label, count], i) => {
        const iconName = CATEGORY_ICON[label] ?? "Dot";
        const Icon = (Icons as Record<string, typeof Icons.Dot>)[iconName] ?? Icons.Dot;
        return (
          <div key={label}>
            {i > 0 && <Separator />}
            <div className="flex items-center justify-between py-1.5 text-sm">
              <span className="flex items-center gap-2">
                <Icon size={16} weight="duotone" aria-hidden="true" className="text-muted-foreground" />
                {label}
              </span>
              <span className="tabular-nums font-medium">{count}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}
