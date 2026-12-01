import { execHostFile } from "@bb/process-utils";
import type { ProviderUsageResult } from "@bb/provider-bridge-protocol";
import { providerUsageResultSchema } from "@bb/provider-bridge-protocol";
import { resolveExecutablePath } from "@bb/provider-bridge-protocol/bridge-kit";
import { access, constants, readdir, readFile, readlink } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { z } from "zod";

export const QUOTA_SUMMARY_PATH =
  "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary";
export const USER_STATUS_PATH =
  "/exa.language_server_pb.LanguageServerService/GetUserStatus";

export const NO_SOURCE_MESSAGE =
  "Antigravity usage appears while a Google Antigravity thread is running in bb.";
export const PROCESS_LIST_FAILED_MESSAGE =
  "Antigravity usage could not be read because the process list failed.";
export const LISTENER_LIST_FAILED_MESSAGE =
  "Antigravity usage could not be read because the listener list failed.";
export const DAEMON_NOT_FOUND_MESSAGE =
  "Antigravity usage could not be read because the BB host process was not found.";
export const NO_LOOPBACK_MESSAGE =
  "Antigravity usage could not be read because agy is not listening on loopback.";
export const SEVERAL_ACCOUNTS_MESSAGE =
  "Several Antigravity accounts are running; usage can't be attributed.";
export const UNSUPPORTED_PLATFORM_MESSAGE =
  "Antigravity usage is not supported on this platform.";
export const TIMEOUT_MESSAGE = "Antigravity usage timed out waiting for agy.";
export const OVERSIZE_MESSAGE = "Antigravity usage response was too large.";
export const BAD_JSON_MESSAGE = "Antigravity usage response could not be parsed.";
export const NO_QUOTA_MESSAGE =
  "Antigravity usage could not be read because agy did not report its quota.";
export const NO_USAGE_YET_NOTICE =
  "Antigravity has no usage data for this window yet; it appears after your first Antigravity turn.";

const CACHE_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 3000;
const READ_BUDGET_MS = 8_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const SESSION_WINDOW_MINUTES = 300;
const WEEKLY_WINDOW_MINUTES = 10_080;
const DAILY_WINDOW_MINUTES = 1_440;
const DAEMON_MARKER = "bb-app/host-daemon";

const GROUP_LABELS: Readonly<Record<string, string>> = {
  gemini: "Gemini",
  "3p": "Claude/GPT",
};
const WINDOW_MINUTES: Readonly<Record<string, number>> = {
  "5h": SESSION_WINDOW_MINUTES,
  weekly: WEEKLY_WINDOW_MINUTES,
  daily: DAILY_WINDOW_MINUTES,
};
const CANONICAL_BUCKET_ORDER: Readonly<Record<string, number>> = {
  "gemini-5h": 0,
  "gemini-weekly": 1,
  "3p-5h": 2,
  "3p-weekly": 3,
};

const bucketSchema = z
  .object({
    bucketId: z.string().optional(),
    id: z.string().optional(),
    remainingFraction: z.number().finite().optional(),
    resetTime: z.string().optional(),
    disabled: z.boolean().optional(),
    window: z.string().optional(),
  })
  .strip();
const groupSchema = z
  .object({
    displayName: z.string().optional(),
    buckets: z.array(z.unknown()).optional(),
  })
  .strip();
const summarySchema = z
  .object({
    groups: z.array(z.unknown()).optional(),
    response: z
      .object({
        groups: z.array(z.unknown()).optional(),
      })
      .strip()
      .optional(),
  })
  .strip();
const modelConfigSchema = z
  .object({
    label: z.string(),
    quotaInfo: z
      .object({
        remainingFraction: z.number().finite().optional(),
        resetTime: z.string().optional(),
      })
      .strip(),
  })
  .strip();
const userStatusSchema = z
  .object({
    userStatus: z
      .object({
        email: z.string().optional(),
        planStatus: z
          .object({
            planInfo: z
              .object({
                planName: z.string().optional(),
              })
              .strip()
              .optional(),
          })
          .strip()
          .optional(),
        cascadeModelConfigData: z
          .object({
            clientModelConfigs: z.array(z.unknown()).optional(),
          })
          .strip()
          .optional(),
      })
      .strip()
      .optional(),
  })
  .strip();

export type ProcessRow = {
  pid: number;
  ppid: number;
  argv: readonly string[];
};

export type Listener = {
  pid: number;
  host: string;
  port: number;
};

export type UsageWindow = {
  label: string;
  kind: "five-hour" | "weekly" | "daily" | "custom";
  model: string | null;
  usedPercent: number;
  resetsAt: string | null;
};

export type ProviderUsage =
  | {
      status: "ok";
      accountEmail: string | null;
      planLabel: string | null;
      windows: UsageWindow[];
      notice?: string;
    }
  | { status: "not_installed"; accountEmail: null; planLabel: null }
  | { status: "error"; message: string; accountEmail: null; planLabel: null };

export class QuotaRequestError extends Error {
  readonly kind: "timeout" | "oversize" | "bad-json" | "http" | "network";
  readonly status: number | undefined;
  readonly body: string;

  constructor(
    kind: "timeout" | "oversize" | "bad-json" | "http" | "network",
    status?: number,
    body = "",
  ) {
    super(kind);
    this.name = "QuotaRequestError";
    this.kind = kind;
    this.status = status;
    this.body = body;
  }
}

export type QuotaPost = (request: {
  host: string;
  port: number;
  path: string;
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}) => Promise<{ status: number; body: string }>;

export type ExecFile = (
  file: string,
  args: readonly string[],
) => Promise<{ stdout: string }>;

export type AgyQuotaDependencies = {
  platform?: NodeJS.Platform;
  selfPid?: number;
  now?: () => number;
  agyInstalled?: () => Promise<boolean>;
  listProcesses?: () => Promise<readonly ProcessRow[]>;
  listListeners?: (pids: readonly number[]) => Promise<readonly Listener[]>;
  execFile?: ExecFile;
  post?: QuotaPost;
};

type Bucket = {
  id: string;
  order: number;
  label: string;
  model: string;
  kind: UsageWindow["kind"];
  windowMinutes: number;
  usedPercent: number;
  resetsAt: string | null;
};

type Account = { email: string | null; planLabel: string | null };

type PortReading = {
  buckets: Bucket[];
  noUsageYet: boolean;
  account: Account;
};

const JSON_HEADERS = { "Content-Type": "application/json" };

function errorUsage(message: string): ProviderUsage {
  return { status: "error", message, accountEmail: null, planLabel: null };
}

function titleCase(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

function basename(argv0: string): string {
  const normalized = argv0.replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  return (slash >= 0 ? normalized.slice(slash + 1) : normalized).toLowerCase();
}

export function isAgyArgv(argv: readonly string[]): boolean {
  return (
    (basename(argv[0] ?? "") === "agy" || basename(argv[0] ?? "") === "agy.exe") &&
    argv[1] === "acp"
  );
}

export function isBbDaemon(row: ProcessRow, platform: NodeJS.Platform): boolean {
  if (row.argv.some((arg) => arg.includes(DAEMON_MARKER))) return true;
  if (platform === "linux") {
    const base = basename(row.argv[0] ?? "");
    return base === "host-daemon" || base === "bb-host-daemon";
  }
  return false;
}

function descendsFrom(
  pid: number,
  ancestor: number,
  byPid: ReadonlyMap<number, ProcessRow>,
): boolean {
  const seen = new Set<number>();
  let current = byPid.get(pid)?.ppid;
  while (current !== undefined && current > 0 && !seen.has(current)) {
    if (current === ancestor) return true;
    seen.add(current);
    current = byPid.get(current)?.ppid;
  }
  return false;
}

export function outermostDaemonPid(
  rows: readonly ProcessRow[],
  selfPid: number,
  platform: NodeJS.Platform,
): number | null {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const seen = new Set<number>();
  let current: number | undefined = selfPid;
  let found: number | null = null;
  while (current !== undefined && current > 0 && !seen.has(current)) {
    seen.add(current);
    const row = byPid.get(current);
    if (row === undefined) break;
    if (isBbDaemon(row, platform)) found = row.pid;
    if (row.ppid === row.pid) break;
    current = row.ppid;
  }
  return found;
}

export function selectBbAgyProcesses(
  rows: readonly ProcessRow[],
  selfPid: number,
  platform: NodeJS.Platform,
): { daemonPid: number | null; processes: ProcessRow[] } {
  const daemonPid = outermostDaemonPid(rows, selfPid, platform);
  if (daemonPid === null) return { daemonPid: null, processes: [] };
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const processes = rows.filter(
    (row) =>
      row.pid !== daemonPid &&
      isAgyArgv(row.argv) &&
      descendsFrom(row.pid, daemonPid, byPid),
  );
  return { daemonPid, processes };
}

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

export function contactHost(host: string): string | null {
  if (host === "127.0.0.1" || host === "localhost") return "127.0.0.1";
  if (host === "::1" || host === "[::1]") return "::1";
  return null;
}

export function parsePs(stdout: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*\S)\s*$/.exec(line);
    if (match === null) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      argv: tokenizeCommand(match[3] ?? ""),
    });
  }
  return rows;
}

function tokenizeCommand(command: string): string[] {
  const argv: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|\S+/g;
  for (const match of command.matchAll(pattern)) {
    argv.push(match[1] ?? match[2] ?? match[0]);
  }
  return argv;
}

export function parseLsof(stdout: string): Listener[] {
  const listeners: Listener[] = [];
  let pid: number | null = null;
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("p")) {
      const parsed = Number(line.slice(1));
      pid = Number.isInteger(parsed) ? parsed : null;
      continue;
    }
    if (pid === null || !line.startsWith("n")) continue;
    const address = parseLsofAddress(line.slice(1));
    if (address !== null) listeners.push({ pid, ...address });
  }
  return listeners;
}

function parseLsofAddress(name: string): { host: string; port: number } | null {
  const ipv6 = /^\[(.+)\]:(\d+)$/.exec(name);
  if (ipv6 !== null) {
    const port = Number(ipv6[2]);
    return Number.isInteger(port) ? { host: ipv6[1] ?? "", port } : null;
  }
  const ipv4 = /^([^:]+):(\d+)$/.exec(name);
  if (ipv4 === null) return null;
  const port = Number(ipv4[2]);
  return Number.isInteger(port) ? { host: ipv4[1] ?? "", port } : null;
}

function describeBucket(
  id: string,
  explicitWindow: string | undefined,
): { label: string; model: string; kind: UsageWindow["kind"]; windowMinutes: number; order: number } {
  const dash = id.lastIndexOf("-");
  const group = dash > 0 ? id.slice(0, dash) : id;
  const suffix = dash > 0 ? id.slice(dash + 1) : "";
  const windowKey = (explicitWindow?.trim() || suffix).toLowerCase();
  const model = GROUP_LABELS[group] ?? titleCase(group.replace(/[-_]+/g, " "));
  const windowMinutes = WINDOW_MINUTES[windowKey] ?? 0;
  const kind: UsageWindow["kind"] =
    windowMinutes === SESSION_WINDOW_MINUTES
      ? "five-hour"
      : windowMinutes === WEEKLY_WINDOW_MINUTES
        ? "weekly"
        : windowMinutes === DAILY_WINDOW_MINUTES
          ? "daily"
          : "custom";
  const windowLabel = windowKey === "5h" ? "5h" : windowKey;
  return {
    label: windowLabel ? `${model} ${windowLabel}` : model,
    model,
    kind,
    windowMinutes,
    order: CANONICAL_BUCKET_ORDER[id] ?? 100,
  };
}

function isoReset(value: string | undefined): string | null {
  if (value === undefined || value.trim() === "") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function usedPercent(fraction: number): number {
  return Math.min(100, Math.max(0, Math.round((1 - fraction) * 100)));
}

function fractionOf(remaining: number | undefined, resetTime: string | undefined): number | null {
  if (typeof remaining === "number" && Number.isFinite(remaining)) return remaining;
  if (remaining === undefined && typeof resetTime === "string" && resetTime.trim() !== "") return 0;
  return null;
}

function emailOf(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) ? trimmed : null;
}

export function parseQuotaSummary(payload: unknown): { buckets: Bucket[]; noUsageYet: boolean } | null {
  const parsed = summarySchema.safeParse(payload);
  if (!parsed.success) return null;
  const groups = parsed.data.response?.groups ?? parsed.data.groups;
  if (!Array.isArray(groups)) return null;
  if (groups.length === 0) return { buckets: [], noUsageYet: true };
  const buckets: Bucket[] = [];
  let sawRawBucket = false;
  let malformed = false;
  for (const group of groups) {
    const parsedGroup = groupSchema.safeParse(group);
    if (!parsedGroup.success || !Array.isArray(parsedGroup.data.buckets)) {
      malformed = true;
      continue;
    }
    if (parsedGroup.data.buckets.length === 0) continue;
    for (const raw of parsedGroup.data.buckets) {
      sawRawBucket = true;
      const parsedBucket = bucketSchema.safeParse(raw);
      if (!parsedBucket.success) {
        malformed = true;
        continue;
      }
      if (parsedBucket.data.disabled === true) continue;
      const id = parsedBucket.data.bucketId?.trim() || parsedBucket.data.id?.trim() || "";
      if (id === "") {
        malformed = true;
        continue;
      }
      const fraction = fractionOf(parsedBucket.data.remainingFraction, parsedBucket.data.resetTime);
      if (fraction === null) {
        malformed = true;
        continue;
      }
      const described = describeBucket(id, parsedBucket.data.window);
      buckets.push({
        id,
        order: described.order,
        label: described.label,
        model: described.model,
        kind: described.kind,
        windowMinutes: described.windowMinutes,
        usedPercent: usedPercent(fraction),
        resetsAt: isoReset(parsedBucket.data.resetTime),
      });
    }
  }
  if (buckets.length === 0 && sawRawBucket && malformed) return null;
  buckets.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  return { buckets, noUsageYet: buckets.length === 0 };
}

function modelFamily(label: string): string {
  return label.replace(/\s*\((?:minimal|low|medium|high|xhigh|max)\)\s*$/i, "").trim() || label;
}

export function parseUserStatus(payload: unknown): (Account & { buckets: Bucket[]; parsed: boolean }) | null {
  const parsed = userStatusSchema.safeParse(payload);
  if (!parsed.success || parsed.data.userStatus === undefined) return null;
  const user = parsed.data.userStatus;
  const configs = user.cascadeModelConfigData?.clientModelConfigs;
  const families = new Map<string, Bucket>();
  if (Array.isArray(configs)) {
    for (const config of configs) {
      const model = modelConfigSchema.safeParse(config);
      if (!model.success) continue;
      const fraction = fractionOf(model.data.quotaInfo.remainingFraction, model.data.quotaInfo.resetTime);
      if (fraction === null) continue;
      const family = modelFamily(model.data.label);
      const percent = usedPercent(fraction);
      const existing = families.get(family);
      if (existing !== undefined && existing.usedPercent >= percent) continue;
      families.set(family, {
        id: family,
        order: 100,
        label: family,
        model: family,
        kind: "custom",
        windowMinutes: 0,
        usedPercent: percent,
        resetsAt: isoReset(model.data.quotaInfo.resetTime),
      });
    }
  }
  const plan = user.planStatus?.planInfo?.planName?.trim() ?? "";
  return {
    email: emailOf(user.email),
    planLabel: plan === "" ? null : plan,
    buckets: [...families.values()],
    parsed: true,
  };
}

function tightest(buckets: readonly Bucket[]): Bucket | undefined {
  return buckets.reduce<Bucket | undefined>(
    (best, bucket) => (best === undefined || bucket.usedPercent > best.usedPercent ? bucket : best),
    undefined,
  );
}

export function windowsFromBuckets(buckets: readonly Bucket[], noUsageYet: boolean): {
  windows: UsageWindow[];
  notice?: string;
} {
  if (noUsageYet) {
    return {
      notice: NO_USAGE_YET_NOTICE,
      windows: [
        { label: "Weekly", kind: "weekly", model: null, usedPercent: 0, resetsAt: null },
        { label: "5-hour", kind: "five-hour", model: null, usedPercent: 0, resetsAt: null },
      ],
    };
  }
  const headline: UsageWindow[] = [];
  const weekly = tightest(buckets.filter((bucket) => bucket.windowMinutes === WEEKLY_WINDOW_MINUTES));
  const session = tightest(buckets.filter((bucket) => bucket.windowMinutes === SESSION_WINDOW_MINUTES));
  if (weekly !== undefined) {
    headline.push({
      label: "Weekly",
      kind: "weekly",
      model: null,
      usedPercent: weekly.usedPercent,
      resetsAt: weekly.resetsAt,
    });
  }
  if (session !== undefined) {
    headline.push({
      label: "5-hour",
      kind: "five-hour",
      model: null,
      usedPercent: session.usedPercent,
      resetsAt: session.resetsAt,
    });
  }
  const pools = buckets.map((bucket) => ({
    label: bucket.label,
    kind: bucket.kind,
    model: bucket.model,
    usedPercent: bucket.usedPercent,
    resetsAt: bucket.resetsAt,
  }));
  return { windows: [...headline, ...pools] };
}

export function refusalMessage(status: number, body: string): string {
  const snippet = body
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[A-Za-z0-9_-]{40,}/g, "[redacted]")
    .slice(0, 180);
  return snippet === ""
    ? `agy refused the quota request (HTTP ${status}).`
    : `agy refused the quota request (HTTP ${status}): ${snippet}`;
}

function failureMessage(error: QuotaRequestError): string {
  if (error.kind === "timeout") return TIMEOUT_MESSAGE;
  if (error.kind === "oversize") return OVERSIZE_MESSAGE;
  if (error.kind === "bad-json") return BAD_JSON_MESSAGE;
  if (error.kind === "http") return refusalMessage(error.status ?? 0, error.body);
  return NO_QUOTA_MESSAGE;
}

function failureRank(error: QuotaRequestError): number {
  if (error.kind === "http" && (error.status === 401 || error.status === 403 || /csrf/i.test(error.body))) {
    return 0;
  }
  if (error.kind === "http") return 1;
  if (error.kind === "bad-json") return 2;
  if (error.kind === "oversize") return 3;
  if (error.kind === "timeout") return 4;
  return 5;
}

async function defaultAgyInstalled(): Promise<boolean> {
  const fileName = process.platform === "win32" ? "agy.exe" : "agy";
  const dirs = (process.env.PATH ?? "").split(path.delimiter);
  for (const dir of dirs) {
    if (dir === "") continue;
    try {
      await access(path.join(dir, fileName), constants.X_OK);
      return true;
    } catch {
    }
  }
  return false;
}

async function defaultExec(file: string, args: readonly string[]): Promise<{ stdout: string }> {
  if (file !== "ps" && file !== "lsof") {
    throw new Error(`refusing to run ${file}`);
  }
  const { stdout } = await execHostFile(file, [...args], {
    timeout: REQUEST_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    encoding: "utf8",
    env: { PATH: "/bin:/usr/bin:/usr/sbin:/sbin" },
  });
  return { stdout: String(stdout) };
}

async function defaultListProcesses(exec: ExecFile, platform: NodeJS.Platform): Promise<ProcessRow[]> {
  if (platform === "linux") return readLinuxProc();
  const { stdout } = await exec("ps", ["-axo", "pid=,ppid=,command="]);
  return parsePs(stdout);
}

async function readLinuxProc(): Promise<ProcessRow[]> {
  const names = await readdir("/proc");
  const rows: ProcessRow[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const [stat, cmdline] = await Promise.all([
        readFile(`/proc/${pid}/stat`, "utf8"),
        readFile(`/proc/${pid}/cmdline`),
      ]);
      const marker = stat.lastIndexOf(")");
      const fields = stat.slice(marker + 2).split(" ");
      const ppid = Number(fields[1]);
      if (!Number.isInteger(ppid)) continue;
      const argv = cmdline
        .toString("utf8")
        .split("\0")
        .filter((arg) => arg !== "");
      rows.push({ pid, ppid, argv });
    } catch {
    }
  }
  return rows;
}

const TCP_LISTEN_STATE = "0A";

export type ProcListener = { inode: number; host: string; port: number };

export function parseProcNetTcp(text: string, ipv6: boolean): ProcListener[] {
  const listeners: ProcListener[] = [];
  for (const raw of text.split("\n").slice(1)) {
    const fields = raw.trim().split(/\s+/);
    if (fields.length < 10 || fields[3] !== TCP_LISTEN_STATE) continue;
    const local = fields[1] ?? "";
    const inode = Number(fields[9]);
    const address = decodeProcAddress(local, ipv6);
    if (address === null || !Number.isInteger(inode)) continue;
    listeners.push({ inode, host: address.host, port: address.port });
  }
  return listeners;
}

function decodeProcAddress(value: string, ipv6: boolean): { host: string; port: number } | null {
  const split = value.split(":");
  if (split.length !== 2) return null;
  const hex = split[0] ?? "";
  const port = Number.parseInt(split[1] ?? "", 16);
  if (!Number.isInteger(port)) return null;
  if (!ipv6) {
    if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
    const bytes = [0, 1, 2, 3].map((index) => Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16));
    return { host: `${bytes[3]}.${bytes[2]}.${bytes[1]}.${bytes[0]}`, port };
  }
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) return null;
  const groups: string[] = [];
  for (let index = 0; index < 4; index += 1) {
    const word = hex.slice(index * 8, index * 8 + 8);
    const reversed = word.match(/../g)?.reverse().join("") ?? "";
    groups.push(reversed.slice(0, 4), reversed.slice(4));
  }
  const host = groups
    .map((group) => group.replace(/^0+/, "") || "0")
    .join(":");
  return { host: host === "0:0:0:0:0:0:0:1" ? "::1" : host, port };
}

export async function linuxListenersForPids(pids: readonly number[]): Promise<Listener[]> {
  if (pids.length === 0) return [];
  const [tcp, tcp6] = await Promise.all([
    readFile("/proc/net/tcp", "utf8").catch(() => ""),
    readFile("/proc/net/tcp6", "utf8").catch(() => ""),
  ]);
  const byInode = new Map<number, { host: string; port: number }>();
  for (const listener of [
    ...parseProcNetTcp(tcp, false),
    ...parseProcNetTcp(tcp6, true),
  ]) {
    byInode.set(listener.inode, { host: listener.host, port: listener.port });
  }
  const listeners: Listener[] = [];
  for (const pid of pids) {
    let names: string[];
    try {
      names = await readdir(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const name of names) {
      let target: string;
      try {
        target = await readlink(`/proc/${pid}/fd/${name}`);
      } catch {
        continue;
      }
      const match = /^socket:\[(\d+)\]$/.exec(target);
      if (match === null) continue;
      const address = byInode.get(Number(match[1]));
      if (address !== undefined) listeners.push({ pid, ...address });
    }
  }
  return listeners;
}

async function defaultListListeners(
  exec: ExecFile,
  pids: readonly number[],
  platform: NodeJS.Platform,
): Promise<Listener[]> {
  if (pids.length === 0) return [];
  if (platform === "linux") return linuxListenersForPids(pids);
  const { stdout } = await exec("lsof", [
    "-nP",
    "-a",
    "-p",
    pids.join(","),
    "-iTCP",
    "-sTCP:LISTEN",
    "-Fpn",
  ]);
  return parseLsof(stdout);
}

export function defaultPost(input: {
  host: string;
  port: number;
  path: string;
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}): Promise<{ status: number; body: string }> {
  if (input.host !== "127.0.0.1" && input.host !== "::1") {
    return Promise.reject(new QuotaRequestError("network", undefined, "non-loopback host"));
  }
  const headerNames = Object.keys(input.headers).map((name) => name.toLowerCase());
  if (headerNames.some((name) => name !== "content-type")) {
    return Promise.reject(new QuotaRequestError("network", undefined, "unexpected header"));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error: QuotaRequestError) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const succeed = (value: { status: number; body: string }) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      req.destroy();
      finish(new QuotaRequestError("timeout"));
    };
    const settle = () => {
      if (deadline !== undefined) clearTimeout(deadline);
      input.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: QuotaRequestError) => {
      settle();
      finish(error);
    };
    const ok = (value: { status: number; body: string }) => {
      settle();
      succeed(value);
    };
    const req = httpRequest(
      {
        host: input.host,
        family: input.host === "::1" ? 6 : 4,
        port: input.port,
        path: input.path,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(input.body),
        },
        signal: input.signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            req.destroy();
            fail(new QuotaRequestError("oversize"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          ok({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", () => fail(new QuotaRequestError("network")));
      },
    );
    deadline = setTimeout(() => {
      req.destroy();
      fail(new QuotaRequestError("timeout"));
    }, REQUEST_TIMEOUT_MS);
    input.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (error: NodeJS.ErrnoException) => {
      if (error.name === "AbortError" || error.code === "ABORT_ERR") {
        fail(new QuotaRequestError("timeout"));
        return;
      }
      fail(new QuotaRequestError("network"));
    });
    req.end(input.body);
  });
}

async function postJson(
  post: QuotaPost,
  target: { host: string; port: number; path: string; signal?: AbortSignal },
): Promise<unknown> {
  let response: { status: number; body: string };
  try {
    response = await post({
      ...target,
      headers: JSON_HEADERS,
      body: "{}",
    });
  } catch (error) {
    if (error instanceof QuotaRequestError) throw error;
    throw new QuotaRequestError("network");
  }
  if (response.status !== 200) {
    throw new QuotaRequestError("http", response.status, response.body);
  }
  try {
    return JSON.parse(response.body) as unknown;
  } catch {
    throw new QuotaRequestError("bad-json");
  }
}

async function readPort(
  post: QuotaPost,
  listener: Listener,
  signal: AbortSignal | undefined,
): Promise<{ reading: PortReading | null; failure: QuotaRequestError | null; email: string | null }> {
  const host = contactHost(listener.host);
  if (host === null) {
    return { reading: null, failure: new QuotaRequestError("network"), email: null };
  }
  let summary: { buckets: Bucket[]; noUsageYet: boolean } | null = null;
  let summaryFailure: QuotaRequestError | null = null;
  try {
    summary = parseQuotaSummary(
      await postJson(post, { host, port: listener.port, path: QUOTA_SUMMARY_PATH, signal }),
    );
  } catch (error) {
    summaryFailure = error instanceof QuotaRequestError ? error : new QuotaRequestError("network");
  }
  let userFailure: QuotaRequestError | null = null;
  let user: ReturnType<typeof parseUserStatus> = null;
  try {
    user = parseUserStatus(
      await postJson(post, { host, port: listener.port, path: USER_STATUS_PATH, signal }),
    );
  } catch (error) {
    userFailure = error instanceof QuotaRequestError ? error : new QuotaRequestError("network");
  }
  if (summaryFailure !== null || userFailure !== null || user === null || summary === null) {
    const failure = [summaryFailure, userFailure]
      .filter((item): item is QuotaRequestError => item !== null)
      .sort((a, b) => failureRank(a) - failureRank(b))[0];
    return {
      reading: null,
      failure: failure ?? new QuotaRequestError("bad-json"),
      email: null,
    };
  }
  const account: Account = {
    email: user.email,
    planLabel: user.planLabel,
  };
  if (summary.noUsageYet && user.buckets.length > 0) {
    return {
      reading: { buckets: user.buckets, noUsageYet: false, account },
      failure: null,
      email: account.email,
    };
  }
  return {
    reading: { buckets: summary.buckets, noUsageYet: summary.noUsageYet, account },
    failure: null,
    email: account.email,
  };
}

function usageFromReading(reading: PortReading): ProviderUsage {
  const mapped = windowsFromBuckets(reading.buckets, reading.noUsageYet);
  return {
    status: "ok",
    accountEmail: reading.account.email,
    planLabel: reading.account.planLabel,
    windows: mapped.windows,
    ...(mapped.notice === undefined ? {} : { notice: mapped.notice }),
  };
}

function samePids(left: readonly number[], right: readonly number[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((pid, index) => pid === right[index]);
}

export function createAgyQuotaReader(deps: AgyQuotaDependencies = {}) {
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? Date.now;
  const exec = deps.execFile ?? defaultExec;
  const post = deps.post ?? defaultPost;
  let cache: { at: number; pids: number[]; usage: ProviderUsage } | null = null;
  let inflight: Promise<ProviderUsage> | null = null;

  const discover = async (): Promise<
    | { usage: ProviderUsage }
    | { pids: number[]; ports: Listener[] }
  > => {
    if (platform === "win32") return { usage: errorUsage(UNSUPPORTED_PLATFORM_MESSAGE) };
    const installed = await (deps.agyInstalled ?? defaultAgyInstalled)();
    if (!installed) {
      return { usage: { status: "not_installed", accountEmail: null, planLabel: null } };
    }
    let rows: readonly ProcessRow[];
    try {
      rows = deps.listProcesses
        ? await deps.listProcesses()
        : await defaultListProcesses(exec, platform);
    } catch {
      return { usage: errorUsage(PROCESS_LIST_FAILED_MESSAGE) };
    }
    const selfPid = deps.selfPid ?? process.pid;
    const selected = selectBbAgyProcesses(rows, selfPid, platform);
    if (selected.daemonPid === null) return { usage: errorUsage(DAEMON_NOT_FOUND_MESSAGE) };
    if (selected.processes.length === 0) return { usage: errorUsage(NO_SOURCE_MESSAGE) };
    const pids = selected.processes.map((row) => row.pid).sort((a, b) => a - b);
    let listeners: readonly Listener[];
    try {
      listeners = deps.listListeners
        ? await deps.listListeners(pids)
        : await defaultListListeners(exec, pids, platform);
    } catch {
      return { usage: errorUsage(LISTENER_LIST_FAILED_MESSAGE) };
    }
    const allowed = new Set(pids);
    const ports = listeners
      .filter((listener) => allowed.has(listener.pid) && isLoopbackHost(listener.host))
      .sort((a, b) => a.port - b.port || a.pid - b.pid);
    if (ports.length === 0) return { usage: errorUsage(NO_LOOPBACK_MESSAGE) };
    return { pids, ports };
  };

  const live = async (ports: readonly Listener[], signal: AbortSignal): Promise<ProviderUsage> => {
    const readings: PortReading[] = [];
    const failures: QuotaRequestError[] = [];
    for (const listener of ports) {
      if (signal.aborted) return errorUsage(TIMEOUT_MESSAGE);
      const outcome = await readPort(post, listener, signal);
      if (signal.aborted) return errorUsage(TIMEOUT_MESSAGE);
      if (outcome.reading !== null) readings.push(outcome.reading);
      else if (outcome.failure !== null) failures.push(outcome.failure);
    }
    if (failures.length > 0) {
      if (readings.length > 0) return errorUsage(SEVERAL_ACCOUNTS_MESSAGE);
      const failure = failures.sort((a, b) => failureRank(a) - failureRank(b))[0];
      return errorUsage(failure === undefined ? NO_QUOTA_MESSAGE : failureMessage(failure));
    }
    if (readings.length === 0) return errorUsage(NO_QUOTA_MESSAGE);
    const emails = new Set(readings.map((reading) => reading.account.email?.toLowerCase() ?? ""));
    if (readings.length > 1 && (emails.size > 1 || emails.has(""))) {
      return errorUsage(SEVERAL_ACCOUNTS_MESSAGE);
    }
    const reading = readings.reduce((best, candidate) =>
      candidate.buckets.length > best.buckets.length ? candidate : best,
    );
    return usageFromReading(reading);
  };

  return {
    async read(input: { signal?: AbortSignal } = {}): Promise<ProviderUsage> {
      const discovered = await discover();
      if ("usage" in discovered) {
        cache = null;
        return discovered.usage;
      }
      const at = now();
      if (
        cache?.usage.status === "ok" &&
        samePids(cache.pids, discovered.pids) &&
        at - cache.at < CACHE_MS
      ) {
        return cache.usage;
      }
      if (inflight !== null) return inflight;
      const budget = AbortSignal.timeout(READ_BUDGET_MS);
      const signal = input.signal === undefined ? budget : AbortSignal.any([input.signal, budget]);
      const pending = live(discovered.ports, signal)
        .then((usage) => {
          cache = usage.status === "ok" ? { at: now(), pids: discovered.pids, usage } : null;
          return usage;
        })
        .finally(() => {
          if (inflight === pending) inflight = null;
        });
      inflight = pending;
      return pending;
    },
  };
}

export function createDefaultAgyQuotaReader() {
  return createAgyQuotaReader();
}

const antigravityUsageReader = createDefaultAgyQuotaReader();

export async function readAntigravityProviderUsage(args: {
  command: string | null;
  env: NodeJS.ProcessEnv;
}): Promise<ProviderUsageResult> {
  if (
    args.command === null ||
    (await resolveExecutablePath(args.command, args.env)) === null
  ) {
    return { supported: true, usage: { status: "not_installed" } };
  }
  const parsed = providerUsageResultSchema.safeParse({
    supported: true,
    usage: await antigravityUsageReader.read(),
  });
  if (!parsed.success) {
    return {
      supported: true,
      usage: {
        status: "error",
        message: BAD_JSON_MESSAGE,
        accountEmail: null,
        planLabel: null,
      },
    };
  }
  return parsed.data;
}
