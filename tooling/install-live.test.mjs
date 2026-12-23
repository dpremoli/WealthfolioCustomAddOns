import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  Stop,
  SwapError,
  addedFunctions,
  applyToLive,
  backupDatabase,
  changes,
  checkBackupsDir,
  cleanup,
  compareVersions,
  locate,
  parseArgs,
  stamp,
  started,
  summary,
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
  assert.throws(() => parseArgs(["--container", "--dry-run"]), /needs a value/);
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
  assert.throws(() => locate(null, { dbPath: "/data/x.db", hasBak: true }), /profiles\.json\.bak/);
  assert.throws(() => locate(null, { dbPath: "/data/x.db", addonsDirSet: true }), /WF_ADDONS_DIR/);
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
  assert.throws(() => toHostPath("/data/addons", [...mounts, { Source: "/other", Destination: "/data/addons" }]), /Another mount/);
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
  // the host grants only declared functions: detected-only before, declared now, is new
  const detectedOnly = { permissions: [{ category: "spending", functions: [{ name: "getRules", isDeclared: false, isDetected: true }] }] };
  assert.deepEqual(addedFunctions(detectedOnly, now), ["activities.getAll", "activities.saveMany", "spending.getRules"]);
  assert.deepEqual(addedFunctions(now, detectedOnly), []);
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

// --- the live data folder, on temporary folders ------------------------------------------------

const sqlite = await import("node:sqlite").catch(() => null);
const canBackup = typeof sqlite?.backup === "function";
const temp = () => mkdtempSync(path.join(os.tmpdir(), "install-live-test-"));

function makeDb(file) {
  const db = new sqlite.DatabaseSync(file);
  db.exec("CREATE TABLE t (a); INSERT INTO t VALUES (1), (2), (3);");
  db.close();
}

test("database backup: a good copy lands under the final name, private, with no partial left", { skip: !canBackup }, async () => {
  const dir = temp();
  makeDb(path.join(dir, "app.db"));
  await backupDatabase(path.join(dir, "app.db"), path.join(dir, "copy.db"));
  assert.deepEqual(readdirSync(dir).sort(), ["app.db", "copy.db"]);
  assert.equal(statSync(path.join(dir, "copy.db")).mode & 0o777, 0o600);
  rmSync(dir, { recursive: true });
});

test("database backup: a truncated, garbage or missing source leaves nothing under the final name", { skip: !canBackup }, async () => {
  const dir = temp();
  makeDb(path.join(dir, "big.db"));
  const db = new sqlite.DatabaseSync(path.join(dir, "big.db"));
  db.exec("CREATE TABLE u (b); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000) INSERT INTO u SELECT printf('%0500d', i) FROM n;");
  db.close();
  truncateSync(path.join(dir, "big.db"), 20000);
  writeFileSync(path.join(dir, "garbage.db"), "this is not a database, but it is long enough to be read as one".repeat(100));
  for (const src of ["big.db", "garbage.db", "missing.db"]) {
    await assert.rejects(backupDatabase(path.join(dir, src), path.join(dir, `${src}.copy`)), undefined, src);
    assert.equal(existsSync(path.join(dir, `${src}.copy`)), false, `${src}: no file under the final name`);
    assert.equal(existsSync(path.join(dir, `${src}.copy.partial`)), false, `${src}: no partial left`);
  }
  await assert.rejects(backupDatabase(path.join(dir, "garbage.db"), path.join(dir, "x.db")), /may be encrypted/);
  rmSync(dir, { recursive: true });
});

// A data folder with one installed add-on "a" (version 1.0.0), a database, and a prepared 1.1.0 folder.
function live({ withDb = true } = {}) {
  const root = temp();
  const dataHost = path.join(root, "data");
  const manifest = (v) => JSON.stringify({ id: "a", version: v });
  mkdirSync(path.join(dataHost, "addons", "a"), { recursive: true });
  writeFileSync(path.join(dataHost, "addons", "a", "manifest.json"), manifest("1.0.0"));
  mkdirSync(path.join(root, "new", "a"), { recursive: true });
  writeFileSync(path.join(root, "new", "a", "manifest.json"), manifest("1.1.0"));
  if (withDb) makeDb(path.join(dataHost, "app.db"));
  else writeFileSync(path.join(dataHost, "app.db"), "not a database ".repeat(500));
  const args = {
    dataHost,
    addonsDir: path.join(dataHost, "addons"),
    dbFile: path.join(dataHost, "app.db"),
    staging: path.join(root, "new"),
    plan: [{ id: "a", version: "1.1.0", was: manifest("1.0.0") }],
    when: "20260101_000000",
  };
  return { root, dataHost, args, version: () => JSON.parse(readFileSync(path.join(dataHost, "addons", "a", "manifest.json"), "utf8")).version };
}
const left = (dataHost) => readdirSync(path.join(dataHost, "backups")).sort();

test("apply: backs up, swaps, and leaves no staging or partial file", { skip: !canBackup }, async () => {
  changes.length = 0;
  const t = live();
  await applyToLive(t.args);
  assert.equal(t.version(), "1.1.0");
  assert.deepEqual(left(t.dataHost), ["addons_20260101_000000_before-install", "wealthfolio_backup_20260101_000000_before-addon-install.db"]);
  assert.equal(JSON.parse(readFileSync(path.join(t.dataHost, "backups", "addons_20260101_000000_before-install", "a", "manifest.json"), "utf8")).version, "1.0.0");
  assert.match(summary(), /swapped: a/);
  rmSync(t.root, { recursive: true });
});

test("apply: a failed database backup stops before the swap, and the summary tells what exists", { skip: !canBackup }, async () => {
  changes.length = 0;
  const t = live({ withDb: false });
  await assert.rejects(applyToLive(t.args), /encrypted/);
  assert.equal(t.version(), "1.0.0");
  assert.deepEqual(left(t.dataHost), ["addons_20260101_000000_before-install"]);
  assert.match(summary(), /backups \(new folder\)/);
  assert.doesNotMatch(summary(), /copy of the database|swapped/);
  rmSync(t.root, { recursive: true });
});

test("apply: a live manifest that changed since it was read stops the run before the swap", { skip: !canBackup }, async () => {
  changes.length = 0;
  const t = live();
  writeFileSync(path.join(t.dataHost, "addons", "a", "manifest.json"), JSON.stringify({ id: "a", version: "1.0.0", enabled: false }));
  await assert.rejects(applyToLive(t.args), /changed on disk/);
  assert.equal(JSON.parse(readFileSync(path.join(t.dataHost, "addons", "a", "manifest.json"), "utf8")).enabled, false);
  assert.match(summary(), /copy of the database/);
  assert.doesNotMatch(summary(), /swapped/);
  assert.equal(readdirSync(path.join(t.dataHost, "backups")).some((n) => n.startsWith(".staging")), false);
  rmSync(t.root, { recursive: true });
});

test("apply: a failing swap is reported, with the folders done so far and no staging left", { skip: !canBackup }, async () => {
  changes.length = 0;
  const t = live();
  await assert.rejects(applyToLive(t.args, { swap: () => { throw new SwapError("Stopped at a: boom"); } }), /boom/);
  assert.match(summary(), /swapped: none/);
  assert.equal(readdirSync(path.join(t.dataHost, "backups")).some((n) => n.startsWith(".staging")), false);
  rmSync(t.root, { recursive: true });
});

test("apply: an old folder that could not be put back is listed as missing", { skip: !canBackup }, async () => {
  changes.length = 0;
  const t = live();
  const swap = ([a]) => {
    renameSync(a.live, a.backup);
    throw new SwapError("Stopped at a: boom");
  };
  await assert.rejects(applyToLive(t.args, { swap }), /boom/);
  assert.match(summary(), /swapped: none; MISSING from addons: a \(the old folder is in backups\/addons_20260101_000000_before-install\)/);
  rmSync(t.root, { recursive: true });
});

test("apply: an unfinished database copy that could not be deleted is listed", async () => {
  changes.length = 0;
  const t = live({ withDb: false });
  const backup = async (_src, dest) => {
    writeFileSync(`${dest}.partial`, "half");
    throw new Error("read-only file system");
  };
  await assert.rejects(applyToLive(t.args, { backup }), /read-only file system/);
  assert.match(summary(), /before-addon-install\.db\.partial \(unfinished copy/);
  assert.doesNotMatch(summary(), /\(copy of the database\)|swapped/);
  rmSync(t.root, { recursive: true });
});

test("apply: a backups folder that is a link, or a file, or points elsewhere is refused before anything is written", () => {
  for (const make of [
    (d, other) => symlinkSync(other, path.join(d, "backups")),
    (d) => writeFileSync(path.join(d, "backups"), "x"),
  ]) {
    changes.length = 0;
    const t = live({ withDb: false });
    const other = path.join(t.root, "elsewhere");
    mkdirSync(other);
    make(t.dataHost, other);
    assert.throws(() => checkBackupsDir(t.dataHost), /not a plain folder/);
    assert.deepEqual(readdirSync(other), []);
    assert.equal(summary(), "Nothing was changed.");
    rmSync(t.root, { recursive: true });
  }
  const t = live({ withDb: false });
  assert.equal(checkBackupsDir(t.dataHost), path.join(t.dataHost, "backups"), "none yet is fine");
  rmSync(t.root, { recursive: true });
});

test("cleanup never throws: a container that cannot be removed is named, a failing removal is logged", () => {
  const logged = [];
  const log = console.error;
  console.error = (m) => logged.push(m);
  try {
    started.add("wf-install-live-test-does-not-exist");
    const rm = () => { throw new Error("disk gone"); };
    assert.doesNotThrow(() => cleanup({ rm, stage: "/some/stage", remove: () => false }));
  } finally {
    console.error = log;
  }
  assert.match(logged.join("\n"), /docker rm -f wf-install-live-test-does-not-exist/);
  assert.match(logged.join("\n"), /Could not remove \/some\/stage: disk gone/);
  assert.equal(started.size, 0);
});
