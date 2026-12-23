import type { AddonContext } from "@wealthfolio/addon-sdk";
import { AlertFeedback, Button, Icons, Input, Label, Switch } from "@wealthfolio/ui";
import { Choice, StatusMessage } from "@wf-addons/kit/ui";
import { useId, useState } from "react";
import { isUnauthorized } from "../lib/t212-client";
import {
  cardEnabled,
  connectionKind,
  kindLabel,
  saveCredentials,
  updateConnection,
  verifyCredentials,
} from "../hooks/use-config";
import type { T212Connection, T212Settings } from "../types";

/** What the Edit panel shows about the Wealthfolio account a connection writes to. */
export interface LinkedAccount {
  name: string;
  trackingMode?: string;
}

const MODE_LABEL: Record<string, string> = { TRANSACTIONS: "Transactions", HOLDINGS: "Holdings" };

function describeError(err: unknown): string {
  if (isUnauthorized(err))
    return "Trading 212 rejected the API key ID or secret. Check both, and that the key is for the environment chosen under Options (Live or Demo).";
  return (err as Error).message;
}

// The panel is not a <form>: the host's Switch and ToggleGroup items are buttons, and inside a
// form a click on one would submit it.

/**
 * Edit panel of an API connection (Invest or Stocks ISA): change it in place instead of
 * removing and adding it again, which would lose its sync history. Saving keeps the API key and
 * the imported history unless a new key is entered.
 */
export function EditConnection({
  ctx,
  settings,
  conn,
  account,
  onClose,
  onSaved,
}: {
  ctx: AddonContext;
  settings: T212Settings;
  conn: T212Connection;
  account?: LinkedAccount;
  onClose: () => void;
  onSaved: () => void;
}) {
  const id = useId();
  const [kind, setKind] = useState(connectionKind(conn));
  const [card, setCard] = useState(cardEnabled(conn, settings));
  const [cardTouched, setCardTouched] = useState(false);
  const [keyId, setKeyId] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const replacingKey = keyId.trim() !== "" || secret.trim() !== "";
  const mode = conn.trackingMode ?? "TRANSACTIONS";
  const accountMode = account?.trackingMode;
  const modeDrift = accountMode && accountMode !== "NOT_SET" && accountMode !== mode;
  const env = settings.env === "live" ? "Live" : "Demo";

  async function save() {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      if (replacingKey) {
        if (!keyId.trim() || !secret.trim())
          throw new Error(
            "Enter both the API key ID and the secret, or leave both empty to keep the current key."
          );
        const summary = await verifyCredentials(
          ctx,
          settings.env,
          conn.id,
          keyId.trim(),
          secret.trim()
        );
        // Guard against pasting another Trading 212 account's key into this connection.
        const accounts = await ctx.api.accounts.getAll();
        const linked = accounts.find((a) => a.id === conn.accountId) as
          { providerAccountId?: string } | undefined;
        if (linked?.providerAccountId && linked.providerAccountId !== String(summary.id)) {
          throw new Error(
            "This key belongs to a different Trading 212 account. Add that account separately instead."
          );
        }
        await saveCredentials(ctx, conn.id, keyId.trim(), secret.trim());
        setKeyId("");
        setSecret("");
      }
      await updateConnection(ctx, conn.id, {
        kind,
        ...(cardTouched ? { card: kind === "isa" ? false : card } : {}),
      });
      setSaved(true);
      onSaved();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      role="form"
      className="space-y-4 rounded-md border bg-muted/20 p-3"
      aria-label={`Edit ${account?.name ?? conn.name}`}
    >
      <div className="space-y-1">
        <p className="text-sm font-medium">Wealthfolio account</p>
        <p className="text-muted-foreground text-sm">
          {account?.name ?? conn.name}. Rename or archive it in Wealthfolio's own account settings.
        </p>
      </div>

      <Choice
        label="Account type"
        value={kind}
        options={[
          { value: "invest", label: kindLabel("invest") },
          { value: "isa", label: kindLabel("isa") },
        ]}
        onChange={(v) => setKind(v)}
        hint={
          <>
            Only changes how the add-on treats the account: a Stocks ISA has no card. Pick the type
            the key belongs to.
          </>
        }
      />

      <div className="flex items-start gap-3">
        <Switch
          id={`${id}-card`}
          checked={kind !== "isa" && card}
          disabled={kind === "isa"}
          onCheckedChange={(v: boolean) => {
            setCard(v);
            setCardTouched(true);
          }}
          aria-describedby={`${id}-card-help`}
        />
        <div className="space-y-0.5">
          <Label htmlFor={`${id}-card`}>Sync card spending</Label>
          <p id={`${id}-card-help`} className="text-muted-foreground text-xs">
            {kind === "isa"
              ? "Stocks ISA accounts have no card."
              : "Card spending goes to its own card account, so Wealthfolio's Spending can categorise it. Overrides the shared setting for this account."}
          </p>
        </div>
      </div>

      <div className="space-y-1">
        <p className="text-sm font-medium">Tracking mode: {MODE_LABEL[mode] ?? mode}</p>
        <p className="text-muted-foreground text-xs">
          To switch between Transactions and Holdings, change the account's tracking mode in
          Wealthfolio's account settings. The add-on notices and asks before it syncs the account
          again, because switching replaces its history.
          {modeDrift &&
            ` Wealthfolio has this account on ${MODE_LABEL[accountMode] ?? accountMode} now: open the dashboard to confirm the switch.`}
        </p>
      </div>

      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Replace the API key (optional)</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-key`}>API key ID</Label>
            <Input
              id={`${id}-key`}
              type="password"
              autoComplete="off"
              value={keyId}
              onChange={(e) => setKeyId(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-secret`}>API secret</Label>
            <Input
              id={`${id}-secret`}
              type="password"
              autoComplete="off"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
            />
          </div>
        </div>
        <p className="text-muted-foreground text-xs">
          Leave both empty to keep the current key. A new key is checked with Trading 212 ({env})
          before it replaces the old one.
        </p>
      </fieldset>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" onClick={() => void save()} disabled={busy}>
          {busy ? (
            <Icons.Spinner size={16} className="me-1 animate-spin" aria-hidden="true" />
          ) : (
            <Icons.Save size={16} className="me-1" weight="duotone" aria-hidden="true" />
          )}
          {busy ? "Saving…" : "Save changes"}
        </Button>
        <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
          Close
        </Button>
        {saved && !error && <StatusMessage tone="success">Saved.</StatusMessage>}
      </div>
      {error && (
        <AlertFeedback variant="error" title="Not saved">
          {error}
        </AlertFeedback>
      )}
    </div>
  );
}
