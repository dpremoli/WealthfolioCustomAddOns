import { useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AlertFeedback,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  Icons,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@wealthfolio/ui";
import { addonRoute, describeRefused, jsonStore, type AddonPageProps } from "@wf-addons/kit";
import { PageShell, SectionTitle, StatTiles, StatusMessage, type Stat } from "@wf-addons/kit/ui";
import { ACCOUNTS_KEY, ADDON_ID, KEY_SAVINGS_ACCOUNT } from "../constants";
import { parseRevolutCsv } from "../lib/csv-parser";
import { importStatement, type StatementImportOutcome } from "../lib/import";
import type { RevolutTransaction } from "../types";

/** The import's outcome plus the rows left out because their currency had no account. */
type ImportResult = StatementImportOutcome & { skipped: number };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function resultStats(r: ImportResult): Stat[] {
  const stats: Stat[] = [
    { label: "Imported", value: r.imported, icon: "CheckCircle", tone: "success" },
    { label: "Already imported", value: r.duplicates, icon: "Copy", tone: "muted" },
  ];
  if (r.updated > 0) stats.push({ label: "Updated", value: r.updated, icon: "Pencil" });
  if (r.skipped > 0) stats.push({ label: "Skipped", value: r.skipped, icon: "AlertTriangle", tone: "warning" });
  return stats;
}

export default function CsvImportPage({ ctx }: AddonPageProps) {
  const id = useId();
  const store = jsonStore(ctx.api.storage);
  const fileRef = useRef<HTMLInputElement>(null);
  const [transactions, setTransactions] = useState<RevolutTransaction[]>([]);
  const [fileName, setFileName] = useState<string | null>(null);
  // Why the chosen file could not be read or held no Revolut transactions.
  const [fileError, setFileError] = useState<string | null>(null);
  // currency → Wealthfolio account id
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [isImporting, setIsImporting] = useState(false);
  const [creating, setCreating] = useState<string | null>(null);
  // Wealthfolio account the user keeps their Revolut savings in ("" = none).
  const [savingsAccountId, setSavingsAccountId] = useState("");
  const [result, setResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { data: wfAccounts = [], refetch: refetchAccounts } = useQuery({
    queryKey: ["wf_accounts"],
    queryFn: () => ctx.api.accounts.getAll(),
  });
  const accountItems = wfAccounts.map((a) => ({ value: a.id, label: a.name }));

  // Currencies present in the loaded statement, with COMPLETED-row counts, sorted by volume.
  const currencies = (() => {
    const counts = new Map<string, number>();
    for (const tx of transactions) counts.set(tx.currency, (counts.get(tx.currency) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  })();

  // Restore the remembered currency→account map, keeping only accounts that still exist.
  useEffect(() => {
    if (wfAccounts.length === 0 || Object.keys(mapping).length > 0) return;
    (async () => {
      const saved = await store.get<Record<string, string>>(ACCOUNTS_KEY, {});
      const valid = Object.fromEntries(
        Object.entries(saved).filter(([, id]) => wfAccounts.some((a) => a.id === id)),
      );
      // Accounts created while this was read win over the saved ones.
      if (Object.keys(valid).length > 0) setMapping((now) => ({ ...valid, ...now }));
    })();
  }, [wfAccounts, mapping]);

  // Restore the remembered savings account, if it still exists.
  useEffect(() => {
    if (wfAccounts.length === 0) return;
    (async () => {
      const saved = await store.get<string>(KEY_SAVINGS_ACCOUNT, "");
      if (saved && wfAccounts.some((a) => a.id === saved)) setSavingsAccountId(saved);
    })();
  }, [wfAccounts]);

  async function persistSavingsAccount(id: string) {
    setSavingsAccountId(id);
    await store.set(KEY_SAVINGS_ACCOUNT, id);
  }

  // The newest mapping: accounts created one after another each add to it, and the `mapping` a
  // running handler closed over is the one from before the first.
  const latestMapping = useRef(mapping);
  latestMapping.current = mapping;

  async function persistMapping(next: Record<string, string>) {
    latestMapping.current = next;
    setMapping(next);
    await store.set(ACCOUNTS_KEY, next);
  }

  async function createAccountForCurrency(currency: string) {
    setCreating(currency);
    setError(null);
    try {
      const account = await ctx.api.accounts.create({
        name: `Revolut ${currency}`,
        accountType: "CASH",
        currency,
        isDefault: false,
        isActive: true,
        trackingMode: "TRANSACTIONS",
      });
      await refetchAccounts();
      await persistMapping({ ...latestMapping.current, [currency]: account.id });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setCreating(null);
    }
  }

  async function createAllMissing() {
    for (const [currency] of currencies) {
      if (!mapping[currency]) await createAccountForCurrency(currency);
    }
  }

  const mappedCount = currencies.filter(([c]) => mapping[c]).length;

  function clearFile() {
    setFileName(null);
    setTransactions([]);
    setFileError(null);
    setResult(null);
    setError(null);
    if (fileRef.current) fileRef.current.value = "";
  }

  function readFile(file: File) {
    clearFile();
    setFileName(file.name);
    const unreadable = `Couldn't read ${file.name}. Choose the CSV statement you downloaded from Revolut and try again.`;
    const reader = new FileReader();
    reader.onerror = () => setFileError(unreadable);
    reader.onload = (ev) => {
      try {
        const parsed = parseRevolutCsv(String(ev.target?.result ?? ""));
        if (parsed.length === 0) {
          setFileError(
            `No completed Revolut transactions found in ${file.name}. In the Revolut app, export the statement as Excel/CSV and choose that file.`,
          );
          return;
        }
        setTransactions(parsed);
      } catch (err) {
        setFileError(`${unreadable} (${(err as Error).message})`);
      }
    };
    try {
      reader.readAsText(file);
    } catch {
      setFileError(unreadable);
    }
  }

  async function doImport() {
    if (mappedCount === 0 || transactions.length === 0) return;
    setIsImporting(true);
    setError(null);
    try {
      await store.set(ACCOUNTS_KEY, mapping);
      // Each currency's rows go to its own account so every account reconciles to Revolut's
      // per-currency balance; re-imports add nothing (the import ledger knows every row id).
      // Exchanges, Trading 212 and savings moves are then linked as transfers.
      const outcome = await importStatement(ctx, transactions, mapping, { savingsAccountId });
      setResult({ ...outcome, skipped: transactions.filter((tx) => !mapping[tx.currency]).length });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setIsImporting(false);
    }
  }

  const savingsHelpId = `${id}-savings-help`;

  return (
    <PageShell
      back={{ label: "Revolut", onClick: () => ctx.api.navigation.navigate(addonRoute(ADDON_ID)) }}
      iconName="CreditCard"
      heading="Import Revolut CSV"
      description="Import transactions from a Revolut account statement."
    >
      <Card>
        <CardHeader>
          <SectionTitle>Choose a statement</SectionTitle>
          <CardDescription>Export from Revolut: Account → ⋯ → Statement → Excel/CSV.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Button
            variant={transactions.length > 0 ? "outline" : "default"}
            onClick={() => fileRef.current?.click()}
            disabled={isImporting}
          >
            <Icons.Upload size={16} className="me-1" weight="duotone" aria-hidden="true" />
            Choose file
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept=".csv"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) readFile(file);
            }}
          />

          {fileName && (
            <div className="flex items-center gap-3 rounded-lg border bg-card p-3">
              <Icons.FileCsv size={20} weight="duotone" className="text-muted-foreground shrink-0" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{fileName}</p>
                {transactions.length > 0 && (
                  <p className="text-muted-foreground text-xs">
                    {plural(transactions.length, "transaction")} in {plural(currencies.length, "currency", "currencies")}
                  </p>
                )}
              </div>
              <Button
                variant="ghost"
                size="icon"
                className="shrink-0"
                aria-label={`Remove ${fileName}`}
                onClick={clearFile}
                disabled={isImporting}
              >
                <Icons.Close size={16} aria-hidden="true" />
              </Button>
            </div>
          )}

          {fileError && (
            <AlertFeedback variant="error" title="Couldn't use this file">
              {fileError}
            </AlertFeedback>
          )}
          {transactions.length > 0 && (
            <StatusMessage tone="success">Parsed {plural(transactions.length, "transaction")}.</StatusMessage>
          )}
        </CardContent>
      </Card>

      {transactions.length > 0 && (
        <Card>
          <CardHeader>
            <SectionTitle>Map currencies to accounts</SectionTitle>
            <CardDescription>
              Each Revolut currency imports into its own cash account so every balance matches
              Revolut. Transfers and exchanges are kept in the balance but excluded from spending.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="space-y-3">
              {currencies.map(([currency, count]) => {
                const controlId = `${id}-currency-${currency}`;
                return (
                  <div key={currency} className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <Label htmlFor={controlId} className="w-32 shrink-0">
                      <span className="font-medium">{currency}</span>
                      <span className="text-muted-foreground tabular-nums">
                        {" "}
                        · {plural(count, "transaction")}
                      </span>
                    </Label>
                    <div className="min-w-0 flex-1">
                      <Select
                        items={[{ value: null, label: "None (skip)" }, ...accountItems]}
                        value={mapping[currency] || null}
                        onValueChange={(v) => persistMapping({ ...mapping, [currency]: (v as string | null) ?? "" })}
                        disabled={isImporting}
                      >
                        <SelectTrigger id={controlId}>
                          <SelectValue placeholder="Choose an account…" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={null}>None (skip)</SelectItem>
                          {accountItems.map((a) => (
                            <SelectItem key={a.value} value={a.value}>
                              {a.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => createAccountForCurrency(currency)}
                      disabled={creating !== null || isImporting}
                      className="shrink-0"
                    >
                      {creating === currency ? (
                        <Icons.Spinner size={16} className="me-1 animate-spin" aria-hidden="true" />
                      ) : (
                        <Icons.Plus size={16} className="me-1" weight="duotone" aria-hidden="true" />
                      )}
                      {creating === currency ? "Creating…" : `Create Revolut ${currency}`}
                    </Button>
                  </div>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {currencies.some(([c]) => !mapping[c]) && (
                <Button variant="outline" size="sm" onClick={createAllMissing} disabled={creating !== null || isImporting}>
                  Create all missing accounts
                </Button>
              )}
              <p className="text-muted-foreground text-xs tabular-nums">
                {mappedCount} of {plural(currencies.length, "currency", "currencies")} mapped. Currencies without an account
                are skipped.
              </p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${id}-savings`}>Savings account</Label>
              <Select
                items={[{ value: null, label: "None" }, ...accountItems]}
                value={savingsAccountId || null}
                onValueChange={(v) => persistSavingsAccount((v as string | null) ?? "")}
                disabled={isImporting}
              >
                <SelectTrigger id={`${id}-savings`} aria-describedby={savingsHelpId}>
                  <SelectValue placeholder="None" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={null}>None</SelectItem>
                  {accountItems.map((a) => (
                    <SelectItem key={a.value} value={a.value}>
                      {a.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p id={savingsHelpId} className="text-muted-foreground text-xs">
                Optional. The account you keep your Revolut savings in: "Depositing savings" and
                "Withdrawing savings" rows are linked to its matching moves as transfers.
              </p>
            </div>

            <Button onClick={doImport} disabled={mappedCount === 0 || isImporting}>
              {isImporting ? (
                <Icons.Spinner size={16} className="me-1 animate-spin" aria-hidden="true" />
              ) : (
                <Icons.Import size={16} className="me-1" weight="duotone" aria-hidden="true" />
              )}
              {isImporting ? "Importing…" : `Import ${plural(transactions.length, "transaction")}`}
            </Button>

            {error && (
              <AlertFeedback variant="error" title="Import failed">
                {error}
              </AlertFeedback>
            )}

            {result && !isImporting && (
              <div className="space-y-3">
                <StatusMessage tone={result.error ? "warning" : "success"}>
                  Import finished: {result.imported} imported, {result.duplicates} already imported.
                </StatusMessage>
                <StatTiles stats={resultStats(result)} />
                {result.error && (
                  <AlertFeedback variant="error" title="Some rows were not stored">
                    <p>{result.error}</p>
                    <ul className="list-disc ps-5 text-xs">
                      {describeRefused(result.refused, 20).map((line) => (
                        <li key={line}>{line.trim()}</li>
                      ))}
                    </ul>
                  </AlertFeedback>
                )}
                {result.notes.map((note) => (
                  <p key={note} className="text-muted-foreground text-sm">
                    {note}
                  </p>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </PageShell>
  );
}
