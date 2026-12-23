import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { imageRef } from "./host-image";

export type AddonName = "monzo" | "payslips" | "revolut" | "trading212";

export interface Host {
  url: string;
  version: string;
  /** `path` is below /api/v1. Throws on any status but 2xx; answers the parsed JSON, or undefined for none. */
  api(method: string, path: string, body?: unknown): Promise<unknown>;
  installAddon(name: AddonName | "contract"): Promise<void>;
  setStorage(addonId: string, key: string, value: unknown): Promise<void>;
  stop(): Promise<void>;
}

/** Runs `docker <args>` and answers its stdout; rejects when docker fails. */
export type Docker = (args: string[]) => Promise<string>;

const docker: Docker = (args) =>
  new Promise((resolve, reject) => {
    execFile("docker", args, (error, stdout, stderr) =>
      error
        ? reject(new Error(`docker ${args[0]} failed: ${stderr.trim() || error.message}`))
        : resolve(stdout)
    );
  });

/**
 * The containers this process started and has not removed yet. Each is recorded under the name this
 * process gave it before `docker run` is called (Ctrl-C reaches the docker client too, so a container can
 * exist that `docker run` never reported), and under its id the moment `docker run` answers. Cleanup
 * touches these and nothing else: never a container found by label, which could be another run's.
 * The value is true for a name whose `docker run` has not settled: the daemon may not have made that
 * container yet, so it stays recorded until a removal has succeeded.
 */
const started = new Map<string, boolean>();

const DOCKER_TIMEOUT_MS = 5_000;

/**
 * `docker rm -f` of a container that does not exist exits 0 and prints nothing; a removal prints what it
 * was given. So the output, not the exit status, tells "removed" from "not there (yet)". A Docker that
 * fails or hangs counts as not removed; the timeout keeps it from holding up Ctrl-C.
 */
function removeSync(id: string): boolean {
  try {
    const out = execFileSync("docker", ["rm", "-f", id], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: DOCKER_TIMEOUT_MS,
    });
    return out.trim() !== "";
  } catch {
    return false;
  }
}

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Removes every container this process started and has not stopped. Synchronous, for `exit` and signals.
 * An id that `rm` does not find is forgotten (it is gone). A name whose `docker run` has not settled is
 * asked for again for `retryForMs`, since an interrupt can come before the daemon has made the container,
 * and if still not removed it stays recorded, so the next call (the `exit` hook) tries again. This narrows
 * the gap, it does not close it: a daemon that takes longer than that to make the container still wins.
 */
export function removeStartedContainers(
  rm: (id: string) => boolean = removeSync,
  { retryForMs = 1_000 }: { retryForMs?: number } = {}
): void {
  for (const [key, notSettled] of [...started]) {
    let removed = rm(key);
    const until = Date.now() + retryForMs;
    while (!removed && notSettled && Date.now() < until) {
      sleepSync(20);
      removed = rm(key);
    }
    if (removed || !notSettled) started.delete(key);
  }
}

type Signals = "SIGINT" | "SIGTERM" | "SIGHUP";
interface ProcessLike {
  pid: number;
  on(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
  listenerCount(event: string): number;
  kill(pid: number, signal: Signals): unknown;
}
const hooked = new WeakSet<object>();

/**
 * Removes the containers on `exit`, and on SIGINT, SIGTERM and SIGHUP (Ctrl-C, a stopped CI job, a closed
 * terminal), when `afterAll` may never run. Once per process. A signal nobody else listens for is passed on
 * after the cleanup, because a listener would otherwise stop Ctrl-C from ending the process; where another
 * handler exists (Playwright's worker has one) it is left to decide.
 */
export function installCleanupHooks(
  proc: ProcessLike = process as unknown as ProcessLike,
  rm: (id: string) => boolean = removeSync
): void {
  if (hooked.has(proc)) return;
  hooked.add(proc);
  const clean = () => removeStartedContainers(rm);
  proc.on("exit", clean);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    const onSignal = () => {
      clean();
      if (proc.listenerCount(signal) === 1) {
        proc.off(signal, onSignal);
        proc.kill(proc.pid, signal);
      }
    };
    proc.on(signal, onSignal);
  }
}

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const NOT_THROWAWAY = "not a throwaway Wealthfolio: stopped before writing";

/**
 * Throws unless the host is empty. GETs only, so a refusal has written nothing. A host that
 * already holds accounts or add-ons is somebody's, whatever started it. Anything but a 2xx JSON list
 * is a refusal too: an answer we cannot read cannot show the host is empty. Archived accounts count,
 * and the list leaves them out unless asked.
 */
export async function assertThrowaway(get: (path: string) => Promise<Response>): Promise<void> {
  for (const [what, path] of [
    ["accounts", "/accounts?includeArchived=true"],
    ["add-ons", "/addons/installed"],
  ]) {
    let list: unknown;
    try {
      const res = await get(path);
      if (!res.ok) throw new Error(`${path} answered ${res.status}`);
      list = await res.json();
    } catch (error) {
      throw new Error(
        `${NOT_THROWAWAY} (${what}: ${error instanceof Error ? error.message : error})`
      );
    }
    if (!Array.isArray(list)) throw new Error(`${NOT_THROWAWAY} (${what}: not a list)`);
    if (list.length > 0) throw new Error(`${NOT_THROWAWAY} (it has ${list.length} ${what})`);
  }
}

/** Where a packaged add-on is, and the hosts it may call. "contract" is Task 3's test-only add-on. */
function addonPackage(name: AddonName | "contract"): { zip: string; hosts: string[] } {
  if (name === "contract") {
    return { zip: `${REPO_ROOT}packages/host-e2e/dist/contract-addon.zip`, hosts: [] };
  }
  const dir = `${REPO_ROOT}addons/${name}/`;
  const manifest = JSON.parse(readFileSync(`${dir}manifest.json`, "utf8"));
  return {
    zip: `${dir}dist/${manifest.id}-${manifest.version}.zip`,
    hosts: manifest.network?.allowedHosts ?? [],
  };
}

/**
 * Starts a Wealthfolio no one else can reach: a new container, on a random port of 127.0.0.1, with
 * `/data` in memory, so it cannot hold or write anyone's data. The address is whatever `docker port`
 * reports, never an environment variable. If anything fails after the container exists, it is removed.
 */
export async function startHost(
  deps: { docker?: Docker; fetch?: typeof fetch } = {}
): Promise<Host> {
  const run = deps.docker ?? docker;
  // Not under a stubbed Docker: the hooks act on the real one.
  if (!deps.docker) installCleanupHooks();
  const doFetch = deps.fetch ?? fetch;
  const image = imageRef(process.env.WF_E2E_TAG);

  // Outbound calls (price lookups, update checks) go to a port nothing listens on.
  const deadProxy = "http://127.0.0.1:9";
  const name = `wf-e2e-${process.pid}-${randomBytes(4).toString("hex")}`;
  started.set(name, true);
  let id: string;
  try {
    id = (
      await run([
        "run",
        "-d",
        "--rm",
        "--pull=never",
        "--name",
        name,
        "--label",
        "wf-addons-e2e",
        "-p",
        "127.0.0.1::8088",
        "--tmpfs",
        "/data:uid=1000,gid=1000",
        "-e",
        "WF_AUTH_REQUIRED=false",
        "-e",
        `WF_SECRET_KEY=${randomBytes(32).toString("base64")}`,
        "-e",
        `HTTP_PROXY=${deadProxy}`,
        "-e",
        `HTTPS_PROXY=${deadProxy}`,
        image,
      ])
    ).trim();
  } catch (error) {
    // The docker client failed, but the daemon may have made the container: remove it by its name. The run
    // has settled now, so the name is not kept for a later cleanup to retry.
    started.set(name, false);
    await run(["rm", "-f", name]).catch(() => undefined);
    started.delete(name);
    throw error;
  }
  // From here the id is known; the name was only for the time before.
  started.delete(name);
  started.set(id, false);

  const stop = async () => {
    // Already removed, here or by the exit cleanup: nothing to do, and `rm` would fail.
    if (!started.has(id)) return;
    await run(["rm", "-f", id]);
    started.delete(id);
  };

  try {
    const mapped = (await run(["port", id, "8088/tcp"])).split("\n")[0].trim();
    const url = `http://${mapped}`;
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await doFetch(`${url}/api/v1${path}`, {
        method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!res.ok)
        throw new Error(
          `${method} ${path} answered ${res.status}: ${(await res.text()).slice(0, 300)}`
        );
      const text = await res.text();
      return text ? JSON.parse(text) : undefined;
    };

    const deadline = Date.now() + 30_000;
    for (;;) {
      const ready = await doFetch(`${url}/api/v1/healthz`).then(
        (r) => r.ok,
        () => false
      );
      if (ready) break;
      if (Date.now() > deadline) throw new Error("Wealthfolio did not answer /healthz within 30 s");
      await new Promise((r) => setTimeout(r, 250));
    }

    const mounts = JSON.parse(await run(["inspect", "--format", "{{json .Mounts}}", id]));
    if (Array.isArray(mounts) && mounts.length > 0) {
      throw new Error(`${NOT_THROWAWAY}: the container has a mount (${mounts[0].Destination})`);
    }
    await assertThrowaway((path) => doFetch(`${url}/api/v1${path}`));

    await call("PUT", "/settings", { onboardingCompleted: true, baseCurrency: "GBP" });
    const { version } = (await call("GET", "/app/info")) as { version: string };

    return {
      url,
      version,
      api: call,
      async installAddon(name) {
        const { zip, hosts } = addonPackage(name);
        let bytes: Buffer;
        try {
          bytes = readFileSync(zip);
        } catch {
          throw new Error(`${zip} is missing: run pnpm bundle first`);
        }
        await call("POST", "/addons/install-zip", {
          zipDataB64: bytes.toString("base64"),
          enableAfterInstall: true,
          approvedNetworkHosts: hosts,
        });
      },
      async setStorage(addonId, key, value) {
        await call("PUT", `/addons/storage/${addonId}/${key}`, { value: JSON.stringify(value) });
      },
      stop,
    };
  } catch (error) {
    await stop().catch(() => undefined);
    throw error;
  }
}
