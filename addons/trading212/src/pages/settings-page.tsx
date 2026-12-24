import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ActionConfirm,
  AlertFeedback,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  Icons,
  Input,
  Label,
  Separator,
  Switch,
} from "@wealthfolio/ui";
import { useEffect, useId, useRef, useState } from "react";
import type { Account, AddonContext } from "@wealthfolio/addon-sdk";
import { SyncBusyError, actionRefusalText, addonRoute, type AddonPageProps } from "@wf-addons/kit";
import {
  Choice,
  LastSynced,
  Notice,
  PageShell,
  SectionTitle,
  StatusMessage,
} from "@wf-addons/kit/ui";
import { EditConnection, type LinkedAccount } from "../components/edit-connection";
import { ADDON_ID } from "../constants";
import { isUnauthorized } from "../lib/t212-client";
import type { T212Connection, T212Env, T212Settings, T212TrackingMode } from "../types";
import {
  addConnection,
  activeCardAccountId,
  connectionKind,
  ensureMigrated,
  ensureProviderAccount,
  getConnections,
  getSettings,
  getSyncState,
  keyIdLast4,
  randomId,
  kindLabel,
  removeConnection,
  resetConnectionSyncState,
  saveCredentials,
  setSettings,
  verifyCredentials,
} from "../hooks/use-config";
import { ConnectionHealth } from "../components/connection-status";
import { CashIsaBankRef } from "../components/cash-isa-bank-ref";
import { CashIsaImport } from "../components/cash-isa-import";
import { CashIsaBadges } from "../components/account-cards";
import { CASH_ISA_QUERY_KEY, useCashIsa } from "../hooks/use-cash-isa";
import { DEFAULT_CASH_ISA_NAME, forgetCashIsa } from "../lib/cash-isa";
import { maskedKeyId } from "../lib/format";

type AddAccountType = "invest" | "isa" | "cash-isa";

const DEFAULT_NAME: Record<AddAccountType, string> = {
  invest: "Trading 212 (Invest)",
  isa: "Trading 212 (ISA)",
  "cash-isa": DEFAULT_CASH_ISA_NAME,
};

/** Human message for a failed credential check / API call. */
function describeError(err: unknown): string {
  if (isUnauthorized(err))
    return "Trading 212 rejected the API key ID or secret. Check both, and that the key is for the environment you chose (Live or Demo).";
  return (err as Error).message;
}

/** The Wealthfolio accounts, to show each connection's current name and tracking mode. */
function useAccounts(ctx: AddonContext) {
  return useQuery({ queryKey: ["t212_accounts"], queryFn: () => ctx.api.accounts.getAll() });
}

function linkedAccount(
  accounts: Account[] | undefined,
  id: string | undefined
): LinkedAccount | undefined {
  const a = id ? accounts?.find((x) => x.id === id) : undefined;
  return a ? { name: a.name, trackingMode: a.trackingMode } : undefined;
}

function ConnectionRow({
  ctx,
  settings,
  conn,
  onChanged,
}: {
  ctx: AddonContext;
  settings: T212Settings;
  conn: T212Connection;
  onChanged: () => void;
}) {
  const queryClient = useQueryClient();
  const [resetDone, setResetDone] = useState(false);
  // The lock said no to a reset or a removal: information. Refused outright, nothing was done; stopped
  // partway (reason "lost"), some of it was, and pressing the button again finishes it.
  const [busyNote, setBusyNote] = useState<{ title: string; text: string } | null>(null);
  // Both take 2 s or more (the lock settles first): a second press must not be possible meanwhile.
  const [removing, setRemoving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [editing, setEditing] = useState(!!conn.needsCredentials);
  const { data: accounts } = useAccounts(ctx);
  const account = linkedAccount(accounts, conn.accountId);
  const { data: syncState } = useQuery({
    queryKey: ["t212_sync_state_row", conn.id],
    queryFn: () => getSyncState(ctx, conn.id),
  });
  const mode = conn.trackingMode ?? "TRANSACTIONS";
  const name = account?.name ?? conn.name;

  async function remove() {
    setBusyNote(null);
    setRemoving(true);
    try {
      await removeConnection(ctx, conn.id);
    } catch (err) {
      if (!(err instanceof SyncBusyError)) throw err;
      setBusyNote({ title: "Not removed", text: actionRefusalText(err, "Remove") });
      // Stopped partway: some of it is gone, so show what is left.
      if (err.reason === "lost") onChanged();
      return;
    } finally {
      setRemoving(false);
    }
    onChanged();
  }

  async function reset() {
    setBusyNote(null);
    setResetDone(false);
    setResetting(true);
    try {
      await resetConnectionSyncState(ctx, conn.id);
    } catch (err) {
      if (!(err instanceof SyncBusyError)) throw err;
      setBusyNote({ title: "Not reset", text: actionRefusalText(err, "Reset") });
      if (err.reason === "lost") onChanged();
      return;
    } finally {
      setResetting(false);
    }
    // Without explicit invalidation the "Last sync" badge keeps showing the old time
    // because every component reads its own copy of the sync state.
    await queryClient.invalidateQueries({ queryKey: ["t212_sync_state_row", conn.id] });
    await queryClient.invalidateQueries({ queryKey: ["t212_sync_state", conn.id] });
    setResetDone(true);
    onChanged();
  }

  const kind = connectionKind(conn);
  return (
    <div className="flex flex-col gap-3 rounded-lg border bg-card p-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate font-medium">{name}</h3>
            <ConnectionHealth ctx={ctx} settings={settings} conn={conn} />
          </div>
          <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <Badge variant="outline" className="gap-1">
              <Icons.Globe size={12} weight="duotone" aria-hidden="true" />
              {settings.env === "live" ? "Live" : "Demo"}
            </Badge>
            <Badge variant={kind === "isa" ? "info-subtle" : "secondary"} className="gap-1">
              <Icons.Wallet size={12} weight="duotone" aria-hidden="true" />
              {kindLabel(kind)}
            </Badge>
            <Badge variant="secondary" className="gap-1">
              <Icons.Activity size={12} weight="duotone" aria-hidden="true" />
              {mode === "HOLDINGS" ? "Holdings" : "Transactions"}
            </Badge>
            {activeCardAccountId(conn, settings) && (
              <Badge variant="outline" className="gap-1">
                <Icons.CreditCard size={12} weight="duotone" aria-hidden="true" />
                Card
              </Badge>
            )}
            <span
              className="font-mono"
              aria-label={`API key ending ${conn.keyIdLast4 ?? "unknown"}`}
            >
              {maskedKeyId(conn.keyIdLast4)}
            </span>
            <LastSynced iso={syncState?.lastSync ?? null} />
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setEditing((v) => !v)}
            aria-expanded={editing}
          >
            <Icons.Pencil size={16} className="me-1" weight="duotone" aria-hidden="true" />
            Edit
          </Button>
          <ActionConfirm
            confirmTitle="Reset sync history?"
            confirmMessage={
              <span>
                The add-on forgets what it has already imported for this account, so the next sync
                reads the whole history again. Wealthfolio still skips rows it already has, so
                nothing is counted twice. No account or activity is deleted.
              </span>
            }
            confirmButtonText="Reset"
            confirmButtonVariant="destructive"
            isPending={resetting}
            handleConfirm={reset}
            button={
              <Button variant="outline" size="sm">
                <Icons.RefreshCw size={16} className="me-1" weight="duotone" aria-hidden="true" />
                Reset
              </Button>
            }
          />
          <ActionConfirm
            confirmTitle="Remove this account from the add-on?"
            confirmMessage={
              <span>
                The add-on forgets its API key and sync history. The Wealthfolio account and its
                activities stay: delete the account in Wealthfolio's own account settings if you
                want it gone. To change the account instead, use Edit.
              </span>
            }
            confirmButtonText="Remove"
            confirmButtonVariant="destructive"
            isPending={removing}
            handleConfirm={remove}
            button={
              <Button variant="outline" size="sm">
                <Icons.Trash size={16} className="me-1" weight="duotone" aria-hidden="true" />
                Remove
              </Button>
            }
          />
        </div>
      </div>
      {busyNote && (
        <Notice tone="info" role="status" title={busyNote.title}>
          {busyNote.text}
        </Notice>
      )}
      {conn.needsCredentials && (
        <AlertFeedback variant="warning" title="Needs a new API key">
          This account was set up with an old single API key, which Trading 212 no longer accepts.
          Enter its API key ID and secret under Edit; it isn't synced until you do.
        </AlertFeedback>
      )}
      {editing && (
        <EditConnection
          ctx={ctx}
          settings={settings}
          conn={conn}
          account={account}
          onClose={() => setEditing(false)}
          onSaved={() => {
            void queryClient.invalidateQueries({ queryKey: ["t212_status"] });
            onChanged();
          }}
        />
      )}
      {resetDone && (
        <StatusMessage tone="success">
          Sync history cleared. The next sync starts from the beginning.
        </StatusMessage>
      )}
    </div>
  );
}

/** The Cash ISA: no API key, so it is kept up to date by importing more CSV exports. */
function CashIsaRow({
  ctx,
  name,
  accountId,
  lastImport,
  onChanged,
}: {
  ctx: AddonContext;
  name: string;
  accountId: string;
  lastImport: string | null;
  onChanged: () => void;
}) {
  const [importing, setImporting] = useState(false);
  const { data: accounts } = useAccounts(ctx);
  const account = linkedAccount(accounts, accountId);

  async function remove() {
    await forgetCashIsa(ctx);
    onChanged();
  }

  return (
    <div className="flex flex-col gap-3 rounded-lg border bg-card p-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-1.5">
          <h3 className="truncate font-medium">{account?.name ?? name}</h3>
          <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <CashIsaBadges size={12} />
            <LastSynced iso={lastImport} label="Last import" />
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setImporting((v) => !v)}
            aria-expanded={importing}
          >
            <Icons.Import size={16} className="me-1" weight="duotone" aria-hidden="true" />
            Import CSV
          </Button>
          <ActionConfirm
            confirmTitle="Remove the Cash ISA from the add-on?"
            confirmMessage={
              <span>
                It stops being listed here. The Wealthfolio account and its activities stay: delete
                the account in Wealthfolio's own account settings if you want it gone. Importing
                again later adds nothing twice.
              </span>
            }
            confirmButtonText="Remove"
            confirmButtonVariant="destructive"
            isPending={false}
            handleConfirm={remove}
            button={
              <Button variant="outline" size="sm">
                <Icons.Trash size={16} className="me-1" weight="duotone" aria-hidden="true" />
                Remove
              </Button>
            }
          />
        </div>
      </div>
      {importing && (
        <div className="rounded-md border bg-muted/20 p-3">
          <CashIsaImport ctx={ctx} />
        </div>
      )}
      <CashIsaBankRef ctx={ctx} />
    </div>
  );
}

export default function SettingsPage({ ctx, location }: AddonPageProps) {
  const queryClient = useQueryClient();
  const startOnCashIsa = new URLSearchParams(location?.search ?? "").get("add") === "cash-isa";
  const addCardRef = useRef<HTMLDivElement>(null);
  const [migrated, setMigrated] = useState(false);

  const [env, setEnv] = useState<T212Env>("live");
  const [autoSync, setAutoSync] = useState(true);
  const [extractCard, setExtractCard] = useState(false);
  const [cardAccountType, setCardAccountType] = useState<"CASH" | "CREDIT_CARD">("CASH");
  const [monthlyInterest, setMonthlyInterest] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [adding, setAdding] = useState(startOnCashIsa);
  const fid = useId();

  const initialType: AddAccountType = startOnCashIsa ? "cash-isa" : "invest";
  const [accountType, setAccountType] = useState<AddAccountType>(initialType);
  const [trackingMode, setTrackingMode] = useState<T212TrackingMode>("HOLDINGS");
  const [name, setName] = useState(DEFAULT_NAME[initialType]);
  const [nameTouched, setNameTouched] = useState(false);
  const [keyId, setKeyId] = useState("");
  const [apiSecret, setApiSecret] = useState("");
  const [isConnecting, setIsConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    // The v1 → v2 storage migration runs on enable; wait for it before reading storage.
    ensureMigrated(ctx)
      .catch(() => undefined)
      .finally(() => setMigrated(true));
  }, [ctx]);

  const { data: settings } = useQuery({
    queryKey: ["t212_settings", migrated],
    queryFn: () => getSettings(ctx),
    enabled: migrated,
  });

  const { data: connections } = useQuery({
    queryKey: ["t212_connections", migrated],
    queryFn: () => getConnections(ctx),
    enabled: migrated,
  });

  useEffect(() => {
    if (settings) showSettings(settings);
  }, [settings]);

  // Until the saved options are here (null when none are), the page holds the defaults, and saving one
  // option would write those over the others: nothing can be changed yet.
  const settingsLoaded = settings !== undefined;

  function showSettings(s: T212Settings) {
    setEnv(s.env);
    setAutoSync(s.autoSync !== false);
    setExtractCard(s.extractCard === true);
    setCardAccountType(s.cardAccountType === "CREDIT_CARD" ? "CREDIT_CARD" : "CASH");
    setMonthlyInterest(s.monthlyInterest === true);
  }

  const { data: cashIsa } = useCashIsa(ctx, migrated);
  const listedCashIsa = cashIsa?.listed ? cashIsa.account : null;

  // Coming from the dashboard's Import CSV: scroll to Add account once the lists above it
  // have loaded, so it doesn't move away again.
  const loaded = connections !== undefined && cashIsa !== undefined;
  useEffect(() => {
    if (startOnCashIsa && loaded)
      addCardRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }, [startOnCashIsa, loaded]);

  function pickType(t: AddAccountType) {
    setAccountType(t);
    if (!nameTouched) setName(DEFAULT_NAME[t]);
  }

  /** Saves one option as soon as it is changed; a switch that could not be saved goes back. */
  async function saveOption(patch: Partial<T212Settings>) {
    const before: T212Settings = { env, autoSync, extractCard, cardAccountType, monthlyInterest };
    showSettings({ ...before, ...patch });
    setSettingsError(null);
    try {
      await setSettings(ctx, { ...before, ...patch });
      await queryClient.invalidateQueries({ queryKey: ["t212_settings"] });
      if (patch.env) await queryClient.invalidateQueries({ queryKey: ["t212_status"] });
    } catch (err) {
      showSettings(before);
      setSettingsError((err as Error).message);
    }
  }

  async function connectAndCreate() {
    setIsConnecting(true);
    setAdding(true);
    setError(null);
    setStatus(null);
    try {
      const s: T212Settings = { env, autoSync, extractCard, cardAccountType, monthlyInterest };
      if (!keyId.trim() || !apiSecret.trim())
        throw new Error("Enter both the API key ID and the API secret.");
      if (!name.trim()) throw new Error("Enter an account name.");

      // Validate against Trading 212 using a temporary secret (nothing is kept on failure).
      const id = randomId();
      const summary = await verifyCredentials(ctx, env, id, keyId, apiSecret);
      const accountId = await ensureProviderAccount(ctx, name.trim(), summary, trackingMode);

      const existing = await getConnections(ctx);
      if (existing.some((c) => c.accountId === accountId))
        throw new Error("This Trading 212 account is already connected.");

      await setSettings(ctx, s);
      await saveCredentials(ctx, id, keyId, apiSecret);
      await addConnection(ctx, {
        id,
        name: name.trim(),
        keyIdLast4: keyIdLast4(keyId),
        accountId,
        trackingMode,
        kind: accountType === "isa" ? "isa" : "invest",
      });

      queryClient.invalidateQueries({ queryKey: ["t212_connections"] });
      queryClient.invalidateQueries({ queryKey: ["t212_settings"] });
      setStatus(`Added "${name.trim()}" (${summary.currency}).`);
      setKeyId("");
      setApiSecret("");
      setNameTouched(false);
      setName(DEFAULT_NAME[accountType]);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setIsConnecting(false);
    }
  }

  function refresh() {
    queryClient.invalidateQueries({ queryKey: ["t212_connections"] });
    queryClient.invalidateQueries({ queryKey: CASH_ISA_QUERY_KEY });
  }

  function openDashboard() {
    ctx.api.navigation.navigate(addonRoute(ADDON_ID));
  }

  const hasConnections = (connections?.length ?? 0) > 0 || !!listedCashIsa;
  const hasApiAccounts = (connections?.length ?? 0) > 0;
  // With accounts already there, adding another is rare: keep its long form out of the way. It
  // stays open after adding one, so the result and the way to the first sync are seen.
  const showAdd = adding || (loaded && !hasConnections);
  const environment = settingsLoaded && (
    <Choice
      label="Environment"
      value={env}
      options={[
        { value: "live", label: "Live" },
        { value: "demo", label: "Demo / Practice" },
      ]}
      onChange={(v) => void saveOption({ env: v })}
    />
  );
  const isFirstRun = loaded && !hasConnections;

  return (
    <PageShell
      back={{ label: "Trading 212", onClick: openDashboard }}
      iconName="Settings"
      heading="Settings"
      description="Connect your Trading 212 Invest, Stocks ISA and Cash ISA accounts."
    >
      {/* Onboarding banner for true first-time users */}
      {isFirstRun && (
        <Notice title="Welcome">
          <div className="space-y-2 text-sm">
            <p>To connect Trading 212 you'll need two things:</p>
            <ol className="ms-4 list-decimal space-y-1">
              <li>A Trading 212 API key ID and secret (the steps are below).</li>
              <li>
                Pick a sync mode — <strong>Holdings</strong> for an instant positions snapshot, or{" "}
                <strong>Transactions</strong> for full history.
              </li>
            </ol>
            <p className="text-muted-foreground">
              Then add your account below. Wealthfolio talks to Trading 212 directly, so there is no
              proxy to set up.
            </p>
          </div>
        </Notice>
      )}

      {hasConnections && (
        <Card>
          <CardHeader>
            <SectionTitle>
              <Icons.Users size={18} weight="duotone" aria-hidden="true" />
              Connected accounts
            </SectionTitle>
            <CardDescription>
              Each API key writes to one Wealthfolio account; the Cash ISA is filled from its CSV
              exports. Use Edit to change an account. Removing one here only forgets it in the
              add-on.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {connections?.map((conn) => (
              <ConnectionRow
                key={conn.id}
                ctx={ctx}
                settings={settings ?? { env }}
                conn={conn}
                onChanged={refresh}
              />
            ))}
            {listedCashIsa && (
              <CashIsaRow
                ctx={ctx}
                name={listedCashIsa.name}
                accountId={listedCashIsa.id}
                lastImport={cashIsa?.lastImport ?? null}
                onChanged={refresh}
              />
            )}
          </CardContent>
        </Card>
      )}

      <Card ref={addCardRef}>
        <CardHeader>
          <SectionTitle>
            <Icons.PlusCircle size={18} weight="duotone" aria-hidden="true" />
            Add account
          </SectionTitle>
          <CardDescription>
            Pick the account type (sets the name), then paste that account's API key ID and secret —
            or, for a Cash ISA, choose its CSV exports.
          </CardDescription>
        </CardHeader>
        {!showAdd ? (
          <CardContent>
            <Button variant="outline" onClick={() => setAdding(true)}>
              <Icons.Plus size={16} className="me-1" weight="duotone" aria-hidden="true" />
              Add another account
            </Button>
          </CardContent>
        ) : (
          <CardContent className="space-y-5">
            <Choice
              label="Account type"
              value={accountType}
              options={[
                { value: "invest", label: "Invest" },
                { value: "isa", label: "Stocks ISA" },
                { value: "cash-isa", label: "Cash ISA" },
              ]}
              onChange={(v) => pickType(v)}
            />
            {/* Once the Cash ISA has an account, imports go there and its name is set. */}
            {(accountType !== "cash-isa" || (cashIsa && !cashIsa.account)) && (
              <div className="space-y-1.5">
                <Label htmlFor={`${fid}-name`}>Account name</Label>
                <Input
                  id={`${fid}-name`}
                  value={name}
                  onChange={(e) => {
                    setNameTouched(true);
                    setName(e.target.value);
                  }}
                  placeholder={DEFAULT_NAME[accountType]}
                />
              </div>
            )}
            {accountType === "cash-isa" ? (
              <>
                <p className="text-muted-foreground text-xs">
                  Trading 212's API does not cover the Cash ISA, so its history comes from the CSV
                  the app exports. Import newer exports any time to bring it up to date.
                </p>
                <CashIsaImport ctx={ctx} newAccountName={name} />
              </>
            ) : (
              <>
                {!hasApiAccounts && environment}
                <div className="space-y-2 rounded-md border bg-muted/20 p-3 text-sm text-muted-foreground">
                  <p className="text-foreground font-medium">How to get an API key</p>
                  <Step n={1}>
                    In the Trading 212 app or web, open <strong>Settings → API</strong> (separately
                    for each account — Invest and Stocks ISA have their own keys).
                  </Step>
                  <Step n={2}>
                    Generate a key with these <strong>read</strong> scopes:{" "}
                    <code className="text-foreground">metadata</code>,{" "}
                    <code className="text-foreground">account</code>,{" "}
                    <code className="text-foreground">portfolio</code>,{" "}
                    <code className="text-foreground">history:orders</code>,{" "}
                    <code className="text-foreground">history:dividends</code>,{" "}
                    <code className="text-foreground">history:transactions</code>. Leave the key
                    without an IP restriction (or allow this computer's address), or Trading 212
                    answers 403.
                  </Step>
                  <Step n={3}>
                    Copy the <strong>API key ID</strong> and <strong>API secret</strong> (both are
                    required — single-key access is no longer supported). A Live key only works in
                    Live; a Demo key only in Demo.
                  </Step>
                  <p className="text-xs">
                    Wealthfolio keeps the key encrypted in its keyring and sends it only to Trading
                    212.
                  </p>
                </div>
                <Choice
                  label="Sync mode"
                  value={trackingMode}
                  options={[
                    { value: "HOLDINGS", label: "Holdings" },
                    { value: "TRANSACTIONS", label: "Transactions" },
                  ]}
                  onChange={(v) => setTrackingMode(v)}
                  hint={
                    <>
                      {trackingMode === "HOLDINGS"
                        ? "Holdings: sync your current positions and cash as a snapshot — instant, no history."
                        : "Transactions: import full trade/dividend/cash history. The first sync can take a few minutes."}{" "}
                      The mode is fixed at creation; to change it, switch the account's tracking
                      mode in Wealthfolio and re-sync.
                    </>
                  }
                />
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fid}-key`}>API key ID</Label>
                    <Input
                      id={`${fid}-key`}
                      type="password"
                      autoComplete="off"
                      value={keyId}
                      onChange={(e) => setKeyId(e.target.value)}
                      placeholder="API key ID"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fid}-secret`}>API secret</Label>
                    <Input
                      id={`${fid}-secret`}
                      type="password"
                      autoComplete="off"
                      value={apiSecret}
                      onChange={(e) => setApiSecret(e.target.value)}
                      placeholder="API secret"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <Button onClick={connectAndCreate} disabled={isConnecting}>
                    {isConnecting ? (
                      <>
                        <Icons.Spinner size={14} className="me-1 animate-spin" aria-hidden="true" />
                        Connecting…
                      </>
                    ) : (
                      <>
                        <Icons.Plus
                          size={14}
                          className="me-1"
                          weight="duotone"
                          aria-hidden="true"
                        />
                        Add account
                      </>
                    )}
                  </Button>
                </div>
                {status && (
                  <div className="flex flex-wrap items-center gap-3">
                    <StatusMessage tone="success">{status}</StatusMessage>
                    <Button variant="outline" size="sm" onClick={openDashboard}>
                      Go to the first sync
                    </Button>
                  </div>
                )}
                {error && (
                  <AlertFeedback variant="error" title="Couldn't add the account">
                    {error}
                  </AlertFeedback>
                )}
              </>
            )}
          </CardContent>
        )}
      </Card>

      <Card>
        <CardHeader>
          <SectionTitle>
            <Icons.Settings2 size={18} weight="duotone" aria-hidden="true" />
            Options
          </SectionTitle>
          <CardDescription>
            Shared by all accounts. Changes are saved straight away.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          {hasApiAccounts && environment}
          {hasApiAccounts && environment && <Separator />}

          <SwitchRow
            icon="CloudSync"
            title="Automatic sync"
            description="Refresh already-synced accounts about once a day (and when Wealthfolio refreshes its portfolio) while the app is open. The first sync of a new account is always manual."
            checked={autoSync}
            disabled={!settingsLoaded}
            onChange={(v) => void saveOption({ autoSync: v })}
          />
          <SwitchRow
            icon="CreditCard"
            title="Extract card transactions"
            description="Route Trading 212 card spending into a dedicated “<name> Card” cash account, with the merchant category mapped to a Wealthfolio spending label — so the Spending module can categorise it. Skipped for Stocks ISA accounts (no card). Works in both Holdings and Transactions modes."
            checked={extractCard}
            disabled={!settingsLoaded}
            onChange={(v) => void saveOption({ extractCard: v })}
          />
          {extractCard && (
            <div className="ps-10">
              <Choice
                label="Card account type"
                value={cardAccountType}
                options={[
                  { value: "CASH", label: "Cash" },
                  { value: "CREDIT_CARD", label: "Credit card" },
                ]}
                onChange={(v) => void saveOption({ cardAccountType: v })}
                hint={
                  <>
                    {cardAccountType === "CREDIT_CARD"
                      ? "Credit card: treats the card account as a liability, so Wealthfolio can link payments from a tracked cash account as transfers (avoids counting the spend twice)."
                      : "Cash: accurate for a debit card that spends directly from your balance."}{" "}
                    Applied when the card account is first created — change an existing one in
                    Wealthfolio's Update Account dialog.
                  </>
                }
              />
            </div>
          )}

          <SwitchRow
            icon="Percent"
            title="Monthly interest totals"
            description="Trading 212 pays interest on cash daily, which is thousands of rows over a few years. When on, a Transactions-mode backfill imports one interest row per month (for months before the backfill) instead. Applies to the next full backfill; switching it never counts interest twice."
            checked={monthlyInterest}
            disabled={!settingsLoaded}
            onChange={(v) => void saveOption({ monthlyInterest: v })}
          />

          {settingsError && (
            <AlertFeedback variant="error" title="Not saved">
              {settingsError}
            </AlertFeedback>
          )}
        </CardContent>
      </Card>
    </PageShell>
  );
}

function SwitchRow({
  icon,
  title,
  description,
  checked,
  disabled,
  onChange,
}: {
  icon: keyof typeof Icons;
  title: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  onChange: (v: boolean) => void;
}) {
  const Icon = Icons[icon];
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="flex items-start gap-3">
        <div className="text-muted-foreground mt-0.5 rounded-md bg-muted p-1.5" aria-hidden="true">
          <Icon size={16} weight="duotone" />
        </div>
        <div>
          <Label htmlFor={id} className="text-sm font-medium">
            {title}
          </Label>
          <p id={`${id}-help`} className="text-muted-foreground mt-0.5 text-xs">
            {description}
          </p>
        </div>
      </div>
      <Switch
        id={id}
        aria-describedby={`${id}-help`}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
        className="mt-0.5 shrink-0"
      />
    </div>
  );
}

function Step({ n, children }: { n: number; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2.5">
      <span className="bg-muted text-foreground flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs font-medium tabular-nums">
        {n}
      </span>
      <span>{children}</span>
    </div>
  );
}
