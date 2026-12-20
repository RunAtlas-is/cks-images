import { createHash } from "node:crypto";

// A pin token is a tag and a digest in one string, `v3.7.17@sha256:<64 hex>`.
export const PIN_TOKEN = /^v?\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/;
export const DIGEST = /^sha256:[0-9a-f]{64}$/;
export const SEVERITIES = ["critical", "high", "medium", "low", "unrated"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const APP_LOGIN = "atlas-cloud-agent[bot]";
export const BRANCH_PREFIX = "security/image-";
export const LABEL = "security";

export interface Version {
  major: number;
  minor: number;
  patch: number;
  pre: string;
}

export function parseVersion(text: string): Version | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text.trim());
  if (!match) {
    return null;
  }
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre: match[4] ?? "" };
}

function comparePre(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  if (!a) {
    return 1;
  }
  if (!b) {
    return -1;
  }
  const left = a.split(".");
  const right = b.split(".");
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const x = left[index];
    const y = right[index];
    if (x === undefined) {
      return -1;
    }
    if (y === undefined) {
      return 1;
    }
    const xNumber = /^\d+$/.test(x);
    const yNumber = /^\d+$/.test(y);
    if (xNumber && yNumber) {
      const difference = Number(x) - Number(y);
      if (difference !== 0) {
        return Math.sign(difference);
      }
    } else if (xNumber !== yNumber) {
      return xNumber ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

export function compareVersions(a: Version, b: Version): number {
  return (
    Math.sign(a.major - b.major) ||
    Math.sign(a.minor - b.minor) ||
    Math.sign(a.patch - b.patch) ||
    comparePre(a.pre, b.pre)
  );
}

export function formatVersion(version: Version, withV: boolean): string {
  return `${withV ? "v" : ""}${version.major}.${version.minor}.${version.patch}`;
}

type Operator = ">=" | ">" | "<=" | "<" | "=";
export interface Constraint {
  operator: Operator;
  version: Version;
}

// GitHub advisory ranges are comma-separated conjunctions such as
// `>= v3.7.14, <= v3.7.16`. Anything else does not parse, and an entry
// whose range does not parse never counts.
export function parseRange(text: string): Constraint[] | null {
  const parts = text.split(",").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) {
    return null;
  }
  const constraints: Constraint[] = [];
  for (const part of parts) {
    const match = /^(>=|<=|>|<|=)?\s*(\S+)$/.exec(part);
    const version = match ? parseVersion(match[2]) : null;
    if (!match || !version) {
      return null;
    }
    constraints.push({ operator: (match[1] ?? "=") as Operator, version });
  }
  return constraints;
}

export function rangeContains(range: Constraint[], version: Version): boolean {
  return range.every(({ operator, version: bound }) => {
    const order = compareVersions(version, bound);
    switch (operator) {
      case ">=":
        return order >= 0;
      case ">":
        return order > 0;
      case "<=":
        return order <= 0;
      case "<":
        return order < 0;
      case "=":
        return order === 0;
    }
  });
}

export function parsePatched(text: string): Version[] {
  return text
    .split(",")
    .map((part) => parseVersion(part.trim()))
    .filter((version): version is Version => version !== null && version.pre === "");
}

export interface ImageName {
  // Registry host the API is served from; Docker Hub is registry-1.docker.io.
  host: string;
  path: string;
  // Display form, `docker.io/library/traefik` for Docker Hub.
  name: string;
}

const DOCKER_HUB_HOSTS = new Set(["docker.io", "index.docker.io", "registry-1.docker.io", "registry.hub.docker.com"]);

function looksLikeHost(segment: string): boolean {
  return segment.includes(".") || segment.includes(":") || segment === "localhost";
}

export function canonicalImage(registry: string | undefined, repository: string): ImageName | null {
  let host = registry?.trim().toLowerCase() ?? "";
  let path = repository.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
  const segments = path.split("/");
  if (!host && segments.length > 1 && looksLikeHost(segments[0])) {
    host = segments[0];
    path = segments.slice(1).join("/");
  }
  if (!host) {
    host = "docker.io";
  }
  if (!/^[a-z0-9.-]+(?::\d+)?$/.test(host) || !/^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/.test(path)) {
    return null;
  }
  if (DOCKER_HUB_HOSTS.has(host)) {
    if (!path.includes("/")) {
      path = `library/${path}`;
    }
    return { host: "registry-1.docker.io", path, name: `docker.io/${path}` };
  }
  return { host, path, name: `${host}/${path}` };
}

export interface Pin {
  path: string;
  line: number;
  image: ImageName;
  tag: string;
  digest: string;
  token: string;
}

export interface Unreadable {
  path: string;
  line: number;
  reason: string;
}

const MAPPING_TAG = /^(\s*)tag:\s*["']?(v?\d+\.\d+\.\d+)@(sha256:[0-9a-f]{64})["']?\s*(?:#.*)?$/;
const MAPPING_KEY = /^(\s*)(repository|registry):\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/;
const REFERENCE =
  /(?:^|[\s"'=[,(])((?:[a-z0-9][a-z0-9.-]*(?::\d+)?\/)?[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*):(v?\d+\.\d+\.\d+)@(sha256:[0-9a-f]{64})(?![0-9a-f])/g;

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

// The keys beside a `tag:` line in the same YAML mapping: the contiguous
// block of lines indented at least as deep, reading keys at the same depth.
function siblingKeys(lines: string[], index: number, indent: number): Map<string, string> {
  const keys = new Map<string, string>();
  const visit = (cursor: number) => {
    const line = lines[cursor];
    if (/^(?:---|\.\.\.)(?:\s|$)/.test(line)) {
      return false;
    }
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      return true;
    }
    if (indentOf(line) < indent) {
      return false;
    }
    const match = MAPPING_KEY.exec(line);
    if (match && match[1].length === indent && !keys.has(match[2])) {
      keys.set(match[2], match[3]);
    }
    return true;
  };
  for (let cursor = index - 1; cursor >= 0 && visit(cursor); cursor--) {}
  for (let cursor = index + 1; cursor < lines.length && visit(cursor); cursor++) {}
  return keys;
}

export function findPins(path: string, text: string): { pins: Pin[]; unreadable: Unreadable[] } {
  const pins: Pin[] = [];
  const unreadable: Unreadable[] = [];
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const mapping = MAPPING_TAG.exec(line);
    if (mapping) {
      const keys = siblingKeys(lines, index, mapping[1].length);
      const repository = keys.get("repository");
      const image = repository ? canonicalImage(keys.get("registry"), repository) : null;
      if (!image) {
        unreadable.push({ path, line: index + 1, reason: repository ? "repository is not an image name" : "tag has no repository beside it" });
        return;
      }
      pins.push({ path, line: index + 1, image, tag: mapping[2], digest: mapping[3], token: `${mapping[2]}@${mapping[3]}` });
      return;
    }
    if (line.trimStart().startsWith("#")) {
      return;
    }
    for (const match of line.matchAll(REFERENCE)) {
      const image = canonicalImage(undefined, match[1]);
      if (!image) {
        unreadable.push({ path, line: index + 1, reason: "reference is not an image name" });
        continue;
      }
      pins.push({ path, line: index + 1, image, tag: match[2], digest: match[3], token: `${match[2]}@${match[3]}` });
    }
  });
  return { pins, unreadable };
}

export function isScannedPath(path: string): boolean {
  if (path.startsWith(".github/")) {
    return false;
  }
  const base = path.split("/").at(-1) ?? "";
  return /\.(ya?ml|tf)$/i.test(base) || /^Dockerfile(\..+)?$/.test(base) || /\.Dockerfile$/.test(base);
}

export function splitList(text: string): string[] {
  return text.split(/[\s,|]+/).map((item) => item.trim()).filter(Boolean);
}

// A glob as a matcher of whole paths: "**/" is any number of leading
// directories, "**" anything, "*" anything within one segment, "?" one
// character of a segment, and every other character itself. It matches by
// walking the glob, so no part of it is read as a regular expression.
export function globMatcher(glob: string): { test(path: string): boolean } {
  return {
    test(path: string): boolean {
      const seen = new Map<number, boolean>();
      const match = (g: number, p: number): boolean => {
        const key = g * (path.length + 1) + p;
        const known = seen.get(key);
        if (known !== undefined) return known;
        let result: boolean;
        if (g === glob.length) {
          result = p === path.length;
        } else if (glob.startsWith("**/", g)) {
          result = match(g + 3, p);
          for (let at = path.indexOf("/", p); !result && at >= 0; at = path.indexOf("/", at + 1)) result = match(g + 3, at + 1);
        } else if (glob.startsWith("**", g)) {
          result = false;
          for (let at = p; !result && at <= path.length; at++) result = match(g + 2, at);
        } else if (glob[g] === "*") {
          // Any run of characters up to the end of the segment.
          const slash = path.indexOf("/", p);
          const end = slash < 0 ? path.length : slash;
          result = false;
          for (let at = p; !result && at <= end; at++) result = match(g + 1, at);
        } else if (glob[g] === "?") {
          result = p < path.length && path[p] !== "/" && match(g + 1, p + 1);
        } else {
          result = p < path.length && path[p] === glob[g] && match(g + 1, p + 1);
        }
        seen.set(key, result);
        return result;
      };
      return match(0, 0);
    },
  };
}

export function excludedBy(patterns: string[]): (path: string) => boolean {
  const expressions = patterns.map(globMatcher);
  return (path) => path.startsWith(".github/") || expressions.some((expression) => expression.test(path));
}

// An ignore entry names a whole segment of the image path, so `postgres`
// matches `library/postgres` and not `cloudnative-pg/postgresql`.
export function isIgnored(image: ImageName, ignore: string[]): boolean {
  const segments = image.path.split("/");
  return ignore.some((entry) => segments.includes(entry.toLowerCase()));
}

export function parseImageSources(text: string): Map<string, string> {
  const sources = new Map<string, string>();
  for (const item of splitList(text)) {
    const [image, repository] = item.split("=", 2);
    const name = image ? canonicalImage(undefined, image) : null;
    if (!name || !repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
      throw new Error(`image-sources entry is not image=owner/repo: ${item}`);
    }
    sources.set(name.name, repository.toLowerCase());
  }
  return sources;
}

export function sourceRepository(label: string | undefined | null): string | null {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(label ?? "");
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}

// The OCI source label is set by whoever built the image, so it alone does
// not tie an image to a project. A ghcr.io namespace is the GitHub account
// that owns it; any other image needs the caller's reviewed image-sources
// entry to name the same repository.
export function associationConfirmed(image: ImageName, source: string, sources: Map<string, string>): boolean {
  const mapped = sources.get(image.name);
  if (mapped !== undefined) {
    return mapped === source;
  }
  if (image.host === "ghcr.io") {
    return image.path.split("/")[0] === source.split("/")[0];
  }
  return false;
}

export function slugFor(image: ImageName): string {
  return image.path.replace(/^library\//, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export interface Triple {
  path: string;
  old: string;
  new: string;
}

export function applyTriples(text: string, triples: Triple[]): string {
  return triples.reduce((current, triple) => current.split(triple.old).join(triple.new), text);
}

// A file the caller's regenerate command rewrote after the pin edits, with
// its whole new content.
export interface PlannedFile {
  path: string;
  content: string;
}

export const SAFE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._/-]+$/;

// A regenerated file may be written only when its path is safe, lies outside
// `.git/` and `.github/`, and matches one of the caller's allowed-paths globs.
export function allowedBy(patterns: string[]): (path: string) => boolean {
  const expressions = patterns.map(globMatcher);
  return (path) =>
    SAFE_PATH.test(path) && !/^\.git(?:hub)?\//.test(path) && expressions.some((expression) => expression.test(path));
}

export interface StatusEntry {
  code: string;
  path: string;
}

// `git status --porcelain=v1 -z`: "XY path\0", with a second path field after
// a rename or copy.
export function parseStatus(output: string): StatusEntry[] {
  const entries: StatusEntry[] = [];
  const fields = output.split("\0");
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index];
    if (field === "") {
      continue;
    }
    const code = field.slice(0, 2);
    entries.push({ code, path: field.slice(3) });
    if (/[RC]/.test(code)) {
      index++;
    }
  }
  return entries;
}

export function pinHash(triples: Triple[]): string {
  const lines = triples.map((triple) => `${triple.path}\u0000${triple.old}\u0000${triple.new}`).sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 8);
}

export function setHash(items: string[]): string {
  return createHash("sha256").update([...new Set(items)].sort().join("\n")).digest("hex").slice(0, 12);
}

export function branchName(slug: string, target: string, hash: string): string {
  return `${BRANCH_PREFIX}${slug}-${target}-${hash}`;
}

export function severityRank(severity: Severity): number {
  return SEVERITIES.length - SEVERITIES.indexOf(severity);
}

export function normaliseSeverity(value: unknown): Severity {
  const text = String(value ?? "").toLowerCase();
  if (text === "moderate") {
    return "medium";
  }
  return (SEVERITIES as readonly string[]).includes(text) ? (text as Severity) : "unrated";
}

// Slack's three control characters as its entities, in one pass.
const SLACK_ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
export function escapeSlack(value: string): string {
  return value.replace(/[&<>]/g, (character) => SLACK_ENTITIES[character]);
}

export class RateLimited extends Error {
  constructor(readonly host: string) {
    super(`rate limited by ${host}`);
  }
}

export class DeadlineReached extends Error {
  constructor() {
    super("run deadline reached");
  }
}

export interface HttpDependencies {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  now: () => number;
}

export const realHttp: HttpDependencies = {
  fetch: (input, init) => fetch(input, init),
  sleep: (milliseconds, signal) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new DeadlineReached());
        return;
      }
      const timer = setTimeout(resolve, milliseconds);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DeadlineReached());
      }, { once: true });
    }),
  now: () => Date.now(),
};

export interface RequestOptions extends RequestInit {
  retryServerErrors?: boolean;
  // Hosts a redirect may lead to; the Authorization header is dropped on
  // any redirect to another host.
  redirectHosts?: (host: string) => boolean;
}

// Every request and every backoff sleep is bounded by one deadline signal.
// A rate limit stops calls to that host for the rest of the run.
export class HttpClient {
  readonly stoppedHosts = new Set<string>();
  readonly errors: string[] = [];
  private active = 0;
  private waiting: Array<() => void> = [];

  constructor(
    private readonly dependencies: HttpDependencies,
    private readonly deadline: AbortSignal,
    private readonly deadlineAt: number,
    private readonly maxConcurrent = 4,
    private readonly requestTimeoutMs = 20_000,
  ) {}

  // A released slot passes straight to the next waiter, and a waiter leaves
  // the queue when the deadline fires.
  private async acquire(): Promise<void> {
    if (this.deadline.aborted) {
      throw new DeadlineReached();
    }
    if (this.active < this.maxConcurrent) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const abandon = () => {
        this.waiting = this.waiting.filter((waiter) => waiter !== wake);
        reject(new DeadlineReached());
      };
      const wake = () => {
        this.deadline.removeEventListener("abort", abandon);
        resolve();
      };
      this.waiting.push(wake);
      this.deadline.addEventListener("abort", abandon, { once: true });
    });
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) {
      next();
    } else {
      this.active--;
    }
  }

  private remaining(): number {
    return this.deadlineAt - this.dependencies.now();
  }

  async request(url: string, options: RequestOptions = {}): Promise<Response> {
    await this.acquire();
    try {
      return await this.requestWithRetries(url, options);
    } finally {
      this.release();
    }
  }

  private async requestWithRetries(url: string, options: RequestOptions): Promise<Response> {
    const host = new URL(url).host;
    for (let attempt = 1; ; attempt++) {
      if (this.deadline.aborted || this.remaining() <= 0) {
        throw new DeadlineReached();
      }
      if (this.stoppedHosts.has(host)) {
        throw new RateLimited(host);
      }
      let response: Response | null = null;
      let failure: unknown = null;
      try {
        response = await this.follow(url, options);
      } catch (error) {
        if (this.deadline.aborted) {
          throw new DeadlineReached();
        }
        failure = error;
      }
      const retryAfter = response ? Number(response.headers.get("retry-after") ?? "") : Number.NaN;
      // GitHub's secondary limit can answer 403 with neither Retry-After nor
      // a zero remaining count; only its message names it.
      const secondaryLimit =
        response?.status === 403 && !Number.isFinite(retryAfter) && /secondary rate limit/i.test(await response.clone().text().catch(() => ""));
      const primaryLimit = (response?.status === 403 && response.headers.get("x-ratelimit-remaining") === "0") || secondaryLimit;
      const limited = response !== null && (response.status === 429 || primaryLimit || (response.status === 403 && Number.isFinite(retryAfter)));
      const transient = failure !== null || (response !== null && response.status >= 500 && options.retryServerErrors !== false);
      if (!limited && !transient) {
        return response as Response;
      }
      const waitMs = limited ? (Number.isFinite(retryAfter) ? retryAfter * 1000 : Number.POSITIVE_INFINITY) : 1000 * attempt;
      if (attempt >= 3 || primaryLimit || waitMs > 60_000 || waitMs >= this.remaining()) {
        if (limited) {
          if (!this.stoppedHosts.has(host)) {
            this.stoppedHosts.add(host);
            this.errors.push(`${host}: rate limited; no further requests to it this run`);
          }
          throw new RateLimited(host);
        }
        if (response) {
          return response;
        }
        throw failure instanceof Error ? failure : new Error(String(failure));
      }
      await this.dependencies.sleep(waitMs, this.deadline);
    }
  }

  private async follow(url: string, options: RequestOptions): Promise<Response> {
    const { redirectHosts, retryServerErrors: _retryServerErrors, ...init } = options;
    const origin = new URL(url).host;
    let current = url;
    let headers = new Headers(init.headers);
    for (let hop = 0; hop < 4; hop++) {
      const signal = AbortSignal.any([this.deadline, AbortSignal.timeout(this.requestTimeoutMs)]);
      const response = await this.dependencies.fetch(current, { ...init, headers, redirect: "manual", signal });
      if (response.status < 300 || response.status >= 400 || !response.headers.get("location")) {
        return response;
      }
      const next = new URL(response.headers.get("location") as string, current);
      if (next.protocol !== "https:" || !(next.host === origin || redirectHosts?.(next.host))) {
        throw new Error(`redirect to ${next.host} is not allowed`);
      }
      if (next.host !== origin) {
        headers = new Headers(headers);
        headers.delete("authorization");
      }
      current = next.toString();
    }
    throw new Error("too many redirects");
  }
}

export async function appendOutput(name: "GITHUB_OUTPUT" | "GITHUB_STEP_SUMMARY", text: string): Promise<void> {
  const path = process.env[name];
  if (path) {
    const { appendFile } = await import("node:fs/promises");
    await appendFile(path, text);
  }
}

export function requireEnv(env: Record<string, string | undefined>, key: string): string {
  const value = env[key];
  if (!value) {
    throw new Error(`Missing required environment variable ${key}`);
  }
  return value;
}
