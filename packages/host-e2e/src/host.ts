import { execFile } from "node:child_process";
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
  const doFetch = deps.fetch ?? fetch;
  const image = imageRef(process.env.WF_E2E_TAG);

  // Outbound calls (price lookups, update checks) go to a port nothing listens on.
  const deadProxy = "http://127.0.0.1:9";
  const id = (
    await run([
      "run",
      "-d",
      "--rm",
      "--pull=never",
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

  const stop = async () => {
    await run(["rm", "-f", id]);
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
