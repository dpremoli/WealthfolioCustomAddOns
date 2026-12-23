import type { AddonContext } from "@wealthfolio/addon-sdk";
import { Badge, Button, Card, CardContent, CardDescription, CardHeader, Icons } from "@wealthfolio/ui";
import { LastSynced, SectionTitle, StatTiles } from "@wf-addons/kit/ui";
import type { SyncResult, T212Connection } from "../types";
import { useState } from "react";
import { CashIsaImport } from "./cash-isa-import";
import { useConnectionSyncState } from "./connection-card";

/** The "<name> Card" account a connection's card spending is synced into. */
export function CardAccountCard({
  ctx,
  conn,
  name,
  accountType,
  result,
  isSyncing,
}: {
  ctx: AddonContext;
  conn: T212Connection;
  /** The Wealthfolio account's name (it may have been renamed there). */
  name: string;
  accountType?: string;
  result?: SyncResult;
  isSyncing: boolean;
}) {
  const { data: syncState } = useConnectionSyncState(ctx, conn, isSyncing, result);
  const card = result?.card;

  return (
    <Card>
      <CardHeader className="space-y-2 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <SectionTitle>{name}</SectionTitle>
          <Badge variant="outline" className="gap-1">
            <Icons.CreditCard size={12} weight="duotone" aria-hidden="true" />
            Card
          </Badge>
          <Badge variant="secondary" className="gap-1">
            <Icons.Wallet size={12} weight="duotone" aria-hidden="true" />
            {accountType === "CREDIT_CARD" ? "Credit card" : "Cash"}
          </Badge>
        </div>
        <CardDescription className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <LastSynced iso={syncState?.cardLastSync ?? null} />
          <span className="text-muted-foreground flex items-center gap-1">
            <Icons.Link size={12} weight="duotone" aria-hidden="true" /> Synced with {conn.name}
          </span>
        </CardDescription>
      </CardHeader>
      <CardContent>
        {card ? (
          <StatTiles
            stats={[
              { label: "Imported", value: card.imported, icon: "CheckCircle", tone: "success" },
              { label: "Already imported", value: card.duplicates, icon: "Copy", tone: "muted" },
            ]}
          />
        ) : (
          <p className="text-muted-foreground flex items-start gap-1.5 text-sm">
            <Icons.Clock size={14} className="mt-0.5 shrink-0" weight="duotone" aria-hidden="true" />
            Card spending syncs with {conn.name}.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

/** The Cash ISA, which has no API access and is kept up to date from its CSV exports. */
export function CashIsaCard({
  ctx,
  name,
  lastImport,
}: {
  ctx: AddonContext;
  name: string;
  lastImport: string | null;
}) {
  const [importing, setImporting] = useState(false);
  return (
    <Card>
      <CardHeader className="space-y-2 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <SectionTitle>{name}</SectionTitle>
          <CashIsaBadges size={11} />
          <div className="ms-auto">
            <Button variant="outline" size="sm" onClick={() => setImporting((v) => !v)} aria-expanded={importing}>
              <Icons.Import size={14} className="me-1" weight="duotone" aria-hidden="true" />
              Import CSV
            </Button>
          </div>
        </div>
        <CardDescription className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <LastSynced label="Last import" iso={lastImport} />
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-muted-foreground flex items-start gap-1.5 text-sm">
          <Icons.Info size={14} className="mt-0.5 shrink-0" weight="duotone" aria-hidden="true" />
          Trading 212's API doesn't cover the Cash ISA. Import new CSV exports to bring it up to date.
        </p>
        {importing && (
          <div className="rounded-md border bg-muted/20 p-3">
            <CashIsaImport ctx={ctx} />
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/** "Cash ISA" + "CSV import": what sets the Cash ISA apart from the API connections. */
export function CashIsaBadges({ size }: { size: number }) {
  return (
    <>
      <Badge variant="info-subtle" className="gap-1">
        <Icons.PiggyBank size={size} weight="duotone" aria-hidden="true" />
        Cash ISA
      </Badge>
      <Badge variant="outline" className="gap-1">
        <Icons.FileText size={size} weight="duotone" aria-hidden="true" />
        CSV import
      </Badge>
    </>
  );
}
