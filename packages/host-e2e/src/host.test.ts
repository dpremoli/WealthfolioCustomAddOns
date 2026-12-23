import { afterEach, describe, expect, it, vi } from "vitest";
import { imageRef, PINNED } from "./host-image";
import { EventEmitter } from "node:events";
import {
  assertThrowaway,
  installCleanupHooks,
  removeStartedContainers,
  startHost,
  type Docker,
} from "./host";

const REFUSAL = /not a throwaway Wealthfolio: stopped before writing/;
const ADDRESS = "http://127.0.0.1:49153";

afterEach(() => vi.unstubAllEnvs());

/** A Docker that answers like a healthy start; `over` changes one answer. */
function stubDocker(
  over: { id?: string; port?: () => string | Promise<string>; mounts?: unknown[] } = {}
) {
  const calls: string[][] = [];
  const docker: Docker = async (args) => {
    calls.push(args);
    switch (args[0]) {
      case "run":
        return `${over.id ?? "cid1"}\n`;
      case "port":
        return over.port ? over.port() : "127.0.0.1:49153\n";
      case "inspect":
        return JSON.stringify(over.mounts ?? []);
      case "rm":
        return "cid1\n";
      default:
        throw new Error(`unexpected docker ${args.join(" ")}`);
    }
  };
  return { docker, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A host whose answers are `answers`, keyed by "path" (relative to /api/v1); records every request. */
function stubFetch(answers: Record<string, () => Response> = {}) {
  const requests: { method: string; url: string }[] = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    requests.push({ method, url });
    const path = url.replace(`${ADDRESS}/api/v1`, "");
    if (path === "/healthz") return new Response("ok");
    if (path === "/app/info") return json({ version: PINNED.version });
    if (method !== "GET") return json({});
    const answer = answers[path] ?? (() => json([]));
    return answer();
  }) as typeof fetch;
  const writes = () => requests.filter((r) => r.method !== "GET");
  return { fetch: fetchStub, requests, writes };
}

const removed = (calls: string[][]) => calls.some((c) => c[0] === "rm" && c.includes("cid1"));

describe("the guard", () => {
  it("an existing account stops the run before any write", async () => {
    const { docker, calls } = stubDocker();
    const f = stubFetch({ "/accounts?includeArchived=true": () => json([{ id: "a1" }]) });
    await expect(startHost({ docker, fetch: f.fetch })).rejects.toThrow(REFUSAL);
    expect(f.writes()).toEqual([]);
    expect(removed(calls)).toBe(true);
  });

  it("an installed add-on stops the run before any write", async () => {
    const { docker, calls } = stubDocker();
    const f = stubFetch({ "/addons/installed": () => json([{ metadata: { id: "x" } }]) });
    await expect(startHost({ docker, fetch: f.fetch })).rejects.toThrow(REFUSAL);
    expect(f.writes()).toEqual([]);
    expect(removed(calls)).toBe(true);
  });

  it.each([
    ["a 404", () => new Response("not found", { status: 404 })],
    ["a 500", () => new Response("boom", { status: 500 })],
    // The body alone would pass as an empty list: only the status says the answer cannot be trusted.
    ["a 500 whose body is an empty list", () => new Response("[]", { status: 500 })],
    ["an HTML page", () => new Response("<html>login</html>", { status: 200 })],
    ["an object, not a list", () => json({ accounts: [] })],
  ])("%s stops the run", async (_name, answer) => {
    // Each question is asked on its own, so a wrong answer to either one is enough.
    for (const bad of ["/accounts?includeArchived=true", "/addons/installed"]) {
      const get = async (path: string) => (path === bad ? answer() : json([]));
      await expect(assertThrowaway(get)).rejects.toThrow(REFUSAL);
    }
  });

  it("a mounted volume stops the run", async () => {
    const { docker, calls } = stubDocker({
      mounts: [{ Type: "volume", Destination: "/data", Name: "wealthfolio-data" }],
    });
    const f = stubFetch();
    await expect(startHost({ docker, fetch: f.fetch })).rejects.toThrow(/mount/);
    expect(f.writes()).toEqual([]);
    expect(removed(calls)).toBe(true);
  });
});

describe("the image", () => {
  it("only latest and x.y.z are accepted as a tag", () => {
    expect(imageRef("latest")).toBe("ghcr.io/wealthfolio/wealthfolio:latest");
    expect(imageRef("3.11.0")).toBe("ghcr.io/wealthfolio/wealthfolio:3.11.0");
    expect(imageRef()).toBe(`ghcr.io/wealthfolio/wealthfolio@${PINNED.digest}`);
    for (const bad of [
      "https://example.com/wealthfolio:latest",
      "evil/image:latest",
      `3.14.0@${PINNED.digest}`,
      "3.14",
      "v3.14.0",
      "latest ",
      "../latest",
    ]) {
      expect(() => imageRef(bad), bad).toThrow();
    }
  });

  it("a bad WF_E2E_TAG stops startHost before Docker runs anything", async () => {
    vi.stubEnv("WF_E2E_TAG", "evil/image:latest");
    const { docker, calls } = stubDocker();
    await expect(startHost({ docker, fetch: stubFetch().fetch })).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});

describe("starting and stopping", () => {
  it("the address comes from docker port, never from the environment", async () => {
    vi.stubEnv("BASE_URL", "http://wealthfolio.example:1234");
    vi.stubEnv("WF_URL", "http://wealthfolio.example:1234");
    const { docker, calls } = stubDocker();
    const f = stubFetch();
    const host = await startHost({ docker, fetch: f.fetch });
    expect(host.url).toBe(ADDRESS);
    expect(f.requests.length).toBeGreaterThan(0);
    for (const r of f.requests) expect(r.url.startsWith(`${ADDRESS}/`), r.url).toBe(true);

    // The container is the guard's premise: nothing mounted, auth off only because nothing is reachable
    // beyond 127.0.0.1, no pull at run time, outbound traffic sent to a dead proxy.
    const run = calls.find((c) => c[0] === "run")!.join(" ");
    expect(run).toContain("--pull=never");
    expect(run).toContain("--label wf-addons-e2e");
    expect(run).toContain("-p 127.0.0.1::8088");
    expect(run).toContain("--tmpfs /data:uid=1000,gid=1000");
    expect(run).toContain("WF_AUTH_REQUIRED=false");
    expect(run).toContain("HTTPS_PROXY=http://127.0.0.1:9");
    expect(run).not.toMatch(/ -v | --volume|--mount|--network/);

    await host.stop();
    expect(removed(calls)).toBe(true);
  });

  it("a failed start removes its container", async () => {
    const { docker, calls } = stubDocker({
      port: () => {
        throw new Error("no such port");
      },
    });
    await expect(startHost({ docker, fetch: stubFetch().fetch })).rejects.toThrow(/no such port/);
    expect(removed(calls)).toBe(true);
  });
});

describe("containers this process started", () => {
  // The id is known the moment `docker run` returns, but a start takes a while more (the port, the
  // health check, the guard). Ctrl-C in that time left the container running, because the caller had
  // no host yet to stop.
  const stalls = () => new Promise<string>(() => {});
  const ran = (calls: string[][]) => calls.some((c) => c[0] === "run");

  it("one whose start never finished is still known, so the exit cleanup removes it", async () => {
    const { docker, calls } = stubDocker({ port: stalls });
    void startHost({ docker, fetch: stubFetch().fetch });
    await vi.waitFor(() => expect(ran(calls)).toBe(true));
    const rm = vi.fn((_id: string) => true);
    removeStartedContainers(rm);
    expect(rm.mock.calls).toEqual([["cid1"]]);
    removeStartedContainers(rm);
    expect(rm, "an id is removed once").toHaveBeenCalledTimes(1);
  });

  it("one that `docker run` never reported is known by the name this process gave it", async () => {
    // Ctrl-C reaches the docker client as well, so `docker run` can die after the daemon made the container.
    const calls: string[][] = [];
    const docker: Docker = (args) => {
      calls.push(args);
      return new Promise<string>(() => {});
    };
    void startHost({ docker, fetch: stubFetch().fetch });
    await vi.waitFor(() => expect(ran(calls)).toBe(true));
    const named = calls[0]![calls[0]!.indexOf("--name") + 1]!;
    expect(named).toMatch(/^wf-e2e-\d+-[0-9a-f]{8}$/);
    const rm = vi.fn((_id: string) => true);
    removeStartedContainers(rm);
    expect(rm.mock.calls).toEqual([[named]]);
  });

  // `docker rm -f` of a container that is not there exits 0 and prints nothing; a removal prints the name.
  // So "removed" is told from "not there yet" by the output, and a name whose `docker run` has not settled
  // stays recorded until a removal has succeeded: the daemon may not have made the container yet.
  it("a name whose container is not there yet stays recorded, and the next cleanup tries again", async () => {
    const calls: string[][] = [];
    const docker: Docker = (args) => {
      calls.push(args);
      return new Promise<string>(() => {});
    };
    void startHost({ docker, fetch: stubFetch().fetch });
    await vi.waitFor(() => expect(ran(calls)).toBe(true));
    const named = calls[0]![calls[0]!.indexOf("--name") + 1]!;
    const notThere = vi.fn((_id: string) => false);
    removeStartedContainers(notThere, { retryForMs: 60 });
    expect(notThere.mock.calls.length, "tried again within the call").toBeGreaterThan(1);
    expect(new Set(notThere.mock.calls.map((c) => c[0]))).toEqual(new Set([named]));
    const there = vi.fn((_id: string) => true);
    removeStartedContainers(there, { retryForMs: 60 });
    expect(there.mock.calls, "still recorded, so removed now").toEqual([[named]]);
    removeStartedContainers(there, { retryForMs: 60 });
    expect(there, "and forgotten once removed").toHaveBeenCalledTimes(1);
  });

  it("a name that appears while the cleanup retries is removed in the same call", async () => {
    const calls: string[][] = [];
    const docker: Docker = (args) => {
      calls.push(args);
      return new Promise<string>(() => {});
    };
    void startHost({ docker, fetch: stubFetch().fetch });
    await vi.waitFor(() => expect(ran(calls)).toBe(true));
    let asked = 0;
    const appearsLater = vi.fn((_id: string) => ++asked >= 3);
    removeStartedContainers(appearsLater, { retryForMs: 1000 });
    expect(appearsLater).toHaveBeenCalledTimes(3);
    removeStartedContainers(appearsLater, { retryForMs: 1000 });
    expect(appearsLater, "removed, so forgotten").toHaveBeenCalledTimes(3);
  });

  it("an id that is no longer there is forgotten, not retried", async () => {
    const { docker, calls } = stubDocker({ port: stalls });
    void startHost({ docker, fetch: stubFetch().fetch });
    await vi.waitFor(() => expect(ran(calls)).toBe(true));
    const gone = vi.fn((_id: string) => false);
    removeStartedContainers(gone, { retryForMs: 60 });
    expect(gone.mock.calls).toEqual([["cid1"]]);
    removeStartedContainers(gone, { retryForMs: 60 });
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it("a `docker run` that fails removes what it may have made, by that name", async () => {
    const calls: string[][] = [];
    const docker: Docker = async (args) => {
      calls.push(args);
      if (args[0] === "run") throw new Error("docker run failed: interrupted");
      return "";
    };
    await expect(startHost({ docker, fetch: stubFetch().fetch })).rejects.toThrow(/interrupted/);
    const named = calls[0]![calls[0]!.indexOf("--name") + 1]!;
    expect(calls[1]).toEqual(["rm", "-f", named]);
    const rm = vi.fn((_id: string) => true);
    removeStartedContainers(rm);
    expect(rm).not.toHaveBeenCalled();
  });

  it("only the ids it started are removed, and not one that was stopped already", async () => {
    const stopped = stubDocker({ id: "cid-stopped" });
    const running = stubDocker({ id: "cid-running", port: stalls });
    const host = await startHost({ docker: stopped.docker, fetch: stubFetch().fetch });
    void startHost({ docker: running.docker, fetch: stubFetch().fetch });
    await vi.waitFor(() => expect(ran(running.calls)).toBe(true));
    await host.stop();
    const rm = vi.fn((_id: string) => true);
    removeStartedContainers(rm);
    expect(rm.mock.calls).toEqual([["cid-running"]]);
  });

  it("stopping a host twice removes its container once", async () => {
    const { docker, calls } = stubDocker();
    const host = await startHost({ docker, fetch: stubFetch().fetch });
    await host.stop();
    await host.stop();
    expect(calls.filter((c) => c[0] === "rm")).toHaveLength(1);
  });

  it("exit removes them, and so do SIGINT, SIGTERM and SIGHUP", async () => {
    for (const event of ["exit", "SIGINT", "SIGTERM", "SIGHUP"]) {
      const { docker, calls } = stubDocker({ port: stalls });
      void startHost({ docker, fetch: stubFetch().fetch });
      await vi.waitFor(() => expect(ran(calls)).toBe(true));
      const proc = Object.assign(new EventEmitter(), { pid: 4242, kill: vi.fn() });
      const rm = vi.fn((_id: string) => true);
      installCleanupHooks(proc, rm);
      proc.emit(event);
      expect(rm.mock.calls, event).toEqual([["cid1"]]);
      removeStartedContainers(() => true); // the next round starts from nothing
    }
  });

  it("a signal nobody else handles is passed on, so Ctrl-C still ends the process", () => {
    const proc = Object.assign(new EventEmitter(), { pid: 4242, kill: vi.fn() });
    installCleanupHooks(proc, () => true);
    proc.emit("SIGINT");
    expect(proc.kill).toHaveBeenCalledWith(4242, "SIGINT");
  });

  it("a signal another handler takes (Playwright's worker) is left to that handler", () => {
    const proc = Object.assign(new EventEmitter(), { pid: 4242, kill: vi.fn() });
    proc.on("SIGINT", () => {});
    installCleanupHooks(proc, () => true);
    proc.emit("SIGINT");
    expect(proc.kill).not.toHaveBeenCalled();
  });

  it("hooks are installed once per process", () => {
    const proc = Object.assign(new EventEmitter(), { pid: 4242, kill: vi.fn() });
    installCleanupHooks(proc, () => true);
    installCleanupHooks(proc, () => true);
    expect(proc.listenerCount("exit")).toBe(1);
    expect(proc.listenerCount("SIGINT")).toBe(1);
  });
});
