import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  KEY_EXPIRES_AT,
  KEY_LAST_RESULT,
  KEY_MAPPING,
  SECRET_ACCESS_TOKEN,
} from "../constants";
import { runExclusive } from "../lib/busy";
import { saveLastSyncView, type LastSyncView } from "../lib/sync";
import { json, makeCtx, tx } from "../test-utils";
import { useSync } from "./use-sync";

const CLAIM_KEY = "monzo_sync_claim";
const MONZO_ACC = "acc_00001";
const WF_ACC = "wf-1";

const saved: LastSyncView = {
  result: { imported: 7, skipped: 0, duplicates: 2, log: ["from last time"] },
  steps: [{ phase: "done", message: "Synced 7 transactions.", ts: "2026-05-01T12:00:00.000Z", status: "done" }],
};

/** A connected add-on whose Monzo has one transaction; `fail` makes the transactions call fail. */
function setup(opts: { fail?: boolean; gate?: Promise<void>; onFetch?: () => void } = {}) {
  const t = makeCtx({
    wfAccounts: [{ id: WF_ACC, name: "Monzo Current" }],
    handler: async (req) => {
      const u = new URL(req.url);
      if (u.pathname === "/accounts") return json(200, { accounts: [{ id: MONZO_ACC, type: "uk_retail" }] });
      opts.onFetch?.();
      await opts.gate;
      return opts.fail ? json(400, { code: "bad_request" }) : json(200, { transactions: [tx()] });
    },
  });
  t.secrets.set(SECRET_ACCESS_TOKEN, "acc");
  t.storage.set(KEY_EXPIRES_AT, String(Date.now() + 3_600_000));
  t.storage.set(KEY_MAPPING, JSON.stringify({ [MONZO_ACC]: WF_ACC }));
  return t;
}

describe("useSync", () => {
  it("shows the saved view again when asked to restore", async () => {
    const t = setup();
    await saveLastSyncView(t.ctx, saved);
    const { result } = renderHook(() => useSync(t.ctx, { restore: true }));
    await waitFor(() => expect(result.current.lastResult).toEqual(saved.result));
    expect(result.current.steps).toEqual(saved.steps);
    expect(result.current.isSyncing).toBe(false);
  });

  it("does not restore unless asked to", async () => {
    const t = setup();
    await saveLastSyncView(t.ctx, saved);
    const { result } = renderHook(() => useSync(t.ctx));
    await act(async () => {});
    expect(result.current.lastResult).toBeNull();
    expect(result.current.steps).toEqual([]);
  });

  it("saves a successful sync, and a fresh mount restores it", async () => {
    const t = setup();
    const first = renderHook(() => useSync(t.ctx, { restore: true }));
    await act(async () => {
      await first.result.current.sync();
    });
    expect(first.result.current.lastResult?.imported).toBe(1);
    const steps = first.result.current.steps;
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.every((s) => s.status === "done")).toBe(true);
    first.unmount();

    const second = renderHook(() => useSync(t.ctx, { restore: true }));
    await waitFor(() => expect(second.result.current.lastResult?.imported).toBe(1));
    expect(second.result.current.steps.map((s) => s.message)).toEqual(steps.map((s) => s.message));
    expect(second.result.current.steps.every((s) => s.status === "done")).toBe(true);
  });

  it("keeps the saved view when a later sync fails", async () => {
    const t = setup({ fail: true });
    await saveLastSyncView(t.ctx, saved);
    const before = t.storage.get(KEY_LAST_RESULT);
    const { result } = renderHook(() => useSync(t.ctx, { restore: true }));
    await act(async () => {
      await result.current.sync();
    });
    expect(result.current.error).toBeTruthy();
    expect(t.storage.get(KEY_LAST_RESULT)).toBe(before);
  });

  it("keeps a failed sync's error on screen instead of restoring the older result over it", async () => {
    const t = setup({ fail: true });
    await saveLastSyncView(t.ctx, saved);
    const { result } = renderHook(() => useSync(t.ctx, { restore: true }));
    await waitFor(() => expect(result.current.lastResult).toEqual(saved.result));
    await act(async () => {
      await result.current.sync();
    });
    // Give the busy -> idle effect and any storage read it starts time to settle.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(result.current.error).toBeTruthy();
  });

  it("shows a run started elsewhere, not the stale step list of an older sync", async () => {
    let release!: () => void;
    const t = setup({ gate: new Promise<void>((r) => (release = r)) });
    await saveLastSyncView(t.ctx, saved);
    const first = renderHook(() => useSync(t.ctx));
    const second = renderHook(() => useSync(t.ctx, { restore: true }));
    await waitFor(() => expect(second.result.current.steps).toEqual(saved.steps));
    let running!: Promise<void>;
    act(() => {
      running = first.result.current.sync();
    });
    await waitFor(() => expect(second.result.current.isSyncing).toBe(true));
    await waitFor(() => expect(second.result.current.progress?.message).toBeTruthy());
    expect(second.result.current.steps.map((s) => s.message)).not.toContain(saved.steps[0].message);
    expect(second.result.current.steps).toEqual(first.result.current.steps.map((s) => ({ ...s, ts: expect.any(String) })));
    release();
    await act(async () => {
      await running;
    });
    await waitFor(() => expect(second.result.current.steps.length).toBeGreaterThan(0));
  });

  it("reports a sync started by another hook instance, and shows its result when it finishes", async () => {
    let release!: () => void;
    const t = setup({ gate: new Promise<void>((r) => (release = r)) });
    await saveLastSyncView(t.ctx, saved);
    // E.g. Settings starts the sync while the dashboard is (or later becomes) mounted.
    const first = renderHook(() => useSync(t.ctx));
    const second = renderHook(() => useSync(t.ctx, { restore: true }));
    await waitFor(() => expect(second.result.current.lastResult).toEqual(saved.result));
    expect(second.result.current.isSyncing).toBe(false);

    let running!: Promise<void>;
    act(() => {
      running = first.result.current.sync();
    });
    await waitFor(() => expect(second.result.current.isSyncing).toBe(true));
    expect(first.result.current.isSyncing).toBe(true);
    // The second one did not run it, but shows how far it is (not the older sync's steps).
    await waitFor(() => expect(second.result.current.steps.length).toBeGreaterThan(0));
    expect(second.result.current.steps.map((s) => s.message)).not.toContain(saved.steps[0].message);

    release();
    await act(async () => {
      await running;
    });
    await waitFor(() => expect(second.result.current.isSyncing).toBe(false));
    await waitFor(() => expect(second.result.current.lastResult?.imported).toBe(1));
    expect(second.result.current.steps.length).toBeGreaterThan(0);
    expect(second.result.current.steps.every((s) => s.status === "done")).toBe(true);
    expect(first.result.current.isSyncing).toBe(false);
  });

  it("does not run a second sync at the same time", async () => {
    let release!: () => void;
    const t = setup({ gate: new Promise<void>((r) => (release = r)) });
    const first = renderHook(() => useSync(t.ctx));
    const second = renderHook(() => useSync(t.ctx));
    let running!: Promise<void>;
    act(() => {
      running = first.result.current.sync();
    });
    await waitFor(() => expect(second.result.current.isSyncing).toBe(true));
    await act(async () => {
      await second.result.current.sync();
    });
    expect(second.result.current.error).toMatch(/already running/);
    release();
    await act(async () => {
      await running;
    });
    expect(first.result.current.lastResult?.imported).toBe(1);
    expect(t.importCalls).toHaveLength(1);
  });

  it("shows a refusal because another run is going as a calm notice, and replaces it with that run's result when it finishes", async () => {
    let release!: () => void;
    const t = setup({ gate: new Promise<void>((r) => (release = r)) });
    const starter = renderHook(() => useSync(t.ctx));
    const refused = renderHook(() => useSync(t.ctx, { restore: true }));
    let running!: Promise<void>;
    act(() => {
      running = starter.result.current.sync();
    });
    await waitFor(() => expect(refused.result.current.isSyncing).toBe(true));
    await act(async () => {
      await refused.result.current.sync();
    });
    expect(refused.result.current.error).toMatch(/already running/);
    expect(refused.result.current.errorIsBusy).toBe(true);

    release();
    await act(async () => {
      await running;
    });
    await waitFor(() => expect(refused.result.current.lastResult?.imported).toBe(1));
    expect(refused.result.current.error).toBeNull();
    expect(refused.result.current.errorIsBusy).toBe(false);
  });

  it("flags a refusal because another tab or device holds the claim as busy, not as a failure", async () => {
    const t = setup();
    t.storage.set(CLAIM_KEY, JSON.stringify({ owner: "another-tab", at: Date.now(), n: 1 }));
    const { result } = renderHook(() => useSync(t.ctx, { restore: true }));
    await act(async () => {
      await result.current.sync();
    });
    expect(result.current.error).toMatch(/another tab or on another device/);
    expect(result.current.errorIsBusy).toBe(true);
    expect(result.current.errorRunStopped).toBe(false);
    expect(t.importCalls).toHaveLength(0);
    // A real failure is not flagged.
    const failing = setup({ fail: true });
    const other = renderHook(() => useSync(failing.ctx));
    await act(async () => {
      await other.result.current.sync();
    });
    expect(other.result.current.error).toBeTruthy();
    expect(other.result.current.errorIsBusy).toBe(false);
  });

  it("keeps the 'stopped' message of its own run on screen instead of restoring the older result over it", async () => {
    const t = setup({
      onFetch: () => t.storage.set(CLAIM_KEY, JSON.stringify({ owner: "another-tab", at: Date.now(), n: 1 })),
    });
    await saveLastSyncView(t.ctx, saved);
    const { result } = renderHook(() => useSync(t.ctx, { restore: true }));
    await waitFor(() => expect(result.current.lastResult).toEqual(saved.result));
    await act(async () => {
      await result.current.sync();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(result.current.error).toMatch(/^Stopped partway/);
    expect(result.current.errorIsBusy).toBe(true);
    expect(result.current.errorRunStopped).toBe(true);
    expect(t.importCalls).toHaveLength(0);
  });

  it("leaves the steps and result on screen when a run is refused, and the error from before with them", async () => {
    const t = setup({ fail: true });
    await saveLastSyncView(t.ctx, saved);
    const { result } = renderHook(() => useSync(t.ctx, { restore: true }));
    await waitFor(() => expect(result.current.steps).toEqual(saved.steps));
    // A failing sync: its error is on screen.
    await act(async () => {
      await result.current.sync();
    });
    const failure = result.current.error;
    expect(failure).toBeTruthy();
    expect(result.current.errorIsBusy).toBe(false);
    const stepsBefore = result.current.steps;
    expect(stepsBefore.length).toBeGreaterThan(0);

    // Something else holds the lock now: the next sync is refused and never starts.
    let release!: () => void;
    let holder!: Promise<void>;
    act(() => {
      holder = runExclusive(t.ctx, () => new Promise<void>((r) => (release = r)));
    });
    await waitFor(() => expect(result.current.isBusy).toBe(true));
    await act(async () => {
      await result.current.sync();
    });
    expect(result.current.errorIsBusy).toBe(true);
    expect(result.current.error).toMatch(/already running/);
    expect(result.current.previousError).toBe(failure);
    expect(result.current.lastResult).toEqual(saved.result);
    expect(result.current.steps).toEqual(stepsBefore);
    release();
    await act(async () => {
      await holder;
    });
  });

  it("is busy but not syncing while a CSV import holds the lock, and the old steps stay", async () => {
    const t = setup();
    await saveLastSyncView(t.ctx, saved);
    const { result } = renderHook(() => useSync(t.ctx, { restore: true }));
    await waitFor(() => expect(result.current.steps).toEqual(saved.steps));
    let release!: () => void;
    let holder!: Promise<void>;
    act(() => {
      holder = runExclusive(t.ctx, () => new Promise<void>((r) => (release = r)));
    });
    await waitFor(() => expect(result.current.isBusy).toBe(true));
    expect(result.current.isSyncing, "an import is not a sync").toBe(false);
    expect(result.current.steps).toEqual(saved.steps);
    release();
    await act(async () => {
      await holder;
    });
    await waitFor(() => expect(result.current.isBusy).toBe(false));
  });

  it("keeps the original error through a second refusal in a row", async () => {
    const t = setup({ fail: true });
    const { result } = renderHook(() => useSync(t.ctx));
    await act(async () => {
      await result.current.sync();
    });
    const failure = result.current.error;
    expect(failure).toBeTruthy();
    let release!: () => void;
    let holder!: Promise<void>;
    act(() => {
      holder = runExclusive(t.ctx, () => new Promise<void>((r) => (release = r)));
    });
    await waitFor(() => expect(result.current.isBusy).toBe(true));
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        await result.current.sync();
      });
      expect(result.current.errorIsBusy).toBe(true);
      expect(result.current.previousError, `refusal ${i + 1}`).toBe(failure);
    }
    release();
    await act(async () => {
      await holder;
    });
  });

  it("tells a refusal because another tab holds the claim how long to wait", async () => {
    const t = setup();
    t.storage.set(CLAIM_KEY, JSON.stringify({ owner: "another-tab", at: Date.now(), n: 1 }));
    const { result } = renderHook(() => useSync(t.ctx));
    await act(async () => {
      await result.current.sync();
    });
    expect(result.current.errorIsBusy).toBe(true);
    expect(result.current.retryAfterMs).toBe(3 * 60 * 1000);
  });
});
