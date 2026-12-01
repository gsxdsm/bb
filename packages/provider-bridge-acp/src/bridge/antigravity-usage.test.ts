import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import {
  BAD_JSON_MESSAGE,
  NO_SOURCE_MESSAGE,
  SEVERAL_ACCOUNTS_MESSAGE,
  createAgyQuotaReader,
  defaultPost,
  parseProcNetTcp,
  parseQuotaSummary,
  type Listener,
  type ProcessRow,
} from "./antigravity-usage.js";

const reset = "2026-12-08T00:00:00.000Z";

function summary(fraction = 0.25) {
  return {
    groups: [
      {
        buckets: [
          {
            bucketId: "gemini-weekly",
            remainingFraction: fraction,
            resetTime: reset,
          },
          {
            bucketId: "gemini-5h",
            remainingFraction: 0.9,
            resetTime: reset,
          },
        ],
      },
    ],
  };
}

function status(email = "person@example.com") {
  return {
    userStatus: {
      email,
      planStatus: { planInfo: { planName: "Pro" } },
    },
  };
}

function rows(agyPid = 30): ProcessRow[] {
  return [
    { pid: 1, ppid: 0, argv: ["/Applications/bb.app/bb-app/host-daemon"] },
    { pid: 2, ppid: 1, argv: ["node", "bridge"] },
    { pid: agyPid, ppid: 2, argv: ["/Users/me/.local/bin/agy", "acp"] },
    { pid: 40, ppid: 9, argv: ["/opt/orca/agy", "acp"] },
  ];
}

function reader(overrides: {
  processes?: ProcessRow[];
  listeners?: Listener[];
  post?: (input: {
    host: string;
    port: number;
    path: string;
  }) => Promise<{ status: number; body: string }>;
  now?: () => number;
  execFile?: (file: string, args: readonly string[]) => Promise<{ stdout: string }>;
} = {}) {
  const calls: string[] = [];
  return {
    calls,
    quota: createAgyQuotaReader({
      platform: "darwin",
      selfPid: 2,
      now: overrides.now ?? (() => 1_000),
      agyInstalled: async () => true,
      listProcesses: async () => overrides.processes ?? rows(),
      listListeners: async () =>
        overrides.listeners ?? [{ pid: 30, host: "127.0.0.1", port: 9 }],
      execFile: overrides.execFile,
      post: async (input) => {
        calls.push(`${input.host}${input.path}`);
        if (overrides.post) return overrides.post(input);
        const body = input.path.endsWith("GetUserStatus")
          ? status()
          : summary();
        return { status: 200, body: JSON.stringify(body) };
      },
    }),
  };
}

describe("antigravity quota parsing", () => {
  it("treats empty groups as no usage yet and malformed buckets as unreadable", () => {
    expect(parseQuotaSummary({ groups: [] })).toEqual({
      buckets: [],
      noUsageYet: true,
    });
    expect(
      parseQuotaSummary({
        groups: [{ buckets: [{ bucketId: "gemini-weekly", remainingFraction: "invalid" }] }],
      }),
    ).toBeNull();
    expect(
      parseQuotaSummary({
        groups: [
          {
            buckets: [
              { bucketId: "gemini-5h", remainingFraction: 0.5, resetTime: "2026-09-02T12:00:00Z" },
              { bucketId: "gemini-weekly", remainingFraction: "invalid" },
            ],
          },
        ],
      }),
    ).toBeNull();
  });

  it("reads a loopback listen address from /proc/net/tcp and ignores other hosts", () => {
    const text = [
      "sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode",
      "0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 4242 1 0000000000000000 100 0 0 10 0",
      "1: 00000000:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 99 1 0000000000000000 100 0 0 10 0",
    ].join("\n");
    expect(parseProcNetTcp(text, false)).toEqual([
      { inode: 4242, host: "127.0.0.1", port: 8080 },
      { inode: 99, host: "0.0.0.0", port: 80 },
    ]);
  });
});

describe("antigravity quota reader", () => {
  it("reports the tightest weekly window and ignores agy outside the BB daemon", async () => {
    const { quota, calls } = reader();
    const usage = await quota.read();
    expect(usage).toMatchObject({
      status: "ok",
      accountEmail: "person@example.com",
      planLabel: "Pro",
    });
    if (usage.status !== "ok") return;
    expect(usage.windows[0]).toMatchObject({
      label: "Weekly",
      kind: "weekly",
      model: null,
      usedPercent: 75,
      resetsAt: reset,
    });
    expect(usage.windows[1]).toMatchObject({
      label: "5-hour",
      kind: "five-hour",
      model: null,
      usedPercent: 10,
    });
    expect(calls.every((call) => call.startsWith("127.0.0.1"))).toBe(true);
  });

  it("drops a cached success when the BB agy process is gone and does not read loopback again", async () => {
    let processes = rows();
    const posts: string[] = [];
    const quota = createAgyQuotaReader({
      platform: "darwin",
      selfPid: 2,
      now: () => 2_000,
      agyInstalled: async () => true,
      listProcesses: async () => processes,
      listListeners: async () => [{ pid: 30, host: "127.0.0.1", port: 9 }],
      post: async (input) => {
        posts.push(input.path);
        const body = input.path.endsWith("GetUserStatus") ? status() : summary();
        return { status: 200, body: JSON.stringify(body) };
      },
    });
    expect((await quota.read()).status).toBe("ok");
    const reads = posts.length;
    processes = processes.filter((row) => row.pid !== 30);
    await expect(quota.read()).resolves.toMatchObject({
      status: "error",
      message: NO_SOURCE_MESSAGE,
    });
    expect(posts.length).toBe(reads);
  });

  it("does not keep a cached success after the process set changes", async () => {
    let processes = rows(30);
    const posts: string[] = [];
    const quota = createAgyQuotaReader({
      platform: "darwin",
      selfPid: 2,
      now: () => 5_000,
      agyInstalled: async () => true,
      listProcesses: async () => processes,
      listListeners: async (pids) => pids.map((pid) => ({ pid, host: "127.0.0.1", port: 9 })),
      post: async (input) => {
        posts.push(input.path);
        const email = processes.some((row) => row.pid === 31) ? "other@example.com" : "person@example.com";
        const body = input.path.endsWith("GetUserStatus") ? status(email) : summary(0.5);
        return { status: 200, body: JSON.stringify(body) };
      },
    });
    expect((await quota.read()).accountEmail).toBe("person@example.com");
    const afterFirst = posts.length;
    expect((await quota.read()).accountEmail).toBe("person@example.com");
    expect(posts.length).toBe(afterFirst);
    processes = rows(31);
    expect((await quota.read()).accountEmail).toBe("other@example.com");
    expect(posts.length).toBeGreaterThan(afterFirst);
  });

  it("errors when one of two BB accounts cannot be attributed", async () => {
    const { quota } = reader({
      processes: [
        ...rows(30),
        { pid: 31, ppid: 2, argv: ["/Users/me/.local/bin/agy", "acp"] },
      ],
      listeners: [
        { pid: 30, host: "127.0.0.1", port: 9 },
        { pid: 31, host: "127.0.0.1", port: 10 },
      ],
      post: async (input) => {
        if (input.port === 10) return { status: 500, body: "no" };
        const body = input.path.endsWith("GetUserStatus") ? status() : summary();
        return { status: 200, body: JSON.stringify(body) };
      },
    });
    await expect(quota.read()).resolves.toMatchObject({
      status: "error",
      message: SEVERAL_ACCOUNTS_MESSAGE,
    });
  });

  it("reports an unparseable quota body as an error instead of zero percent", async () => {
    const { quota } = reader({
      post: async (input) => {
        if (input.path.endsWith("GetUserStatus")) {
          return { status: 200, body: JSON.stringify(status()) };
        }
        return {
          status: 200,
          body: JSON.stringify({
            groups: [{ buckets: [{ bucketId: "gemini-weekly", remainingFraction: "invalid" }] }],
          }),
        };
      },
    });
    const usage = await quota.read();
    expect(usage.status).toBe("error");
    if (usage.status === "error") expect(usage.message).toBe(BAD_JSON_MESSAGE);
    expect(JSON.stringify(usage)).not.toContain("usedPercent");
  });

});

describe("defaultPost", () => {
  it("stops a response that trickles past the deadline", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.write("{");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const started = Date.now();
    await expect(
      defaultPost({
        host: "127.0.0.1",
        port: address.port,
        path: "/quota",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
    ).rejects.toMatchObject({ kind: "timeout" });
    expect(Date.now() - started).toBeLessThan(4_500);
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });
});
