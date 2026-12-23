import { FakeWealthfolio } from "./fake-host";

describe("FakeWealthfolio transfer links", () => {
  async function setup(types: [string, string] = ["TRANSFER_OUT", "TRANSFER_IN"]) {
    const host = new FakeWealthfolio([
      { id: "a", name: "A", currency: "GBP" },
      { id: "b", name: "B", currency: "GBP" },
    ]);
    await host.ctx.api.activities.import([
      { accountId: "a", activityType: types[0] as never, date: "2026-10-30", amount: 100, currency: "GBP", comment: "out", isValid: true, isDraft: false },
      { accountId: "b", activityType: types[1] as never, date: "2026-10-30", amount: 100, currency: "GBP", comment: "in", isValid: true, isDraft: false },
    ]);
    return { host, out: host.rows("a")[0], inn: host.rows("b")[0] };
  }

  it("patches an activity's type and comment through saveMany", async () => {
    const { host, inn } = await setup(["WITHDRAWAL", "DEPOSIT"]);
    const res = await host.ctx.api.activities.saveMany({
      updates: [{ id: inn.id, accountId: "b", activityType: "TRANSFER_IN", comment: "in [ref:x]" } as never],
    });
    expect(res.errors).toEqual([]);
    expect(host.rows("b")[0]).toMatchObject({ activityType: "TRANSFER_IN", comment: "in [ref:x]" });
  });

  it("links two activities and answers the pair for either of them", async () => {
    const { host, out, inn } = await setup();
    expect(await host.ctx.api.activities.getTransferPair(out.id)).toBeNull();
    await host.ctx.api.activities.linkTransfer(out.id, inn.id);
    const pair = await host.ctx.api.activities.getTransferPair(inn.id);
    expect(pair?.transferOut.id).toBe(out.id);
    expect(pair?.transferIn.id).toBe(inn.id);
    expect(host.links).toEqual([[out.id, inn.id]]);
  });

  it("deletes both legs when one leg of a linked pair is deleted, like the host", async () => {
    const { host, out, inn } = await setup();
    await host.ctx.api.activities.linkTransfer(out.id, inn.id);
    await host.ctx.api.activities.saveMany({ deleteIds: [out.id] });
    expect(host.links).toEqual([]);
    expect(host.rows()).toEqual([]);
  });

  it("deletes only the one leg after the pair is unlinked", async () => {
    const { host, out, inn } = await setup();
    await host.ctx.api.activities.linkTransfer(out.id, inn.id);
    await host.ctx.api.activities.unlinkTransfer(inn.id, out.id);
    await host.ctx.api.activities.saveMany({ deleteIds: [out.id] });
    expect(host.rows().map((r) => r.id)).toEqual([inn.id]);
  });

  it("refuses to link a withdrawal with a deposit, and links the transfer types in either order", async () => {
    const wrong = await setup(["WITHDRAWAL", "DEPOSIT"]);
    await expect(wrong.host.ctx.api.activities.linkTransfer(wrong.out.id, wrong.inn.id)).rejects.toThrow();
    expect(wrong.host.links).toEqual([]);

    const { host, out, inn } = await setup();
    // The pair is stored as [out, in] however the ids are given.
    await host.ctx.api.activities.linkTransfer(inn.id, out.id);
    expect(host.links).toEqual([[out.id, inn.id]]);
    const twoOuts = await setup(["TRANSFER_OUT", "TRANSFER_OUT"]);
    await expect(twoOuts.host.ctx.api.activities.linkTransfer(twoOuts.out.id, twoOuts.inn.id)).rejects.toThrow();
  });

  it("answers a linked OUT changed to WITHDRAWAL (or IN to DEPOSIT) in `errors`, and stores nothing of that call", async () => {
    const { host, out, inn } = await setup();
    await host.ctx.api.activities.linkTransfer(out.id, inn.id);
    const good = { id: inn.id, accountId: "b", activityType: "TRANSFER_IN", activityDate: "2026-10-30", comment: "good" };
    for (const [row, type] of [[out, "WITHDRAWAL"], [inn, "DEPOSIT"]] as const) {
      const bad = { id: row.id, accountId: row.accountId, activityType: type, activityDate: "2026-10-30", comment: "changed" };
      const result = await host.ctx.api.activities.saveMany({ updates: [good, bad] as never });
      expect(result.errors).toEqual([expect.objectContaining({ id: row.id, action: "update", message: expect.stringMatching(/Unlink the transfer pair/) })]);
      expect(result).toMatchObject({ created: [], updated: [], deleted: [], createdMappings: [] });
      expect(host.rows("a")[0]).toMatchObject({ activityType: "TRANSFER_OUT", comment: "out" });
      expect(host.rows("b")[0]).toMatchObject({ activityType: "TRANSFER_IN", comment: "in" });
    }
  });

  it("throws, with no row named, for any other type change of a linked leg, and stores nothing of that call", async () => {
    const { host, out, inn } = await setup();
    await host.ctx.api.activities.linkTransfer(out.id, inn.id);
    const good = { id: inn.id, accountId: "b", activityType: "TRANSFER_IN", activityDate: "2026-10-30", comment: "good" };
    for (const [row, type] of [[out, "FEE"], [out, "DEPOSIT"], [inn, "CREDIT"]] as const) {
      const bad = { id: row.id, accountId: row.accountId, activityType: type, activityDate: "2026-10-30", comment: "changed" };
      await expect(host.ctx.api.activities.saveMany({ updates: [good, bad] as never })).rejects.toThrow("The operation could not be completed.");
      expect(host.rows("a")[0]).toMatchObject({ activityType: "TRANSFER_OUT", comment: "out" });
      expect(host.rows("b")[0]).toMatchObject({ activityType: "TRANSFER_IN", comment: "in" });
    }
  });

  it("stores nothing of a call whose other update has an unknown id, and names that id", async () => {
    const { host, inn } = await setup(["WITHDRAWAL", "DEPOSIT"]);
    const result = await host.ctx.api.activities.saveMany({
      updates: [
        { id: inn.id, accountId: "b", activityType: "DEPOSIT", activityDate: "2026-10-30", comment: "good" },
        { id: "no-such-activity", accountId: "b", activityType: "DEPOSIT", activityDate: "2026-10-30" },
      ] as never,
    });
    expect(result.errors).toEqual([expect.objectContaining({ id: "no-such-activity", action: "update" })]);
    expect(result.updated).toEqual([]);
    expect(host.rows("b")[0]).toMatchObject({ comment: "in" });
  });

  it("answers an update with an invalid date in `errors`, and stores nothing of that call", async () => {
    const { host, out, inn } = await setup(["WITHDRAWAL", "DEPOSIT"]);
    const good = { id: out.id, accountId: "a", activityType: "WITHDRAWAL", activityDate: "2026-10-30", comment: "good" };
    // The real host (3.11.0 and 3.14.0 alike) takes only YYYY-MM-DD or ISO 8601, and a day that exists: what
    // `new Date(...)` reads (a US date, a year, 30 February) is refused.
    for (const activityDate of ["not-a-date", "", "10/30/2026", "2026-02-30", "2026-02-29", "2026-13-01", "2026", "2026-10-30T25:00:00Z", new Date("nope")]) {
      const bad = { id: inn.id, accountId: "b", activityType: "DEPOSIT", activityDate, comment: "changed" };
      const result = await host.ctx.api.activities.saveMany({ updates: [good, bad] as never });
      expect(result.errors).toEqual([expect.objectContaining({ id: inn.id, action: "update" })]);
      expect(result.updated).toEqual([]);
      expect(host.rows("a")[0]).toMatchObject({ comment: "out" });
      expect(host.rows("b")[0]).toMatchObject({ comment: "in", date: new Date("2026-10-30") });
    }
  });

  it("accepts a Date, a plain day and an ISO time, and a day that exists (29 February of a leap year)", async () => {
    const { host, inn } = await setup(["WITHDRAWAL", "DEPOSIT"]);
    for (const [sent, stored] of [
      [new Date("2026-11-02T08:15:00.000Z"), "2026-11-02T08:15:00.000Z"],
      ["2028-02-29", "2028-02-29T00:00:00.000Z"],
      ["2026-11-03T15:30:00.123Z", "2026-11-03T15:30:00.123Z"],
      ["2026-11-03T15:30:00+01:00", "2026-11-03T14:30:00.000Z"],
      ["2026-11-03T15:30", "2026-11-03T15:30:00.000Z"],
    ] as const) {
      const result = await host.ctx.api.activities.saveMany({
        updates: [{ id: inn.id, accountId: "b", activityType: "DEPOSIT", activityDate: sent, comment: "in" }] as never,
      });
      expect(result.errors).toEqual([]);
      expect(host.rows("b")[0]!.date.toISOString()).toBe(stored);
    }
  });

  it("throws for an unknown activity type, and stores nothing of that call", async () => {
    const { host, out, inn } = await setup(["WITHDRAWAL", "DEPOSIT"]);
    const good = { id: out.id, accountId: "a", activityType: "WITHDRAWAL", activityDate: "2026-10-30", comment: "good" };
    for (const activityType of ["NOT_A_TYPE", "deposit", ""]) {
      const bad = { id: inn.id, accountId: "b", activityType, activityDate: "2026-10-30", comment: "changed" };
      await expect(host.ctx.api.activities.saveMany({ updates: [good, bad] as never })).rejects.toThrow("The operation could not be completed.");
      expect(host.rows("a")[0]).toMatchObject({ comment: "out" });
      expect(host.rows("b")[0]).toMatchObject({ activityType: "DEPOSIT", comment: "in" });
    }
    // Every type the SDK lists is known, ADJUSTMENT and UNKNOWN too.
    for (const activityType of ["ADJUSTMENT", "UNKNOWN"]) {
      const result = await host.ctx.api.activities.saveMany({
        updates: [{ id: inn.id, accountId: "b", activityType, activityDate: "2026-10-30", comment: "in" }] as never,
      });
      expect(result.errors).toEqual([]);
      expect(host.rows("b")[0]).toMatchObject({ activityType });
    }
  });

  it("stores an update's new date the way an import stores it: UTC, a plain day at midnight", async () => {
    const { host, inn } = await setup(["WITHDRAWAL", "DEPOSIT"]);
    for (const [amount, sent, stored] of [
      [7, "2026-11-02", "2026-11-02T00:00:00.000Z"],
      [8, "2026-11-03T15:30:00Z", "2026-11-03T15:30:00.000Z"],
      [9, "2026-11-03T23:30:00-05:00", "2026-11-04T04:30:00.000Z"],
    ] as const) {
      const result = await host.ctx.api.activities.saveMany({
        updates: [{ id: inn.id, accountId: "b", activityType: "DEPOSIT", activityDate: sent, comment: "in" }] as never,
      });
      expect(result.errors).toEqual([]);
      expect(host.rows("b")[0]!.date.toISOString()).toBe(stored);
      // The same text sent to `import` is stored as the same instant.
      await host.ctx.api.activities.import([
        { accountId: "b", activityType: "DEPOSIT", date: sent, amount, currency: "GBP", isValid: true, isDraft: false },
      ]);
      expect(host.rows("b").at(-1)!.date.toISOString()).toBe(stored);
    }
  });

  it("deletes nothing of a call that names a known and an unknown id", async () => {
    const { host, out } = await setup(["WITHDRAWAL", "DEPOSIT"]);
    const result = await host.ctx.api.activities.saveMany({ deleteIds: [out.id, "no-such-activity"] });
    expect(result.errors).toEqual([expect.objectContaining({ id: "no-such-activity", action: "delete" })]);
    expect(result.deleted).toEqual([]);
    expect(host.rows()).toHaveLength(2);
  });

  it("lists both legs of a deleted pair in `deleted`", async () => {
    const { host, out, inn } = await setup();
    await host.ctx.api.activities.linkTransfer(out.id, inn.id);
    const result = await host.ctx.api.activities.saveMany({ deleteIds: [out.id] });
    expect(result.deleted.map((r) => r.id).sort()).toEqual([out.id, inn.id].sort());
    expect(result.errors).toEqual([]);
  });

  it("deletes all four rows, and lists them, when one leg of each of two pairs is deleted", async () => {
    const { host, out, inn } = await setup();
    await host.ctx.api.activities.linkTransfer(out.id, inn.id);
    await host.ctx.api.activities.import([
      { accountId: "a", activityType: "TRANSFER_OUT", date: "2026-10-31", amount: 5, currency: "GBP", isValid: true, isDraft: false },
      { accountId: "b", activityType: "TRANSFER_IN", date: "2026-10-31", amount: 5, currency: "GBP", isValid: true, isDraft: false },
    ]);
    const out2 = host.rows("a").find((r) => r.id !== out.id)!;
    const inn2 = host.rows("b").find((r) => r.id !== inn.id)!;
    await host.ctx.api.activities.linkTransfer(out2.id, inn2.id);
    const result = await host.ctx.api.activities.saveMany({ deleteIds: [out.id, out2.id] });
    expect(result.deleted.map((r) => r.id).sort()).toEqual([out.id, inn.id, out2.id, inn2.id].sort());
    expect(host.rows()).toEqual([]);
    expect(host.links).toEqual([]);
  });

  it("applies the updates and deletes of a good call, and returns the full shape", async () => {
    const { host, out, inn } = await setup(["WITHDRAWAL", "DEPOSIT"]);
    const result = await host.ctx.api.activities.saveMany({
      updates: [{ id: out.id, accountId: "a", activityType: "WITHDRAWAL", activityDate: "2026-10-30", comment: "new" }] as never,
      deleteIds: [inn.id],
    });
    expect(result).toMatchObject({ created: [], createdMappings: [], errors: [] });
    expect(result.updated.map((r) => r.id)).toEqual([out.id]);
    expect(result.deleted.map((r) => r.id)).toEqual([inn.id]);
    expect(host.rows().map((r) => [r.id, r.comment])).toEqual([[out.id, "new"]]);
  });
});

describe("FakeWealthfolio storage keys", () => {
  it("refuses a key with characters the host does not allow, like the host", async () => {
    const host = new FakeWealthfolio([]);
    await expect(host.ctx.api.storage.set("payslips/2026", "[]")).rejects.toThrow(/Invalid storage key/);
    await expect(host.ctx.api.storage.get("a b")).rejects.toThrow(/Invalid storage key/);
    await host.ctx.api.storage.set("payslips:2026_x.y-z", "[]");
    expect(await host.ctx.api.storage.get("payslips:2026_x.y-z")).toBe("[]");
  });
});
