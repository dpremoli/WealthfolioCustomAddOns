import type { ActivityBulkMutationRequest, ActivityBulkMutationResult, ActivityUpdate } from "@wealthfolio/addon-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveUpdates, unsavedUpdatesNote } from "./host-save";
import { FakeWealthfolio } from "./testing/fake-host";

const update = (id: string, comment = `c-${id}`): ActivityUpdate => ({
  id,
  accountId: "acc",
  activityType: "DEPOSIT",
  activityDate: "2026-12-10",
  amount: 12,
  currency: "GBP",
  comment,
});

const ids = (n: number) => Array.from({ length: n }, (_, i) => `r${i}`);
const result = (errors: ActivityBulkMutationResult["errors"] = []): ActivityBulkMutationResult => ({
  created: [],
  updated: [],
  deleted: [],
  createdMappings: [],
  errors,
});

/** A small in-memory host: one transaction per call, refused whole when it holds a row in `bad`. */
function memoryHost(opts: {
  bad?: string[];
  refuse?: "throw" | "named" | "foreign" | "anonymous";
  /** The first call stores its rows and then throws (a timeout, say). */
  storeThenThrowOnce?: boolean;
  /** Time each call takes, with fake timers. */
  tick?: number;
}) {
  const bad = new Set(opts.bad ?? []);
  const stored = new Map<string, string>();
  const sizes: number[] = [];
  let thrownOnce = false;
  const saveMany = async (req: ActivityBulkMutationRequest): Promise<ActivityBulkMutationResult> => {
    const updates = req.updates ?? [];
    sizes.push(updates.length);
    if (opts.tick) vi.advanceTimersByTime(opts.tick);
    if (opts.storeThenThrowOnce && !thrownOnce) {
      thrownOnce = true;
      for (const u of updates) stored.set(u.id, String(u.comment));
      throw new Error("timed out");
    }
    const refused = updates.filter((u) => bad.has(u.id));
    if (refused.length > 0) {
      switch (opts.refuse ?? "throw") {
        case "throw":
          throw new Error("The operation could not be completed.");
        case "named":
          return result(refused.map((u) => ({ id: u.id, action: "update", message: `bad row ${u.id}` })));
        case "foreign":
          return result([{ id: "some-other-row", action: "update", message: "linked leg" }]);
        case "anonymous":
          return result([{ action: "update", message: "no row named" }]);
      }
    }
    for (const u of updates) stored.set(u.id, String(u.comment));
    return result();
  };
  return { saveMany, stored, sizes };
}

describe("saveUpdates", () => {
  afterEach(() => vi.useRealTimers());

  it("makes no call for no updates", async () => {
    const host = memoryHost({});
    expect(await saveUpdates(host.saveMany, [])).toEqual({ saved: new Set(), unsaved: [] });
    expect(host.sizes).toEqual([]);
  });

  it("saves rows that are all good in one call", async () => {
    const host = memoryHost({});
    const out = await saveUpdates(host.saveMany, ids(50).map((id) => update(id)));
    expect(host.sizes).toEqual([50]);
    expect(out.saved.size).toBe(50);
    expect(out.unsaved).toEqual([]);
  });

  it("takes two calls for one bad row that errors names, and says why", async () => {
    const host = memoryHost({ bad: ["r3"], refuse: "named" });
    const rows = ids(10);
    const out = await saveUpdates(host.saveMany, rows.map((id) => update(id)));
    expect(host.sizes).toEqual([10, 9]);
    expect([...out.saved].sort()).toEqual(rows.filter((id) => id !== "r3").sort());
    expect(out.unsaved).toEqual([{ update: update("r3"), reason: "bad row r3" }]);
    expect([...host.stored.keys()].sort()).toEqual([...out.saved].sort());
  });

  it("saves 999 of 1,000 when one row throws, in under 30 calls", async () => {
    const host = memoryHost({ bad: ["r500"], refuse: "throw" });
    const out = await saveUpdates(host.saveMany, ids(1000).map((id) => update(id)));
    expect(host.sizes.length).toBeLessThan(30);
    expect(out.saved.size).toBe(999);
    expect(out.unsaved.map((u) => u.update.id)).toEqual(["r500"]);
    expect(out.unsaved[0]!.reason).toBe("The operation could not be completed.");
    expect(new Set(host.stored.keys())).toEqual(out.saved);
  });

  it("saves 1,990 of 2,000 when ten rows throw", async () => {
    const bad = Array.from({ length: 10 }, (_, i) => `r${i * 200 + 7}`);
    const host = memoryHost({ bad, refuse: "throw" });
    const out = await saveUpdates(host.saveMany, ids(2000).map((id) => update(id)));
    expect(out.saved.size).toBe(1990);
    expect(out.unsaved.map((u) => u.update.id).sort()).toEqual([...bad].sort());
    expect(new Set(host.stored.keys())).toEqual(out.saved);
  });

  it.each(["foreign", "anonymous"] as const)("still finds the bad row when errors names %s", async (refuse) => {
    const host = memoryHost({ bad: ["r5"], refuse });
    const out = await saveUpdates(host.saveMany, ids(20).map((id) => update(id)));
    expect(out.saved.size).toBe(19);
    expect(out.unsaved.map((u) => u.update.id)).toEqual(["r5"]);
    expect(out.unsaved[0]!.reason).toMatch(/linked leg|no row named/);
    expect(new Set(host.stored.keys())).toEqual(out.saved);
  });

  it("leaves every row unsaved when all are bad", async () => {
    const rows = ids(7);
    const host = memoryHost({ bad: rows, refuse: "throw" });
    const out = await saveUpdates(host.saveMany, rows.map((id) => update(id)));
    expect(out.saved.size).toBe(0);
    expect(out.unsaved.map((u) => u.update.id).sort()).toEqual([...rows].sort());
    expect(host.stored.size).toBe(0);
  });

  it("sends an id given twice once, the last one", async () => {
    const host = memoryHost({});
    const out = await saveUpdates(host.saveMany, [update("a", "first"), update("b"), update("a", "last")]);
    expect(host.sizes).toEqual([2]);
    expect(host.stored.get("a")).toBe("last");
    expect(out.saved).toEqual(new Set(["a", "b"]));
    expect(out.unsaved).toEqual([]);
  });

  it("stops calling 20 s after the first refusal, and leaves what is left unsaved", async () => {
    vi.useFakeTimers();
    const rows = ids(64);
    const host = memoryHost({ bad: rows, refuse: "throw", tick: 7000 });
    const out = await saveUpdates(host.saveMany, rows.map((id) => update(id)));
    expect(host.sizes).toHaveLength(4);
    expect(out.saved.size).toBe(0);
    expect(out.unsaved).toHaveLength(64);
    expect(new Set(out.unsaved.map((u) => u.update.id)).size).toBe(64);
    expect(out.unsaved.every((u) => u.reason.length > 0)).toBe(true);
  });

  it("counts every row once, saved or unsaved, when the time runs out part way", async () => {
    vi.useFakeTimers();
    const rows = ids(40);
    const host = memoryHost({ bad: ["r1", "r30"], refuse: "throw", tick: 9000 });
    const out = await saveUpdates(host.saveMany, rows.map((id) => update(id)));
    const all = [...out.saved, ...out.unsaved.map((u) => u.update.id)];
    expect(all.sort()).toEqual([...rows].sort());
    expect(new Set(host.stored.keys())).toEqual(out.saved);
  });

  it("sends a batch again when its first call stored the rows and then threw", async () => {
    const host = memoryHost({ storeThenThrowOnce: true });
    const rows = ids(10);
    const out = await saveUpdates(host.saveMany, rows.map((id) => update(id)));
    expect(out.saved.size).toBe(10);
    expect(out.unsaved).toEqual([]);
    expect(new Set(host.stored.keys())).toEqual(out.saved);
  });

  it("never throws, whatever the host throws", async () => {
    const out = await saveUpdates(async () => {
      throw "plain text";
    }, [update("a"), update("b")]);
    expect(out.saved.size).toBe(0);
    expect(out.unsaved.map((u) => u.reason)).toEqual(["plain text", "plain text"]);
  });
});

describe("saveUpdates on the fake host", () => {
  async function setup() {
    const host = new FakeWealthfolio([
      { id: "a", name: "A", currency: "GBP" },
      { id: "b", name: "B", currency: "GBP" },
    ]);
    const row = (accountId: string, activityType: string, comment: string) =>
      ({ accountId, activityType, date: "2026-12-10", amount: 12, currency: "GBP", comment, isValid: true, isDraft: false }) as never;
    await host.ctx.api.activities.import([
      row("a", "TRANSFER_OUT", "leg out"),
      row("b", "TRANSFER_IN", "leg in"),
      row("a", "DEPOSIT", "plain one"),
      row("a", "DEPOSIT", "plain two"),
    ]);
    const find = (comment: string) => host.rows().find((r) => r.comment === comment)!;
    const [out, inn] = [find("leg out"), find("leg in")];
    await host.ctx.api.activities.linkTransfer(out.id, inn.id);
    const patch = (r: { id: string; accountId: string }, activityType: string, comment: string): ActivityUpdate => ({
      id: r.id,
      accountId: r.accountId,
      activityType,
      activityDate: "2026-12-10",
      amount: 12,
      currency: "GBP",
      comment,
    });
    return { host, out, find, patch, save: (u: ActivityUpdate[]) => saveUpdates(host.ctx.api.activities.saveMany, u) };
  }

  it.each([
    ["errors", "WITHDRAWAL"],
    ["a throw", "FEE"],
  ])("saves the good rows beside a linked leg refused by %s", async (_how, type) => {
    const { host, out, find, patch, save } = await setup();
    const good = [find("plain one"), find("plain two")];
    const res = await save([patch(good[0]!, "DEPOSIT", "new one"), patch(out, type, "moved"), patch(good[1]!, "DEPOSIT", "new two")]);
    expect(res.saved).toEqual(new Set([good[0]!.id, good[1]!.id]));
    expect(res.unsaved.map((u) => u.update.id)).toEqual([out.id]);
    expect(host.rows().map((r) => r.comment).sort()).toEqual(["leg in", "leg out", "new one", "new two"]);
    expect(host.rows().find((r) => r.id === out.id)!.activityType).toBe("TRANSFER_OUT");
  });

  it("saves the good row beside an unknown id", async () => {
    const { host, find, patch, save } = await setup();
    const good = find("plain one");
    const res = await save([patch(good, "DEPOSIT", "new one"), patch({ id: "no-such-row", accountId: "a" }, "DEPOSIT", "x")]);
    expect(res.saved).toEqual(new Set([good.id]));
    expect(res.unsaved.map((u) => u.update.id)).toEqual(["no-such-row"]);
    expect(host.rows().find((r) => r.id === good.id)!.comment).toBe("new one");
  });
});

describe("unsavedUpdatesNote", () => {
  const unsaved = (id: string, reason: string) => ({
    update: { ...update(id, "Move"), activityType: "WITHDRAWAL" },
    reason,
  });
  const reason = "Activity error: Invalid data: Unlink the transfer pair before changing its activity type";

  it("says nothing when every row was saved", () => {
    expect(unsavedUpdatesNote([])).toBeUndefined();
  });

  it("names the one row", () => {
    expect(unsavedUpdatesNote([unsaved("a", reason)])).toBe(
      `Wealthfolio did not accept 1 changed row, left as before and tried again when next read: WITHDRAWAL 2026-12-10 12 GBP (Move): ${reason}`
    );
  });

  it("names the first of several and counts the rest", () => {
    expect(unsavedUpdatesNote([unsaved("a", reason), unsaved("b", "other")])).toBe(
      `Wealthfolio did not accept 2 changed rows, left as before and tried again when next read: WITHDRAWAL 2026-12-10 12 GBP (Move): ${reason} (and 1 more)`
    );
  });
});
