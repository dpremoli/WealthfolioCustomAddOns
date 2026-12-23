import { judgeKnown, knownBug, settleOverlap } from "./known-bug";

const entry = {
  key: "overlap-two-instances",
  where: "addons/demo/src/overlap.test.ts",
  reason: "no lock yet",
  today: { rows: 209 },
  correct: { rows: 109 },
};

describe("judgeKnown", () => {
  it("passes while the answer is the recorded wrong one", () => {
    expect(() => judgeKnown({ ...entry, actual: { rows: 209 } })).not.toThrow();
  });

  it("compares by value, whatever the order of an object's keys", () => {
    const both = { today: { rows: 209, dupes: 50 }, correct: { rows: 109, dupes: 0 } };
    expect(() => judgeKnown({ ...entry, ...both, actual: { dupes: 50, rows: 209 } })).not.toThrow();
    expect(() => judgeKnown({ ...entry, ...both, actual: { dupes: 0, rows: 109 } })).toThrow(
      /Good news/
    );
  });

  it("fails with good news, naming the file and the key to delete, when the bug is fixed", () => {
    expect(() => judgeKnown({ ...entry, actual: { rows: 109 } })).toThrow(
      "Good news: overlap-two-instances is fixed. Delete the entry `overlap-two-instances` in addons/demo/src/overlap.test.ts, and keep the test."
    );
  });

  it("fails as a new problem on any other answer, showing all three", () => {
    let message = "";
    try {
      judgeKnown({ ...entry, actual: { rows: 150 } });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("overlap-two-instances is wrong in a new way");
    expect(message).toContain('today: {"rows":209}');
    expect(message).toContain('correct: {"rows":109}');
    expect(message).toContain('actual: {"rows":150}');
    expect(message).not.toContain("Good news");
  });

  it("does not take an undefined answer for the right one or the known one", () => {
    expect(() => judgeKnown({ ...entry, actual: undefined })).toThrow(/wrong in a new way/);
  });
});

describe("knownBug", () => {
  const id = "addons/demo/src/overlap.test.ts#two instances";

  it("passes when the body returns the recorded wrong answer", async () => {
    await expect(
      knownBug(id, "no lock yet", async () => ({ actual: 209, today: 209, correct: 109 }))
    ).resolves.toBeUndefined();
  });

  it("says which file and entry to delete when the body returns the right answer", async () => {
    await expect(
      knownBug(id, "no lock yet", async () => ({ actual: 109, today: 209, correct: 109 }))
    ).rejects.toThrow(
      "Good news: two instances is fixed. Remove the `knownBug(...)` wrapper named two instances in addons/demo/src/overlap.test.ts and assert the correct value in a plain test."
    );
  });

  it("fails as new when the body returns anything else", async () => {
    await expect(
      knownBug(id, "no lock yet", async () => ({ actual: 7, today: 209, correct: 109 }))
    ).rejects.toThrow(/two instances is wrong in a new way/);
  });

  it("a crash in the body is passed on as it is, never taken for the bug", async () => {
    const crash = new TypeError("Cannot read properties of undefined (reading 'ctx')");
    await expect(
      knownBug(id, "no lock yet", async () => {
        throw crash;
      })
    ).rejects.toBe(crash);
  });

  it("a failing baseline is passed on", async () => {
    // The body asserts its baseline itself; its failure must stay that failure, not become a verdict.
    const failed = knownBug(id, "no lock yet", async () => {
      expect(108, "the baseline gives one sync's rows").toBe(109);
      return { actual: 209, today: 209, correct: 109 };
    });
    await expect(failed).rejects.toThrow(/the baseline gives one sync's rows/);
    await expect(failed).rejects.not.toThrow(/Good news|wrong in a new way/);
  });

  it("refuses an id that does not say which test file and entry it is", async () => {
    await expect(
      knownBug("no hash here", "r", async () => ({ actual: 1, today: 1, correct: 2 }))
    ).rejects.toThrow(/<test file>#<name>/);
  });
});

describe("settleOverlap", () => {
  const busy = new Error(
    "A sync or import is already running. Wait for it to finish, then try again."
  );

  it("counts every run that finishes without an error as a success", async () => {
    await expect(settleOverlap([Promise.resolve(1), Promise.resolve(2)])).resolves.toEqual({
      succeeded: 2,
      refused: 0,
    });
  });

  it("accepts a rejection that says a sync is already running as a refusal, if another run succeeded", async () => {
    await expect(settleOverlap([Promise.resolve(1), Promise.reject(busy)])).resolves.toEqual({
      succeeded: 1,
      refused: 1,
    });
  });

  it("accepts an error a finished run reports, if it says a sync is already running", async () => {
    const reports = (r: { errors: string[] }) => r.errors;
    const outcome = await settleOverlap(
      [Promise.resolve({ errors: [] }), Promise.resolve({ errors: ["A sync is already running"] })],
      reports
    );
    expect(outcome).toEqual({ succeeded: 1, refused: 1 });
  });

  it("passes on any other rejection, as it is", async () => {
    const crash = new TypeError("Cannot read properties of undefined");
    await expect(settleOverlap([Promise.resolve(1), Promise.reject(crash)])).rejects.toBe(crash);
  });

  it("passes on any other reported error", async () => {
    await expect(
      settleOverlap([Promise.resolve({ errors: ["HTTP 401"] })], (r) => r.errors)
    ).rejects.toThrow(/HTTP 401/);
  });

  it("fails when no run succeeded, because then nothing was synced at all", async () => {
    await expect(settleOverlap([Promise.reject(busy), Promise.reject(busy)])).rejects.toThrow(
      /no overlapping sync succeeded/
    );
  });
});
