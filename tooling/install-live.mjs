#!/usr/bin/env node
// Installs newly released add-ons into a running Wealthfolio container, without its UI:
//   pnpm install:live [--container <name>] [--dry-run] [--profile <id>] [<add-on> ...]
// The add-ons are installed through the API of a throwaway container of the same image (the host rewrites
// manifest.json on install and checks the package), their files are copied out, and the live add-on folders
// are swapped for them on disk. The live container is never called or restarted. It reads the live data
// folder and writes only `addons/<our add-ons>` and `backups/` in it. See CLAUDE.md.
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
    const value = () => inline ?? argv[++i] ?? fail(`${flag} needs a value`);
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
  const p = path.posix.normalize(containerPath);
  if (p !== DATA && !p.startsWith(`${DATA}/`)) throw new Stop(`${containerPath} is outside ${DATA}; refusing to touch it.`);
  return path.join(mount.Source, p.slice(DATA.length));
}

/**
 * Container paths of the add-ons folder and the database. `profilesText` is /data/profiles.json, or null on
 * a host that has none (then `/data/addons` and WF_DB_PATH).
 */
export function locate(profilesText, { profile = null, dbPath = null } = {}) {
  if (profilesText === null) {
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

/** `category.function` of every permission function of `now` that `before` (both as the host writes them) lacks. */
export function addedFunctions(before, now) {
  const names = (m) => (m?.permissions ?? []).flatMap((p) => p.functions.map((f) => `${p.category}.${f.name}`));
  const had = new Set(names(before));
  return names(now).filter((f) => !had.has(f));
}

/** "20260102_030405" (UTC), like the stamp of Wealthfolio's own backup names. */
export const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, "").replace("T", "_").slice(0, 15);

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

const started = new Set(); // throwaway containers not yet removed: a name until `docker run` answers, then the id
const changes = []; // what has been written in the live data folder so far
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
function cleanup() {
  [...started].forEach(removeContainer);
  if (liveStage) rmSync(liveStage, { recursive: true, force: true });
}
const summary = () => (changes.length ? `Changed in the live data folder: ${changes.join("; ")}.` : "Nothing was changed.");

function installHooks() {
  process.on("exit", cleanup);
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

/** SQLite's online backup of the live database, opened read-only, into a 0600 file; answers its quick_check. */
async function backupDatabase(src, dest) {
  writeFileSync(dest, "", { mode: 0o600 }); // exists before any data is written
  const sqlite = await import("node:sqlite").catch(() => null);
  if (typeof sqlite?.backup !== "function") {
    if (dest.includes("'")) throw new Stop(`The backup path may not contain a quote: ${dest}`);
    await run("sqlite3", ["-readonly", src, `.backup '${dest}'`]);
    return (await run("sqlite3", ["-readonly", dest, "PRAGMA quick_check"])).trim();
  }
  const db = new sqlite.DatabaseSync(src, { readOnly: true });
  try {
    await sqlite.backup(db, dest);
  } finally {
    db.close();
  }
  const copy = new sqlite.DatabaseSync(dest);
  try {
    return copy.prepare("PRAGMA quick_check").all().map((r) => Object.values(r)[0]).join(";");
  } finally {
    copy.close();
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

async function install(opts, work) {
  const inspect = (format) => docker(["inspect", "--type", "container", "--format", format, opts.container]).catch(() => fail(`No container named ${opts.container} (use --container).`));
  const live = JSON.parse(await inspect('{"image":{{json .Image}},"mounts":{{json .Mounts}}}'));
  const dataHost = toHostPath(DATA, live.mounts);
  const realData = realpathSync(dataHost);
  const profiles = path.join(dataHost, "profiles.json");
  // The one environment value read, and only on a host without profiles.json.
  const dbPath = existsSync(profiles) ? null : JSON.parse(await inspect("{{json .Config.Env}}")).find((v) => v.startsWith("WF_DB_PATH="))?.slice(11);
  const where = locate(existsSync(profiles) ? readFileSync(profiles, "utf8") : null, { profile: opts.profile, dbPath });
  const hostPath = (p) => {
    const host = toHostPath(p, live.mounts);
    const real = existsSync(host) ? realpathSync(host) : fail(`${p} does not exist in the data folder.`);
    return real === realData || real.startsWith(realData + path.sep) ? real : fail(`${p} resolves outside the data folder; refusing.`);
  };
  const addonsDir = hostPath(where.addons);
  const dbFile = hostPath(where.db);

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
    const installed = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
    if (!installed && !named) continue; // never installs one that is not there unless it is named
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
    plan.push({ ...a, tag, installed, zip: readFileSync(path.join(work, asset)) });
  }
  if (!plan.length) return console.log("\nNothing to do.");

  // 3, 4. install in a throwaway container of the same image; its answer is the manifest the host wrote
  console.log(`Installing ${plan.map((p) => p.tag).join(", ")} into a throwaway container...`);
  const throwaway = await startThrowaway(live.image);
  const root = path.posix.dirname((await throwaway.api("GET", "/app/info")).dbPath) + "/addons";
  const staging = path.join(work, "new");
  mkdirSync(staging);
  for (const p of plan) {
    const written = await throwaway.api("POST", "/addons/install-zip", {
      zipDataB64: p.zip.toString("base64"),
      enableAfterInstall: p.installed ? p.installed.enabled !== false : true,
      approvedNetworkHosts: p.installed?.network?.approvedHosts ?? [], // the host keeps those the release asks for
    });
    if (written.id !== p.id || written.version !== p.version) throw new Stop(`${p.tag} installed as ${written.id} ${written.version}.`);
    const missing = unapprovedHosts(written);
    if (missing.length) throw new Stop(`${p.tag} asks for network host(s) you have not approved: ${missing.join(", ")}.\nApprove them in Wealthfolio (Settings, Add-ons) or install this release from file in the UI.`);
    await throwaway.api("GET", `/addons/runtime/${p.id}`);
    p.added = addedFunctions(p.installed, written);
    await copyOut(throwaway.id, root, p.id, staging);
  }
  removeContainer(throwaway.id);

  const lines = plan.map((p) => `  ${p.name}: ${p.installed?.version ?? "new"} -> ${p.version}${p.added.length ? `   (new permission functions: ${p.added.join(", ")})` : ""}`);
  if (opts.dryRun) return console.log(`\nDry run: these installed and loaded in the throwaway container:\n${lines.join("\n")}\nNothing was changed (no backup, no swap).`);

  // 5, 6. back up, then swap; a signal waits until this is done
  const backups = path.join(dataHost, "backups");
  const when = stamp();
  const dbBackup = path.join(backups, `wealthfolio_backup_${when}_before-addon-install.db`);
  const addonsBackup = path.join(backups, `addons_${when}_before-install`);
  const owner = statSync(dataHost);
  critical = true;
  try {
    const made = [backups, addonsBackup].filter((d) => !existsSync(d));
    mkdirSync(addonsBackup, { recursive: true });
    for (const d of made) chownSync(d, owner.uid, owner.gid);
    changes.push(`${path.relative(dataHost, addonsBackup)} (for the old add-on folders)`);
    const check = await backupDatabase(dbFile, dbBackup);
    changes.push(path.relative(dataHost, dbBackup));
    chownSync(dbBackup, owner.uid, owner.gid);
    if (check !== "ok") throw new Stop(`The database backup failed its quick_check (${check}). The add-ons were not touched.`);
    liveStage = path.join(backups, `.staging-${when}`); // on the file system of the add-ons, so a rename is atomic
    cpSync(staging, liveStage, { recursive: true });
    const items = plan.map((p) => {
      const live = path.join(addonsDir, p.id);
      normalise(path.join(liveStage, p.id), existsSync(live) ? statSync(live) : statSync(addonsDir));
      return { id: p.id, live, staged: path.join(liveStage, p.id), backup: path.join(addonsBackup, p.id) };
    });
    try {
      swapAddons(items);
    } finally {
      changes.push(`add-ons now swapped: ${items.filter((i) => !existsSync(i.staged)).map((i) => i.id).join(", ") || "none"}`);
    }
    for (const p of plan) {
      const v = JSON.parse(readFileSync(path.join(addonsDir, p.id, "manifest.json"), "utf8")).version;
      if (v !== p.version) throw new Stop(`${p.id} on disk says ${v}, not ${p.version}. The old folder is in ${addonsBackup}.`);
    }
  } finally {
    critical = false;
    cleanup();
    liveStage = null;
  }

  console.log(`\nInstalled:\n${lines.join("\n")}`);
  console.log(`\nDatabase backup: ${dbBackup}\nOld add-on folders: ${addonsBackup}`);
  if (plan.some((p) => p.installed)) console.log(`To go back, per add-on: move the new folder away, move the old one back:\n  cd ${addonsDir} && mv <id> <id>.new && mv ${addonsBackup}/<id> <id>`);
  console.log("Open Wealthfolio tabs must be reloaded to pick up the new versions.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
