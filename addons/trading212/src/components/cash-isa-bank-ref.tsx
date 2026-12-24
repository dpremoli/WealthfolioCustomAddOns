import type { AddonContext } from "@wealthfolio/addon-sdk";
import { useQueryClient } from "@tanstack/react-query";
import { AlertFeedback, Button, Input, Label } from "@wealthfolio/ui";
import { SyncBusyError } from "@wf-addons/kit";
import { FieldGroup, Notice, StatusMessage } from "@wf-addons/kit/ui";
import { useState } from "react";
import { CASH_ISA_QUERY_KEY, useCashIsa } from "../hooks/use-cash-isa";
import { setCashIsaRefs, syncCashIsaFromBank } from "../lib/cash-isa";
import { bankRefNote, describeMove, parseRefs } from "../lib/cash-isa-refs";

/** The Cash ISA's bank reference, and the bank transfers quoting it that its export doesn't show. */
export function CashIsaBankRef({ ctx }: { ctx: AddonContext }) {
  const queryClient = useQueryClient();
  const { data: cashIsa } = useCashIsa(ctx);
  const [draft, setDraft] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [message, setMessage] = useState<{ variant: "success" | "error"; text: string } | null>(null);
  if (!cashIsa) return null;

  const saved = cashIsa.refs.join(", ");
  const value = draft ?? saved;

  const canSave = !isSaving && value.trim() !== saved;

  async function save() {
    if (!canSave) return;
    const { refs, invalid } = parseRefs(value);
    if (invalid.length > 0) {
      setMessage({ variant: "error", text: `Not a bank reference: ${invalid.join(", ")}. Enter the number only.` });
      return;
    }
    setIsSaving(true);
    setMessage(null);
    try {
      await setCashIsaRefs(ctx, refs);
      let outcome: Awaited<ReturnType<typeof syncCashIsaFromBank>> = null;
      try {
        outcome = await syncCashIsaFromBank(ctx);
      } catch (err) {
        if (!(err instanceof SyncBusyError)) throw err;
        // Saved, but a sync (here or elsewhere) holds the lock: a later check adds the transfers.
        setMessage({ variant: "success", text: "Saved. New transfers will be added automatically later." });
        setDraft(null);
        return;
      }
      const note = outcome && bankRefNote(outcome);
      setMessage({
        variant: outcome?.failed.length ? "error" : "success",
        text: note ?? (refs.length > 0 ? "Saved. No new transfers to add." : "Saved. Transfers are no longer recognised by reference."),
      });
      setDraft(null);
    } catch (err) {
      setMessage({ variant: "error", text: (err as Error).message });
    } finally {
      await queryClient.invalidateQueries({ queryKey: CASH_ISA_QUERY_KEY });
      setIsSaving(false);
    }
  }

  return (
    <div className="space-y-3">
      <FieldGroup label="Cash ISA bank reference" onSubmit={() => void save()} className="space-y-1.5">
        <Label htmlFor="t212-cash-isa-ref">Bank reference (optional)</Label>
        <div className="flex gap-2">
          <Input
            id="t212-cash-isa-ref"
            inputMode="numeric"
            autoComplete="off"
            placeholder="12345678"
            value={value}
            onChange={(e) => setDraft(e.target.value)}
          />
          <Button variant="outline" onClick={() => void save()} disabled={!canSave}>
            {isSaving ? "Saving…" : "Save"}
          </Button>
        </div>
        <p className="text-muted-foreground text-xs">
          The number after "Ref:" on a bank transfer to this Cash ISA. Transfers that quote it are
          then added here and counted as savings, not spending, without waiting for the next CSV. The
          CSV still has the last word: if it shows a different amount, the added row is removed. If
          the money lands in Invest or your Stocks ISA instead, because the yearly ISA limit is used
          up, say, it is linked there after the next sync.
        </p>
      </FieldGroup>
      {message?.variant === "success" && <StatusMessage tone="success">{message.text}</StatusMessage>}
      {message?.variant === "error" && (
        <AlertFeedback variant="error" title="Bank reference">
          {message.text}
        </AlertFeedback>
      )}
      {cashIsa.unmatched.length > 0 && (
        <Notice tone="warning" title="Bank transfers that don't match the CSV">
          These quote the Cash ISA's reference, but its CSV shows no equal amount within 3 days. Part of
          the money may have gone to another Trading 212 account, or the CSV may not cover that date.
          <ul className="list-disc ps-5">
            {cashIsa.unmatched.map((m) => (
              <li key={m.id}>
                {describeMove(m)} ({m.direction === "to" ? "to" : "from"} the Cash ISA)
              </li>
            ))}
          </ul>
        </Notice>
      )}
    </div>
  );
}
