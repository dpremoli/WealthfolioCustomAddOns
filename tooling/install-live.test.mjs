import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  Stop,
  SwapError,
  addedFunctions,
  compareVersions,
  locate,
  parseArgs,
  stamp,
  swapAddons,
  toHostPath,
  unapprovedHosts,
} from "./install-live.mjs";

const mounts = [{ Type: "bind", Source: "/srv/wf", Destination: "/data" }];

test("options: container from the flag, the environment, or the default; names limit the run", () => {
  assert.equal(parseArgs([], {}).container, "Wealthfolio");
  assert.equal(parseArgs([], { WEALTHFOLIO_CONTAINER: "wf2" }).container, "wf2");
  const o = parseArgs(["--container", "x", "--dry-run", "monzo", "--profile=p1"], { WEALTHFOLIO_CONTAINER: "wf2" });
  assert.deepEqual(o, { container: "x", dryRun: true, profile: "p1", names: ["monzo"] });
  assert.throws(() => parseArgs(["--nope"]), /Unknown option/);
  assert.throws(() => parseArgs(["--container"]), /needs a value/);
});

test("paths: a profile without a legacy root keeps its add-ons and database under /data/profiles/<id>", () => {
  const json = JSON.stringify({ profiles: [{ id: "abc-1", legacyAddonsRoot: null, legacyDatabase: null }] });
  assert.deepEqual(locate(json), { addons: "/data/profiles/abc-1/addons", db: "/data/profiles/abc-1/app.db" });
});

test("paths: a legacy root and database win", () => {
  const json = JSON.stringify({ profiles: [{ id: "abc-1", legacyAddonsRoot: "/data", legacyDatabase: "/data/wealthfolio.db" }] });
  assert.deepEqual(locate(json), { addons: "/data/addons", db: "/data/wealthfolio.db" });
  const rel = JSON.stringify({ profiles: [{ id: "a", legacyAddonsRoot: "/data/old", legacyDatabase: "wf.db" }] });
  assert.deepEqual(locate(rel), { addons: "/data/old/addons", db: "/data/wf.db" });
});

test("paths: no profiles.json means /data/addons and WF_DB_PATH", () => {
  assert.deepEqual(locate(null, { dbPath: "/data/wealthfolio.db" }), { addons: "/data/addons", db: "/data/wealthfolio.db" });
  assert.throws(() => locate(null), /WF_DB_PATH/);
});

test("paths: several profiles need --profile", () => {
  const json = JSON.stringify({ profiles: [{ id: "a" }, { id: "b" }] });
  assert.throws(() => locate(json), /pass --profile/);
  assert.equal(locate(json, { profile: "b" }).addons, "/data/profiles/b/addons");
  assert.throws(() => locate(json, { profile: "c" }), /No profile c/);
  assert.throws(() => locate(JSON.stringify({ profiles: [{ id: "../x" }] })), /looks wrong/);
  assert.throws(() => locate("{"), /unreadable/);
});

test("paths: container paths map through the mount, and nothing outside it", () => {
  assert.equal(toHostPath("/data/addons", mounts), "/srv/wf/addons");
  assert.equal(toHostPath("/data", mounts), "/srv/wf");
  assert.equal(toHostPath("/data/a/../addons", mounts), "/srv/wf/addons");
  assert.throws(() => toHostPath("/etc/passwd", mounts), /outside/);
  assert.throws(() => toHostPath("/data/../etc", mounts), /outside/);
  assert.throws(() => toHostPath("/database", mounts), /outside/);
  assert.throws(() => toHostPath("/data", []), /no folder mounted/);
});

test("versions: plain x.y.z only", () => {
  assert.equal(compareVersions("2.9.0", "2.9.1"), -1);
  assert.equal(compareVersions("2.9.1", "2.9.1"), 0);
  assert.equal(compareVersions("2.10.0", "2.9.1"), 1);
  assert.throws(() => compareVersions("1.0.0-rc.1", "1.0.0"), Stop);
  assert.throws(() => compareVersions("1.0", "1.0.0"), Stop);
});

test("hosts: the host's manifest shows what is asked for and not approved", () => {
  const net = (allowedHosts, approvedHosts) => ({ network: { allowedHosts, approvedHosts } });
  assert.deepEqual(unapprovedHosts(net(["a.com", "*.b.com"], ["a.com", "*.b.com"])), []);
  assert.deepEqual(unapprovedHosts(net(["a.com", "c.com"], ["a.com"])), ["c.com"]);
  assert.deepEqual(unapprovedHosts(net(["a.com"], [])), ["a.com"]);
  assert.deepEqual(unapprovedHosts({}), []);
});

test("permissions: functions in the new manifest that the installed one lacks, both in the host's form", () => {
  const fn = (name) => ({ name, isDeclared: true, isDetected: true });
  const installed = { permissions: [{ category: "activities", functions: [fn("getAll")] }] };
  const now = {
    permissions: [
      { category: "activities", functions: [fn("getAll"), fn("saveMany")] },
      { category: "spending", functions: [fn("getRules")] },
    ],
  };
  assert.deepEqual(addedFunctions(installed, now), ["activities.saveMany", "spending.getRules"]);
  assert.deepEqual(addedFunctions(now, now), []);
  assert.deepEqual(addedFunctions(null, installed), ["activities.getAll"]);
});

test("stamp looks like Wealthfolio's own backup stamps", () => {
  assert.equal(stamp(new Date(Date.UTC(2026, 0, 2, 3, 4, 5))), "20260102_030405");
});

// --- swap on a temporary folder ---------------------------------------------------------------

function tree() {
  const root = mkdtempSync(path.join(os.tmpdir(), "swap-test-"));
  const put = (p, text) => {
    mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    writeFileSync(path.join(root, p), text);
  };
  for (const id of ["a", "b", "c"]) {
    put(`addons/${id}/manifest.json`, `old ${id}`);
    put(`new/${id}/manifest.json`, `new ${id}`);
  }
  mkdirSync(path.join(root, "backup"));
  const items = ["a", "b", "c"].map((id) => ({
    id,
    live: path.join(root, "addons", id),
    staged: path.join(root, "new", id),
    backup: path.join(root, "backup", id),
  }));
  const read = (p) => readFileSync(path.join(root, p, "manifest.json"), "utf8");
  return { root, items, read };
}

test("swap: the old folders move to the backup and the new ones take their place", () => {
  const t = tree();
  swapAddons(t.items);
  for (const id of ["a", "b", "c"]) {
    assert.equal(t.read(`addons/${id}`), `new ${id}`);
    assert.equal(t.read(`backup/${id}`), `old ${id}`);
  }
  rmSync(t.root, { recursive: true });
});

test("swap: when the second rename fails the old folder is put back and the done add-ons are named", () => {
  const t = tree();
  const failing = {
    exists: existsSync,
    rename: (from, to) => {
      if (from === t.items[1].staged) throw new Error("disk says no");
      renameSync(from, to);
    },
  };
  assert.throws(
    () => swapAddons(t.items, failing),
    (e) => e instanceof SwapError && /Stopped at b/.test(e.message) && /Swapped before that: a\./.test(e.message) && /old b was put back/.test(e.message),
  );
  assert.equal(t.read("addons/a"), "new a");
  assert.equal(t.read("addons/b"), "old b");
  assert.equal(t.read("addons/c"), "old c");
  assert.ok(existsSync(path.join(t.root, "new", "b")), "the prepared folder is left where it was");
  rmSync(t.root, { recursive: true });
});

test("swap: if the old folder cannot be put back either, the error says where it is", () => {
  const t = tree();
  const failing = {
    exists: existsSync,
    rename: (from, to) => {
      if (from === t.items[0].staged || from === t.items[0].backup) throw new Error("nope");
      renameSync(from, to);
    },
  };
  assert.throws(() => swapAddons(t.items, failing), /AND the old one could not be put back.*it is at .*backup/s);
  rmSync(t.root, { recursive: true });
});

test("swap: a failing first rename changes nothing for that add-on", () => {
  const t = tree();
  const failing = {
    exists: existsSync,
    rename: (from, to) => {
      if (from === t.items[0].live) throw new Error("busy");
      renameSync(from, to);
    },
  };
  assert.throws(() => swapAddons(t.items, failing), /Stopped at a: could not move the old folder aside.*a is unchanged/s);
  assert.equal(t.read("addons/a"), "old a");
  rmSync(t.root, { recursive: true });
});

test("swap: an add-on that is not installed only gets the second rename", () => {
  const t = tree();
  rmSync(path.join(t.root, "addons", "a"), { recursive: true });
  swapAddons(t.items);
  assert.equal(t.read("addons/a"), "new a");
  assert.ok(!existsSync(path.join(t.root, "backup", "a")));
  rmSync(t.root, { recursive: true });
});
