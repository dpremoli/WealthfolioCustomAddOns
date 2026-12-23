#!/usr/bin/env node
// Installs newly released add-ons into a running Wealthfolio container, without its UI:
//   pnpm install:live [--container <name>] [--dry-run] [--profile <id>] [<add-on> ...]
// The add-ons are installed through the API of a throwaway container of the same image (the host rewrites
// manifest.json on install and checks the package), their files are copied out, and the live add-on folders
// are swapped for them on disk. The live container is never called or restarted. It reads the live data
// folder and writes only `addons/<our add-ons>` and `backups/` in it. Opening the database read-only can also
// make SQLite create its harmless `-shm` and `-wal` files beside it, if the host does not have it open. See CLAUDE.md.
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync, chownSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = "/data"; // where the container keeps its data

/** An expected reason to stop; the message is shown as is. */
export class Stop extends Error {}
export class SwapError extends Stop {}
const fail = (message) => {
  throw new Stop(message);
};

export function parseArgs(argv, env = {}) {
  const opts = { container: env.WEALTHFOLIO_CONTAINER || "Wealthfolio", dryRun: false, profile: null, names: [] };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].startsWith("--") ? argv[i].split(/=(.*)/s) : [argv[i]];
    const value = () => {
      const v = inline ?? argv[++i];
      return v && !v.startsWith("--") ? v : fail(`${flag} needs a value`);
    };
    if (flag === "--") continue;
    else if (flag === "--container") opts.container = value();
    else if (flag === "--profile") opts.profile = value();
    else if (flag === "--dry-run") opts.dryRun = true;
    else if (flag.startsWith("-")) throw new Stop(`Unknown option ${flag}`);
    else opts.names.push(flag);
  }
  return opts;
}

/** Container path -> host path through the folder mounted at /data; refuses anything outside it. */
export function toHostPath(containerPath, mounts) {
  const mount = mounts.find((m) => m.Destination === DATA);
  if (!mount?.Source) throw new Stop(`The container has no folder mounted at ${DATA}.`);
  if (mounts.some((m) => m.Destination.startsWith(`${DATA}/`))) throw new Stop(`Another mount lies below ${DATA}; refusing.`);
  const p = path.posix.normalize(containerPath);
  if (p !== DATA && !p.startsWith(`${DATA}/`)) throw new Stop(`${containerPath} is outside ${DATA}; refusing to touch it.`);
  return path.join(mount.Source, p.slice(DATA.length));
}

/**
 * Container paths of the add-ons folder and the database. `profilesText` is /data/profiles.json, or null on
 * a host that has none (then `/data/addons` and WF_DB_PATH).
 */
export function locate(profilesText, { profile = null, dbPath = null, hasBak = false, addonsDirSet = false } = {}) {
  if (profilesText === null) {
    if (hasBak) throw new Stop("profiles.json is missing but profiles.json.bak exists: something is wrong with the data folder.");
    if (addonsDirSet) throw new Stop("No profiles.json and the container sets WF_ADDONS_DIR: not supported.");
    if (!dbPath) throw new Stop("No profiles.json in the data folder and the container sets no WF_DB_PATH.");
    return { addons: `${DATA}/addons`, db: dbPath };
  }
  let list;
  try {
    list = JSON.parse(profilesText).profiles;
  } catch {}
  if (!Array.isArray(list) || !list.length) throw new Stop("profiles.json is unreadable or lists no profile.");
  if (!profile && list.length > 1) throw new Stop(`${list.length} profiles (${list.map((x) => x.id).join(", ")}): pass --profile <id>.`);
  const p = profile ? list.find((x) => x.id === profile) : list[0];
  if (!p) throw new Stop(`No profile ${profile} in profiles.json.`);
  if (!/^[\w-]+$/.test(p.id)) throw new Stop("A profile id in profiles.json looks wrong.");
  return {
    addons: p.legacyAddonsRoot ? path.posix.join(p.legacyAddonsRoot, "addons") : `${DATA}/profiles/${p.id}/addons`,
    db: p.legacyDatabase ? path.posix.resolve(DATA, p.legacyDatabase) : `${DATA}/profiles/${p.id}/app.db`,
  };
}

/** -1, 0 or 1 for plain x.y.z versions; anything else stops the run. */
export function compareVersions(a, b) {
  const parse = (v) => /^(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number) ?? fail(`"${v}" is not a version like 1.2.3`);
  const [x, y] = [parse(a), parse(b)];
  const i = x.findIndex((n, k) => n !== y[k]);
  return i < 0 ? 0 : Math.sign(x[i] - y[i]);
}

/** Hosts a release asks for that the user has not approved, in the manifest the host wrote on install. */
export const unapprovedHosts = (m) => (m.network?.allowedHosts ?? []).filter((h) => !(m.network.approvedHosts ?? []).includes(h));

/** `category.function` of every declared function of `now` that `before` (both as the host writes them) does not declare. */
export function addedFunctions(before, now) {
  const names = (m) => (m?.permissions ?? []).flatMap((p) => p.functions.filter((f) => f.isDeclared !== false).map((f) => `${p.category}.${f.name}`));
  const had = new Set(names(before));
  return names(now).filter((f) => !had.has(f));
}

/** "20260102_030405" (UTC), like the stamp of Wealthfolio's own backup names. */
export const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, "").replace("T", "_").slice(0, 15);

/** The live `backups/`, if it exists, must be a real folder at `<real data>/backups`, not a link. */
export function checkBackupsDir(dataHost) {
  const backups = path.join(dataHost, "backups");
  let st;
  try {
    st = lstatSync(backups);
  } catch {
    return backups;
  }
  if (!st.isDirectory() || realpathSync(backups) !== path.join(realpathSync(dataHost), "backups")) throw new Stop(`${backups} is not a plain folder inside the data folder; refusing.`);
  return backups;
}

/** Stops if a live manifest.json is not what it was when first read (`items[].was`: its text, or null if absent). */
export function assertUnchanged(items) {
  for (const it of items) {
    const file = path.join(it.live, "manifest.json");
    if ((existsSync(file) ? readFileSync(file, "utf8") : null) !== it.was) {
      throw new Stop(`${it.id} changed on disk while the release was being prepared (disabled, updated or edited?). Nothing was swapped; run this again.`);
    }
  }
}

/**
 * Two renames per add-on: the live folder to its backup, the prepared folder to the live place. If the
 * second fails the old folder is put back and the error says which add-ons were done. An add-on that is not
 * installed only gets the second rename. `ops` is injectable for tests.
 * @param {{ id: string, live: string, staged: string, backup: string }[]} items
 */
export function swapAddons(items, ops = { rename: renameSync, exists: existsSync }) {
  const done = [];
  const stop = (it, what) => new SwapError(`Stopped at ${it.id}: ${what}\nSwapped before that: ${done.join(", ") || "none"}.`);
  for (const it of items) {
    const hadOld = ops.exists(it.live);
    try {
      if (hadOld) ops.rename(it.live, it.backup);
    } catch (e) {
      throw stop(it, `could not move the old folder aside (${e.message}). ${it.id} is unchanged.`);
    }
    try {
      ops.rename(it.staged, it.live);
    } catch (e) {
      let back = "";
      try {
        if (hadOld) ops.rename(it.backup, it.live);
        back = hadOld ? ` The old ${it.id} was put back.` : "";
      } catch (e2) {
        back = ` AND the old one could not be put back (${e2.message}); it is at ${it.backup}.`;
      }
      throw stop(it, `could not move the new folder in (${e.message}).${back}`);
    }
    done.push(it.id);
  }
}

const run = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { maxBuffer: 64 << 20, ...opts }, (error, stdout, stderr) =>
      error ? reject(new Error(`${cmd} ${args[0]} failed: ${String(stderr).trim() || error.message}`)) : resolve(String(stdout)),
    ),
  );
const docker = (args) => run("docker", args);

export const started = new Set(); // throwaway containers not yet removed: a name until `docker run` answers, then the id
export const changes = []; // what has been, or is about to be, written in the live data folder
let liveStage = null; // the prepared folders in the live backups/, removed on every exit
let critical = false; // while true a signal waits: backup and swap run to the end
let pending = null;

function removeContainer(key) {
  for (const until = Date.now() + 1000; ; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)) {
    try {
      // `rm -f` of a container that is not there (yet) prints nothing: only output means it was removed.
      const out = execFileSync("docker", ["rm", "-f", key], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
      if (out.trim()) return started.delete(key);
    } catch {}
    if (Date.now() > until) return false;
  }
}
/** Removes what this run started. Never throws: a failure is printed, so it cannot hide the error being handled. */
export function cleanup({ rm = rmSync, stage = liveStage, remove = removeContainer } = {}) {
  for (const key of [...started]) {
    if (!remove(key)) console.error(`Could not remove the container ${key}. Remove it with: docker rm -f ${key}`);
    started.delete(key);
  }
  try {
    if (stage) rm(stage, { recursive: true, force: true });
  } catch (e) {
    console.error(`Could not remove ${stage}: ${e.message}`);
  }
}
export const summary = () => (changes.length ? `Written in the live data folder: ${changes.join("; ")}.` : "Nothing was changed.");

function installHooks() {
  process.on("exit", () => cleanup());
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      if (critical) return void (pending = signal);
      cleanup();
      console.error(`\n${signal}: stopped. ${summary()}`);
      process.exit(130);
    });
  }
}

/** Starts a container of `image` with no mount, `/data` in memory, a random port on 127.0.0.1 and dead proxies. */
async function startThrowaway(image) {
  const dead = "http://127.0.0.1:9";
  const name = `wf-install-live-${process.pid}-${randomBytes(4).toString("hex")}`;
  started.add(name);
  const args = [
    "run", "-d", "--rm", "--pull=never", "--name", name, "--label", "wf-addons-install-live", "-p", "127.0.0.1::8088",
    "--tmpfs", `${DATA}:uid=1000,gid=1000`, "-e", "WF_AUTH_REQUIRED=false", "-e", `WF_SECRET_KEY=${randomBytes(32).toString("base64")}`,
    "-e", `HTTP_PROXY=${dead}`, "-e", `HTTPS_PROXY=${dead}`, image,
  ];
  const id = (await docker(args)).trim();
  started.delete(name);
  started.add(id);
  const url = `http://${(await docker(["port", id, "8088/tcp"])).split("\n")[0].trim()}/api/v1`;
  for (const deadline = Date.now() + 30_000; !(await fetch(`${url}/healthz`).then((r) => r.ok, () => false)); await new Promise((r) => setTimeout(r, 250))) {
    if (Date.now() > deadline) throw new Error("The throwaway Wealthfolio did not answer /healthz within 30 s.");
  }
  const api = async (method, p, body) => {
    const res = await fetch(`${url}${p}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
    if (!res.ok) throw new Error(`throwaway ${method} ${p} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.json().catch(() => null);
  };
  return { id, api };
}

/** Copies `dir/<id>` out of the throwaway into `into` with tar: docker cp cannot read a tmpfs. */
function copyOut(container, dir, id, into) {
  return new Promise((resolve, reject) => {
    const src = spawn("docker", ["exec", container, "tar", "-C", dir, "-cf", "-", id], { stdio: ["ignore", "pipe", "pipe"] });
    const dst = spawn("tar", ["-xf", "-", "-C", into, "--no-same-owner"], { stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    let open = 2;
    for (const p of [src, dst]) {
      p.stderr.on("data", (d) => (err += d));
      p.on("error", reject);
      p.on("exit", (code) => (code !== 0 ? reject(new Error(`copying ${id} out of the throwaway failed: ${err.trim()}`)) : --open || resolve()));
    }
    src.stdout.pipe(dst.stdin);
  });
}

/** Owner of `owner` (a stat) on `dir` and everything below it, directories 755, files 644, nothing else allowed. */
function normalise(dir, owner) {
  const st = lstatSync(dir);
  if (st.isDirectory()) readdirSync(dir).forEach((e) => normalise(path.join(dir, e), owner));
  else if (!st.isFile()) throw new Stop(`${dir} is a link or special file; refusing.`);
  chmodSync(dir, st.isDirectory() ? 0o755 : 0o644);
  try {
    chownSync(dir, owner.uid, owner.gid);
  } catch (e) {
    if (e.code !== "EPERM") throw e; // not root: the host can still read it
  }
}

/**
 * SQLite's online backup of the database, opened read-only, to `dest`: written to `dest.partial` (0600) and
 * renamed only when quick_check says ok, deleted otherwise. Each run leaves one such full copy.
 */
export async function backupDatabase(src, dest) {
  const partial = `${dest}.partial`;
  const discard = (files) => {
    for (const f of files) {
      try {
        rmSync(f, { force: true });
      } catch {} // must not hide the error being handled; the caller reports a partial that is left
    }
  };
  writeFileSync(partial, "", { mode: 0o600, flag: "wx" }); // exists before any data is written
  try {
    const sqlite = await import("node:sqlite").catch(() => null);
    let check;
    if (typeof sqlite?.backup === "function") {
      const db = new sqlite.DatabaseSync(src, { readOnly: true });
      try {
        await sqlite.backup(db, partial);
      } finally {
        db.close();
      }
      const copy = new sqlite.DatabaseSync(partial);
      try {
        check = copy.prepare("PRAGMA quick_check").all().map((r) => Object.values(r)[0]).join(";");
      } finally {
        copy.close();
      }
    } else {
      if (partial.includes("'")) throw new Stop(`The backup path may not contain a quote: ${partial}`);
      await run("sqlite3", ["-readonly", src, `.backup '${partial}'`]);
      check = (await run("sqlite3", ["-readonly", partial, "PRAGMA quick_check"])).trim();
    }
    if (check !== "ok") throw new Stop(`The database copy failed its quick_check (${check}).`);
    renameSync(partial, dest);
    discard([`${partial}-wal`, `${partial}-shm`]); // the sqlite3 program can leave these
  } catch (e) {
    discard([partial, `${partial}-wal`, `${partial}-shm`]);
    throw /not a database/i.test(e.message) ? new Stop(`${e.message}\nThe live database may be encrypted, which this script cannot copy.`) : e;
  }
}

/**
 * The part that writes to the live data folder: backups, then the swap. A signal waits until it is done.
 * Every change is put in `changes` before it is made. `deps` is injectable for tests.
 * @param {{ dataHost: string, addonsDir: string, dbFile: string, staging: string, plan: { id: string, version: string, was: string | null }[] }} a
 */
export async function applyToLive({ dataHost, addonsDir, dbFile, staging, plan, when = stamp() }, deps = {}) {
  const { backup = backupDatabase, swap = swapAddons } = deps;
  const backups = checkBackupsDir(dataHost);
  const rel = (f) => path.relative(dataHost, f);
  const dbBackup = path.join(backups, `wealthfolio_backup_${when}_before-addon-install.db`);
  const addonsBackup = path.join(backups, `addons_${when}_before-install`);
  const owner = statSync(dataHost);
  critical = true;
  try {
    for (const d of [backups, addonsBackup]) {
      if (existsSync(d)) continue;
      changes.push(`${rel(d)} (new folder)`);
      mkdirSync(d);
      chmodSync(d, owner.mode & 0o777);
      chownSync(d, owner.uid, owner.gid);
    }
    changes.push(`${rel(dbBackup)} (copy of the database)`);
    await backup(dbFile, dbBackup).catch((e) => {
      changes.pop();
      if (existsSync(`${dbBackup}.partial`)) changes.push(`${rel(dbBackup)}.partial (unfinished copy of the database: delete it)`);
      throw e;
    });
    chownSync(dbBackup, owner.uid, owner.gid);
    liveStage = path.join(backups, `.staging-${when}`); // on the file system of the add-ons, so a rename is atomic
    cpSync(staging, liveStage, { recursive: true });
    const items = plan.map((p) => {
      const live = path.join(addonsDir, p.id);
      normalise(path.join(liveStage, p.id), existsSync(live) ? statSync(live) : statSync(addonsDir));
      return { id: p.id, live, was: p.was, staged: path.join(liveStage, p.id), backup: path.join(addonsBackup, p.id) };
    });
    assertUnchanged(items);
    try {
      swap(items);
    } finally {
      const ids = (test) => items.filter(test).map((i) => i.id).join(", ");
      changes.push(`add-on folders swapped: ${ids((i) => !existsSync(i.staged)) || "none"}`);
      const missing = ids((i) => i.was !== null && !existsSync(i.live));
      if (missing) changes.push(`MISSING from ${rel(addonsDir)}: ${missing} (the old folder is in ${rel(addonsBackup)})`);
    }
    for (const p of plan) {
      const v = JSON.parse(readFileSync(path.join(addonsDir, p.id, "manifest.json"), "utf8")).version;
      if (v !== p.version) throw new Stop(`${p.id} on disk says ${v}, not ${p.version}. The old folder is in ${addonsBackup}.`);
    }
    return { dbBackup, addonsBackup };
  } finally {
    critical = false;
    cleanup();
    liveStage = null;
  }
}

export async function main(argv, env = process.env) {
  const opts = parseArgs(argv, env);
  const work = mkdtempSync(path.join(os.tmpdir(), "install-live-"));
  installHooks();
  try {
    await install(opts, work);
  } catch (e) {
    console.error(`\n${e instanceof Stop ? e.message : (e.stack ?? e)}\n\n${summary()}`);
    process.exitCode = 1;
  } finally {
    cleanup();
    rmSync(work, { recursive: true, force: true });
    if (pending) {
      console.error(`\n${pending} arrived during the backup and swap, which ran to the end. ${summary()}`);
      process.exitCode = 130;
    }
  }
}

// Only these two environment facts are read from the container, never another value.
const INSPECT =
  '{"image":{{json .Image}},"running":{{json .State.Running}},"mounts":{{json .Mounts}},' +
  '"dbEnv":{{$d := ""}}{{range .Config.Env}}{{if eq (printf "%.11s" .) "WF_DB_PATH="}}{{$d = .}}{{end}}{{end}}{{json $d}},' +
  '"addonsDirSet":{{$a := false}}{{range .Config.Env}}{{if eq (printf "%.14s" .) "WF_ADDONS_DIR="}}{{$a = true}}{{end}}{{end}}{{json $a}}}';

async function install(opts, work) {
  const live = JSON.parse(await docker(["inspect", "--type", "container", "--format", INSPECT, opts.container]).catch(() => fail(`No container named ${opts.container} (use --container).`)));
  if (!live.running) throw new Stop(`The container ${opts.container} is not running.`);
  const dataHost = toHostPath(DATA, live.mounts);
  const realData = realpathSync(dataHost);
  const profiles = path.join(dataHost, "profiles.json");
  const where = locate(existsSync(profiles) ? readFileSync(profiles, "utf8") : null, {
    profile: opts.profile, dbPath: live.dbEnv.slice(11) || null, hasBak: existsSync(`${profiles}.bak`), addonsDirSet: live.addonsDirSet,
  });
  const hostPath = (p) => {
    const host = toHostPath(p, live.mounts);
    const real = existsSync(host) ? realpathSync(host) : fail(`${p} does not exist in the data folder.`);
    return real === realData || real.startsWith(realData + path.sep) ? real : fail(`${p} resolves outside the data folder; refusing.`);
  };
  const addonsDir = hostPath(where.addons);
  const dbFile = hostPath(where.db);
  const backups = checkBackupsDir(dataHost);

  // 2. what is installed and what has a newer, published release
  const repoAddons = readdirSync(path.join(REPO, "addons"), { withFileTypes: true })
    .filter((d) => existsSync(path.join(REPO, "addons", d.name, "manifest.json")))
    .map((d) => ({ ...JSON.parse(readFileSync(path.join(REPO, "addons", d.name, "manifest.json"), "utf8")), name: d.name }));
  for (const n of opts.names) if (!repoAddons.some((a) => a.name === n || a.id === n)) throw new Stop(`No add-on "${n}" in this repo.`);
  const plan = [];
  for (const a of repoAddons) {
    const named = opts.names.includes(a.name) || opts.names.includes(a.id);
    if (opts.names.length && !named) continue;
    const file = path.join(addonsDir, a.id, "manifest.json");
    const was = existsSync(file) ? readFileSync(file, "utf8") : null;
    const installed = was && JSON.parse(was);
    if (!installed && !named) {
      const held = existsSync(backups) ? readdirSync(backups).filter((d) => /^addons_.*_before-install$/.test(d) && existsSync(path.join(backups, d, a.id))) : [];
      console.log(`${a.name}: not installed, skipped.${held.length ? ` WARNING: backups/${held.at(-1)} holds it: was it removed since?` : ""}`);
      continue;
    }
    if (installed && compareVersions(installed.version, a.version) >= 0) {
      console.log(`${a.name}: installed ${installed.version}, release ${a.version}: nothing newer, skipped.`);
      continue;
    }
    const [tag, asset] = [`${a.name}-v${a.version}`, `${a.id}-${a.version}.zip`];
    const info = await run("gh", ["release", "view", tag, "--json", "isDraft,assets"], { cwd: REPO }).then(JSON.parse, (e) =>
      /not found/i.test(e.message) ? null : fail(`gh could not look up ${tag}: ${e.message}`),
    );
    if (!info || info.isDraft || !info.assets.some((x) => x.name === asset)) {
      console.log(`${a.name}: ${tag} is not published (no release, a draft, or no ${asset}), skipped.`);
      continue;
    }
    await run("gh", ["release", "download", tag, "--pattern", asset, "--dir", work, "--clobber"], { cwd: REPO });
    plan.push({ ...a, tag, installed, was, zip: readFileSync(path.join(work, asset)) });
  }
  if (!plan.length) return console.log("\nNothing to do.");

  // 3, 4. install in a throwaway container of the same image; its answer is the manifest the host wrote
  console.log(`Installing ${plan.map((p) => p.tag).join(", ")} into a throwaway container...`);
  const throwaway = await startThrowaway(live.image);
  const root = path.posix.dirname((await throwaway.api("GET", "/app/info")).dbPath) + "/addons";
  const staging = path.join(work, "new");
  mkdirSync(staging);
  for (const p of plan) {
    const put = (enableAfterInstall) =>
      throwaway.api("POST", "/addons/install-zip", {
        zipDataB64: p.zip.toString("base64"),
        enableAfterInstall,
        approvedNetworkHosts: p.installed?.network?.approvedHosts ?? [], // the host keeps those the release asks for
      });
    const written = await put(true); // a disabled add-on cannot be loaded, so it is checked enabled
    if (written.id !== p.id || written.version !== p.version) throw new Stop(`${p.tag} installed as ${written.id} ${written.version}.`);
    const missing = unapprovedHosts(written);
    if (missing.length) throw new Stop(`${p.tag} asks for network host(s) you have not approved: ${missing.join(", ")}.\nInstall this release from file in the Wealthfolio UI, where you approve them.`);
    await throwaway.api("GET", `/addons/runtime/${p.id}`);
    if (p.installed?.enabled === false) await put(false);
    p.added = addedFunctions(p.installed, written);
    await copyOut(throwaway.id, root, p.id, staging);
  }
  removeContainer(throwaway.id);

  const lines = plan.map((p) => `  ${p.name}: ${p.installed?.version ?? "new"} -> ${p.version}${p.installed?.enabled === false ? " (stays disabled)" : ""}${p.added.length ? `   (new permission functions: ${p.added.join(", ")})` : ""}`);
  if (opts.dryRun) return console.log(`\nDry run: these installed and loaded in the throwaway container:\n${lines.join("\n")}\nNothing was changed (no backup, no swap).`);

  const done = await applyToLive({ dataHost, addonsDir, dbFile, staging, plan });
  console.log(`\nInstalled:\n${lines.join("\n")}`);
  console.log(`\nDatabase backup: ${done.dbBackup}\nOld add-on folders: ${done.addonsBackup}`);
  if (plan.some((p) => p.installed)) console.log(`To go back, per add-on (the new folder must leave addons/, or the host lists it twice):\n  cd ${addonsDir} && mv <id> ${done.addonsBackup}/<id>.new && mv ${done.addonsBackup}/<id> <id>`);
  console.log("Open Wealthfolio tabs must be reloaded to pick up the new versions.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
