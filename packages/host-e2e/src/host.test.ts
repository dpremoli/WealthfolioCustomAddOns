import { afterEach, describe, expect, it, vi } from "vitest";
import { imageRef, PINNED } from "./host-image";
import { assertThrowaway, startHost, type Docker } from "./host";

const REFUSAL = /not a throwaway Wealthfolio: stopped before writing/;
const ADDRESS = "http://127.0.0.1:49153";

afterEach(() => vi.unstubAllEnvs());

/** A Docker that answers like a healthy start; `over` changes one answer. */
function stubDocker(over: { port?: () => string; mounts?: unknown[] } = {}) {
  const calls: string[][] = [];
  const docker: Docker = async (args) => {
    calls.push(args);
    switch (args[0]) {
      case "run":
        return "cid1\n";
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

  it("the guard asks for includeArchived", async () => {
    const asked: string[] = [];
    await assertThrowaway(async (path) => {
      asked.push(path);
      return json([]);
    });
    expect(asked).toContain("/accounts?includeArchived=true");
    expect(asked).toContain("/addons/installed");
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
