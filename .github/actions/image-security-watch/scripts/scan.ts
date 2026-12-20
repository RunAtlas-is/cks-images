import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";

import {
  type ImageName,
  type Pin,
  type PlannedFile,
  type Severity,
  type Triple,
  type Version,
  DIGEST,
  DeadlineReached,
  HttpClient,
  type HttpDependencies,
  RateLimited,
  allowedBy,
  appendOutput,
  applyTriples,
  associationConfirmed,
  branchName,
  compareVersions,
  escapeSlack,
  excludedBy,
  findPins,
  formatVersion,
  isIgnored,
  isScannedPath,
  normaliseSeverity,
  parseImageSources,
  parsePatched,
  parseRange,
  parseStatus,
  parseVersion,
  pinHash,
  rangeContains,
  realHttp,
  requireEnv,
  severityRank,
  slugFor,
  sourceRepository,
  splitList,
} from "./lib.ts";

export interface AdvisoryRange {
  packageName: string;
  vulnerable: string;
  patched: string;
}

export interface Advisory {
  id: string;
  url: string;
  severity: Severity;
  // `repository`: published by the project, not reviewed by GitHub.
  source: "repository" | "reviewed" | "unreviewed";
  vulnerabilities: AdvisoryRange[];
}

export interface PlanEntry {
  image: string;
  host: string;
  imagePath: string;
  target: string;
  targetDigest: string;
  branch: string;
  pinHash: string;
  title: string;
  severity: Severity;
  releaseUrl: string;
  triples: Triple[];
  // Always empty from the scan; publish fills it from the regenerate job's
  // result before it validates the entry.
  files: PlannedFile[];
  advisories: Advisory[];
}

export type StandingClass =
  | "unreadable"
  | "no-label"
  | "unconfirmed-source"
  | "no-releases"
  | "major-only"
  | "missing-tag"
  | "target-source-mismatch"
  | "procedure-bound"
  | "capped";

export interface StandingItem {
  class: StandingClass;
  image?: string;
  path?: string;
  line?: number;
  detail: string;
}

export interface Plan {
  version: 2;
  repository: string;
  baseSha: string;
  entries: PlanEntry[];
  standing: StandingItem[];
  notExamined: Array<{ image: string; reason: string }>;
  hostsStopped: string[];
  deadlineHit: boolean;
  errors: string[];
  // When the scan started; report ignores a plan older than the last one it
  // applied, so a delayed run cannot roll its state back.
  scannedAt?: string;
}

const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

// The bearer realm must be the registry itself or its known token service.
const TOKEN_HOSTS: Record<string, string[]> = {
  "registry-1.docker.io": ["auth.docker.io"],
};

// Registry downloads redirect only to their known storage backends.
const BLOB_HOSTS: Record<string, RegExp[]> = {
  "registry-1.docker.io": [
    /^production\.cloudflare\.docker\.com$/,
    /^production\.cloudfront\.docker\.com$/,
    /^docker-images-prod\.6aa30f8b08e16409b46e0173d6de2f56\.r2\.cloudflarestorage\.com$/,
  ],
  "ghcr.io": [/^pkg-containers\.githubusercontent\.com$/],
  "registry.k8s.io": [/^[a-z]+-[a-z]+\d+-docker\.pkg\.dev$/, /^cdn\.registry\.k8s\.io$/],
  "quay.io": [/^cdn\d*\.quay\.io$/, /^quayio-production-s3\.s3\.amazonaws\.com$/],
};

export const MAX_RELEASES = 50;
export const MAX_IDENTIFIERS = 50;

export class Registry {
  private readonly tokens = new Map<string, Promise<string>>();

  constructor(private readonly http: HttpClient) {}

  private async send(image: ImageName, url: string, method: string): Promise<Response> {
    const key = `${image.host}/${image.path}`;
    const attempt = async (token?: string) =>
      this.http.request(url, {
        method,
        headers: { accept: MANIFEST_ACCEPT, ...(token ? { authorization: `Bearer ${token}` } : {}) },
        redirectHosts: (host) => (BLOB_HOSTS[image.host] ?? []).some((pattern) => pattern.test(host)),
      });
    const cached = this.tokens.get(key);
    const response = await attempt(cached ? await cached : undefined);
    if (response.status !== 401) {
      return response;
    }
    const token = this.token(image.host, response.headers.get("www-authenticate") ?? "");
    this.tokens.set(key, token);
    return attempt(await token);
  }

  private async token(host: string, challenge: string): Promise<string> {
    const match = /^Bearer\s+(.*)$/i.exec(challenge);
    if (!match) {
      throw new Error(`${host} asked for an unsupported authentication scheme`);
    }
    const parameters = Object.fromEntries(
      [...match[1].matchAll(/(\w+)="([^"]*)"/g)].map((part) => [part[1].toLowerCase(), part[2]]),
    );
    const realm = new URL(parameters.realm ?? "");
    if (realm.protocol !== "https:" || !(realm.host === host || (TOKEN_HOSTS[host] ?? []).includes(realm.host))) {
      throw new Error(`token realm ${realm.host} is not allowed for ${host}`);
    }
    for (const key of ["service", "scope"]) {
      if (parameters[key]) {
        realm.searchParams.set(key, parameters[key]);
      }
    }
    const response = await this.http.request(realm.toString(), { headers: { accept: "application/json" } });
    if (!response.ok) {
      throw new Error(`token request to ${realm.host} failed with HTTP ${response.status}`);
    }
    const body = (await response.json()) as { token?: unknown; access_token?: unknown };
    const token = typeof body.token === "string" ? body.token : body.access_token;
    if (typeof token !== "string" || !token) {
      throw new Error(`token response from ${realm.host} carries no token`);
    }
    return token;
  }

  async headDigest(image: ImageName, tag: string): Promise<string | null> {
    const response = await this.send(image, `https://${image.host}/v2/${image.path}/manifests/${tag}`, "HEAD");
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new Error(`${image.name}:${tag} manifest HEAD failed with HTTP ${response.status}`);
    }
    const digest = response.headers.get("docker-content-digest") ?? "";
    if (!DIGEST.test(digest)) {
      throw new Error(`${image.name}:${tag} has no content digest`);
    }
    return digest;
  }

  private async getVerified(image: ImageName, kind: "manifests" | "blobs", digest: string): Promise<Record<string, unknown>> {
    if (!DIGEST.test(digest)) {
      throw new Error(`${image.name} returned a malformed digest`);
    }
    const response = await this.send(image, `https://${image.host}/v2/${image.path}/${kind}/${digest}`, "GET");
    if (!response.ok) {
      throw new Error(`${image.name} ${kind} read failed with HTTP ${response.status}`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const actual = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    if (actual !== digest) {
      throw new Error(`${image.name} ${kind} content does not match its digest`);
    }
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  }

  // `org.opencontainers.image.source` of the linux/amd64 image under digest.
  async sourceLabel(image: ImageName, digest: string): Promise<string> {
    let manifest = await this.getVerified(image, "manifests", digest);
    if (Array.isArray(manifest.manifests)) {
      const entry = (manifest.manifests as Array<{ digest?: string; platform?: { os?: string; architecture?: string } }>).find(
        (item) => item.platform?.os === "linux" && item.platform?.architecture === "amd64",
      );
      if (!entry?.digest) {
        return "";
      }
      manifest = await this.getVerified(image, "manifests", entry.digest);
    }
    const config = (manifest.config as { digest?: string } | undefined)?.digest ?? "";
    if (!DIGEST.test(config)) {
      return "";
    }
    const blob = (await this.getVerified(image, "blobs", config)) as { config?: { Labels?: Record<string, string> } };
    return blob.config?.Labels?.["org.opencontainers.image.source"] ?? "";
  }
}

export interface Release {
  tag: string;
  version: Version;
  identifiers: string[];
}

const GHSA = /GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}/gi;
const CVE = /CVE-\d{4}-\d{4,7}/gi;

export function citedIdentifiers(body: string): string[] {
  const ghsa = [...body.matchAll(GHSA)].map((match) => `GHSA${match[0].slice(4).toLowerCase()}`);
  const cve = [...body.matchAll(CVE)].map((match) => match[0].toUpperCase());
  return [...new Set([...ghsa, ...cve])];
}

const SAFE_PACKAGE = /^[A-Za-z0-9@/._-]{1,200}$/;
const SAFE_RANGE = /^[<>=\sA-Za-z0-9.,+-]{1,200}$/;

function advisoryFrom(raw: Record<string, unknown>, source: Advisory["source"], repository: string): Advisory | null {
  const id = String(raw.ghsa_id ?? "");
  if (!/^GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}$/.test(id)) {
    return null;
  }
  const vulnerabilities = ((raw.vulnerabilities as Array<Record<string, unknown>> | undefined) ?? []).flatMap((item) => {
    const pkg = item.package as { name?: string } | undefined;
    const patchedRaw = item.patched_versions ?? item.first_patched_version;
    const patched = typeof patchedRaw === "string" ? patchedRaw : String((patchedRaw as { identifier?: string } | null)?.identifier ?? "");
    const range = String(item.vulnerable_version_range ?? "");
    const name = String(pkg?.name ?? "");
    if (!SAFE_PACKAGE.test(name) || !SAFE_RANGE.test(range) || (patched && !SAFE_RANGE.test(patched))) {
      return [];
    }
    return [{ packageName: name, vulnerable: range, patched }];
  });
  return {
    id,
    url: source === "repository" ? `https://github.com/${repository}/security/advisories/${id}` : `https://github.com/advisories/${id}`,
    severity: normaliseSeverity(raw.severity),
    source,
    vulnerabilities,
  };
}

class GitHubHttpError extends Error {
  constructor(path: string, readonly status: number) {
    super(`GitHub ${path.split("?")[0]} failed with HTTP ${status}`);
  }
}

export class GitHubReader {
  private readonly releaseCache = new Map<string, Promise<{ list: Release[]; full: boolean }>>();
  private readonly advisoryCache = new Map<string, Promise<Advisory[]>>();

  constructor(
    private readonly http: HttpClient,
    private readonly apiUrl: string,
    private readonly token: string,
  ) {}

  private async get(path: string, retryServerErrors = true): Promise<{ status: number; body: unknown }> {
    const response = await this.http.request(`${this.apiUrl}${path}`, {
      retryServerErrors,
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${this.token}`, "x-github-api-version": "2022-11-28" },
    });
    if (response.status === 404) {
      return { status: 404, body: null };
    }
    if (!response.ok) {
      throw new GitHubHttpError(path, response.status);
    }
    return { status: response.status, body: await response.json() };
  }

  // The newest 100 releases; `full` marks a page that may have older ones
  // after it.
  releases(repository: string): Promise<{ list: Release[]; full: boolean }> {
    let cached = this.releaseCache.get(repository);
    if (!cached) {
      cached = this.releaseWindow(repository).then((items) => {
        const list = items.flatMap((item) => {
          const tag = String(item.tag_name ?? "");
          const version = parseVersion(tag);
          if (item.draft || item.prerelease || !version || version.pre || !/^v?\d+\.\d+\.\d+$/.test(tag)) {
            return [];
          }
          return [{ tag, version, identifiers: citedIdentifiers(String(item.body ?? "")) }];
        });
        return { list, full: items.length >= 100 };
      });
      this.releaseCache.set(repository, cached);
    }
    return cached;
  }

  private async releaseWindow(repository: string): Promise<Array<Record<string, unknown>>> {
    for (const size of [100, 50, 30]) {
      const items: Array<Record<string, unknown>> = [];
      const seen = new Set<unknown>();
      try {
        for (let page = 1; items.length < 100; page++) {
          const path = `/repos/${repository}/releases?per_page=${size}${page > 1 ? `&page=${page}` : ""}`;
          // A smaller page is the server-error retry, within the same scan deadline.
          const { body } = await this.get(path, size === 30);
          const batch = (body as Array<Record<string, unknown>> | null) ?? [];
          for (const item of batch.slice(0, 100 - items.length)) {
            const identity = item.id ?? item.tag_name;
            if (seen.has(identity)) {
              throw new Error("GitHub release list changed during pagination; retry the scan");
            }
            seen.add(identity);
            items.push(item);
          }
          if (batch.length < size) break;
        }
        return items;
      } catch (error) {
        if (!(error instanceof GitHubHttpError) || error.status < 500 || error.status >= 600 || size === 30) throw error;
      }
    }
    throw new Error("GitHub release list could not be read");
  }

  advisories(repository: string, identifier: string): Promise<Advisory[]> {
    const key = `${repository}|${identifier}`;
    let cached = this.advisoryCache.get(key);
    if (!cached) {
      cached = this.resolve(repository, identifier);
      this.advisoryCache.set(key, cached);
    }
    return cached;
  }

  private async resolve(repository: string, identifier: string): Promise<Advisory[]> {
    if (identifier.startsWith("CVE-")) {
      const { body } = await this.get(`/advisories?cve_id=${identifier}&per_page=10`);
      return ((body as Array<Record<string, unknown>> | null) ?? [])
        .filter((item) => !item.withdrawn_at)
        .map((item) => advisoryFrom(item, item.type === "reviewed" ? "reviewed" : "unreviewed", repository))
        .filter((item): item is Advisory => item !== null);
    }
    const local = await this.get(`/repos/${repository}/security-advisories/${identifier}`);
    if (local.status !== 404) {
      const raw = local.body as Record<string, unknown>;
      const advisory = raw.state === "published" ? advisoryFrom(raw, "repository", repository) : null;
      return advisory ? [advisory] : [];
    }
    const global = await this.get(`/advisories/${identifier}`);
    const raw = global.body as Record<string, unknown> | null;
    if (!raw || raw.withdrawn_at) {
      return [];
    }
    const advisory = advisoryFrom(raw, raw.type === "reviewed" ? "reviewed" : "unreviewed", repository);
    return advisory ? [advisory] : [];
  }
}

// GitHub owner and repository names are case-insensitive.
export function packageNamesProject(name: string, project: string): boolean {
  const lower = name.toLowerCase();
  const repository = project.toLowerCase();
  const escaped = repository.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return lower === `github.com/${repository}` || new RegExp(`^github\\.com/${escaped}/v\\d+$`).test(lower) || lower === repository.split("/")[1];
}

// The advisory's entries for this project whose range holds the pinned
// version, leaves out the release version, and whose patched version in the
// release's major line is at or below the release.
export function countedRanges(advisory: Advisory, repository: string, pinned: Version, release: Version): AdvisoryRange[] {
  return advisory.vulnerabilities.filter((entry) => {
    const range = parseRange(entry.vulnerable);
    if (!range || !packageNamesProject(entry.packageName, repository)) {
      return false;
    }
    const patched = parsePatched(entry.patched).filter((version) => version.major === release.major);
    return (
      rangeContains(range, pinned) &&
      !rangeContains(range, release) &&
      patched.some((version) => compareVersions(version, release) <= 0)
    );
  });
}

export type Qualification =
  | { kind: "none" }
  | { kind: "major-only"; tag: string }
  | { kind: "target"; release: Release; advisories: Advisory[]; severity: Severity };

export function qualify(
  repository: string,
  pinned: Version,
  releases: Release[],
  lookup: (identifier: string) => Advisory[],
): Qualification {
  const above = releases.filter((release) => compareVersions(release.version, pinned) > 0);
  const qualifies = (release: Release) =>
    release.identifiers.some((identifier) =>
      lookup(identifier).some((advisory) => countedRanges(advisory, repository, pinned, release.version).length > 0),
    );
  const sameMajor = above.filter((release) => release.version.major === pinned.major && qualifies(release));
  if (sameMajor.length === 0) {
    const major = above.filter((release) => release.version.major > pinned.major && qualifies(release));
    if (major.length === 0) {
      return { kind: "none" };
    }
    major.sort((a, b) => compareVersions(a.version, b.version));
    return { kind: "major-only", tag: major[0].tag };
  }
  const newest = (list: Release[]) => list.reduce((best, release) => (compareVersions(release.version, best.version) > 0 ? release : best));
  const minorLine = sameMajor.filter((release) => release.version.minor === pinned.minor);
  const target = newest(minorLine.length > 0 ? minorLine : sameMajor);
  const advisories = new Map<string, Advisory>();
  for (const release of above) {
    if (release.version.major !== pinned.major || compareVersions(release.version, target.version) > 0) {
      continue;
    }
    for (const identifier of release.identifiers) {
      for (const advisory of lookup(identifier)) {
        const ranges = countedRanges(advisory, repository, pinned, target.version);
        if (ranges.length > 0 && !advisories.has(advisory.id)) {
          advisories.set(advisory.id, { ...advisory, vulnerabilities: ranges });
        }
      }
    }
  }
  const list = [...advisories.values()].sort((a, b) => a.id.localeCompare(b.id));
  const severity = list.reduce<Severity>((best, advisory) => (severityRank(advisory.severity) > severityRank(best) ? advisory.severity : best), "unrated");
  return { kind: "target", release: target, advisories: list, severity };
}

export interface ScanDependencies {
  http: HttpDependencies;
  listFiles: () => Promise<string[]>;
  readFile: (path: string) => Promise<string>;
  log: (message: string) => void;
}

export interface ScanOptions {
  repository: string;
  baseSha: string;
  apiUrl: string;
  token: string;
  excludePaths: string[];
  ignoreImages: string[];
  imageSources: Map<string, string>;
  labels: Record<string, string>;
  deadlineMs: number;
}

interface Subject {
  image: ImageName;
  tag: string;
  digest: string;
  pins: Pin[];
}

export async function runScan(options: ScanOptions, dependencies: ScanDependencies): Promise<Plan> {
  const plan: Plan = {
    version: 2,
    repository: options.repository,
    baseSha: options.baseSha,
    entries: [],
    standing: [],
    notExamined: [],
    hostsStopped: [],
    deadlineHit: false,
    errors: [],
    scannedAt: new Date(dependencies.http.now()).toISOString(),
  };
  const controller = new AbortController();
  const deadlineAt = dependencies.http.now() + options.deadlineMs;
  const timer = setTimeout(() => controller.abort(), options.deadlineMs);
  const http = new HttpClient(dependencies.http, controller.signal, deadlineAt);
  const registry = new Registry(http);
  const github = new GitHubReader(http, options.apiUrl, options.token);
  const excluded = excludedBy(options.excludePaths);
  try {
    const subjects = new Map<string, Subject>();
    for (const path of (await dependencies.listFiles()).filter((file) => isScannedPath(file) && !excluded(file)).sort()) {
      const { pins, unreadable } = findPins(path, await dependencies.readFile(path));
      for (const item of unreadable) {
        plan.standing.push({ class: "unreadable", path: item.path, line: item.line, detail: item.reason });
      }
      for (const pin of pins) {
        const key = `${pin.image.name}@${pin.token}`;
        const subject = subjects.get(key) ?? { image: pin.image, tag: pin.tag, digest: pin.digest, pins: [] };
        subject.pins.push(pin);
        subjects.set(key, subject);
      }
    }
    const label = async (image: ImageName, digest: string) => {
      if (!(digest in options.labels)) {
        options.labels[digest] = await registry.sourceLabel(image, digest);
      }
      return options.labels[digest];
    };
    const candidates = await Promise.all(
      [...subjects.values()].map(async (subject) => {
        try {
          return await examine(subject);
        } catch (error) {
          const reason =
            error instanceof DeadlineReached || controller.signal.aborted
              ? "left unexamined at the run deadline"
              : error instanceof RateLimited
                ? `rate limited by ${error.host}`
                : `request failed: ${error instanceof Error ? error.message : String(error)}`;
          plan.notExamined.push({ image: `${subject.image.name}:${subject.tag}`, reason });
          return null;
        }
      }),
    );

    async function examine(subject: Subject) {
      const display = `${subject.image.name}:${subject.tag}`;
      const source = sourceRepository(await label(subject.image, subject.digest)) ?? options.imageSources.get(subject.image.name);
      if (!source) {
        plan.standing.push({ class: "no-label", image: display, detail: "no GitHub source label" });
        return null;
      }
      if (!associationConfirmed(subject.image, source, options.imageSources)) {
        plan.standing.push({ class: "unconfirmed-source", image: display, detail: `source label names ${source}, which no image-sources entry confirms` });
        return null;
      }
      const pinned = parseVersion(subject.tag) as Version;
      const { list: releases, full } = await github.releases(source);
      if (releases.length === 0) {
        plan.standing.push({ class: "no-releases", image: display, detail: `${source} has no published releases` });
        return null;
      }
      let above = releases
        .filter((release) => compareVersions(release.version, pinned) > 0)
        .sort((a, b) => compareVersions(a.version, b.version));
      const capped: string[] = [];
      // Releases between the pin and the oldest one read are on later pages.
      if (full && !releases.some((release) => compareVersions(release.version, pinned) <= 0)) {
        capped.push("more than 100 releases since the pin; the releases nearest it were not read");
      }
      if (above.length > MAX_RELEASES) {
        above = above.slice(0, MAX_RELEASES);
        capped.push(`only the ${MAX_RELEASES} releases nearest the pin were read`);
      }
      const identifiers = [...new Set(above.flatMap((release) => release.identifiers))];
      if (identifiers.length > MAX_IDENTIFIERS) {
        capped.push(`only ${MAX_IDENTIFIERS} of ${identifiers.length} cited advisories were resolved`);
      }
      const resolved = new Set(identifiers.slice(0, MAX_IDENTIFIERS));
      const advisories = new Map<string, Advisory[]>();
      await Promise.all(
        [...resolved].map(async (identifier) => advisories.set(identifier, await github.advisories(source, identifier))),
      );
      if (capped.length > 0) {
        plan.standing.push({ class: "capped", image: display, detail: capped.join("; ") });
      }
      const result = qualify(source, pinned, above, (identifier) => advisories.get(identifier) ?? []);
      if (result.kind === "none") {
        return null;
      }
      if (result.kind === "major-only") {
        plan.standing.push({ class: "major-only", image: display, detail: `a fix ships only in ${result.tag}, a new major version` });
        return null;
      }
      const target = formatVersion(result.release.version, subject.tag.startsWith("v"));
      const targetDigest = await registry.headDigest(subject.image, target);
      if (!targetDigest) {
        plan.standing.push({ class: "missing-tag", image: display, detail: `fix ${target} is not published in ${subject.image.name}` });
        return null;
      }
      const targetSource = sourceRepository(await label(subject.image, targetDigest)) ?? options.imageSources.get(subject.image.name);
      if (targetSource !== source) {
        plan.standing.push({
          class: "target-source-mismatch",
          image: display,
          detail: `${target} names ${targetSource ?? "no GitHub source"}, not ${source}`,
        });
        return null;
      }
      if (isIgnored(subject.image, options.ignoreImages)) {
        plan.standing.push({ class: "procedure-bound", image: display, detail: `procedure-bound image; fix available in ${target}` });
        return null;
      }
      return { subject, source, target, targetDigest, result };
    }

    const grouped = new Map<string, PlanEntry>();
    for (const candidate of candidates) {
      if (!candidate) {
        continue;
      }
      const { subject, source, target, targetDigest, result } = candidate;
      const key = `${subject.image.name}|${target}`;
      const entry =
        grouped.get(key) ??
        ({
          image: subject.image.name,
          host: subject.image.host,
          imagePath: subject.image.path,
          target,
          targetDigest,
          branch: "",
          pinHash: "",
          title: "",
          severity: "unrated",
          releaseUrl: `https://github.com/${source}/releases/tag/${result.release.tag}`,
          triples: [],
          files: [],
          advisories: [],
        } satisfies PlanEntry);
      const newToken = `${target}@${targetDigest}`;
      for (const path of new Set(subject.pins.map((pin) => pin.path))) {
        if (!entry.triples.some((triple) => triple.path === path && triple.old === subject.pins[0].token)) {
          entry.triples.push({ path, old: subject.pins[0].token, new: newToken });
        }
      }
      for (const advisory of result.advisories) {
        if (!entry.advisories.some((item) => item.id === advisory.id)) {
          entry.advisories.push(advisory);
        }
      }
      grouped.set(key, entry);
    }
    for (const entry of grouped.values()) {
      entry.triples.sort((a, b) => a.path.localeCompare(b.path) || a.old.localeCompare(b.old));
      entry.advisories.sort((a, b) => a.id.localeCompare(b.id));
      entry.severity = entry.advisories.reduce<Severity>(
        (best, advisory) => (severityRank(advisory.severity) > severityRank(best) ? advisory.severity : best),
        "unrated",
      );
      entry.pinHash = pinHash(entry.triples);
      entry.branch = branchName(slugFor({ host: entry.host, path: entry.imagePath, name: entry.image }), entry.target, entry.pinHash);
      entry.title = `fix(security): [${entry.severity}] pin ${entry.image} to ${entry.target}`;
      plan.entries.push(entry);
    }
    plan.entries.sort((a, b) => a.branch.localeCompare(b.branch));
  } catch (error) {
    if (!(error instanceof DeadlineReached)) {
      plan.errors.push(error instanceof Error ? error.message : String(error));
    }
  } finally {
    clearTimeout(timer);
    plan.deadlineHit = controller.signal.aborted || plan.notExamined.some((item) => item.reason.includes("deadline"));
    plan.hostsStopped = [...http.stoppedHosts].sort();
    plan.errors.push(...http.errors);
    plan.notExamined.sort((a, b) => a.image.localeCompare(b.image));
    plan.standing.sort((a, b) => `${a.class}${a.image ?? a.path}${a.line ?? ""}`.localeCompare(`${b.class}${b.image ?? b.path}${b.line ?? ""}`));
  }
  return plan;
}

export interface RegenerateDependencies {
  // Restores the checkout to the scanned commit, untracked files included.
  reset: () => Promise<void>;
  readFile: (path: string) => Promise<string>;
  writeFile: (path: string, text: string) => Promise<void>;
  // Runs the caller's command in the checkout and returns its exit code.
  run: (command: string) => Promise<number>;
  // `git status --porcelain=v1 -z --untracked-files=all` of the checkout.
  status: () => Promise<string>;
  isRegularFile: (path: string) => boolean;
}

// What the regenerate job hands to publish: per entry, keyed by branch and
// pin hash, the files the caller's command modified, or why it failed.
export interface Regenerated {
  version: 2;
  baseSha: string;
  entries: Array<{ branch: string; pinHash: string; files: PlannedFile[] }>;
  failed: Array<{ branch: string; pinHash: string; detail: string }>;
}

// For each entry, applies its pin edits to the checkout, runs the caller's
// regenerate command and records every other file it changed. The command
// may only modify existing regular files on the allowed-paths list and must
// leave the pinned files as edited; otherwise the entry is recorded as
// failed, since its pull request would fail the caller's own generated-file
// check. The checkout is reset before each entry and after the last.
export async function regenerate(plan: Plan, command: string, allowedPaths: string[], dependencies: RegenerateDependencies): Promise<Regenerated> {
  const allowed = allowedBy(allowedPaths);
  const result: Regenerated = { version: 2, baseSha: plan.baseSha, entries: [], failed: [] };
  try {
    for (const entry of plan.entries) {
      await dependencies.reset();
      const outcome = await regenerateEntry(entry, command, allowed, dependencies);
      if (typeof outcome === "string") {
        result.failed.push({ branch: entry.branch, pinHash: entry.pinHash, detail: outcome });
      } else {
        result.entries.push({ branch: entry.branch, pinHash: entry.pinHash, files: outcome });
      }
    }
  } finally {
    await dependencies.reset();
  }
  return result;
}

async function regenerateEntry(
  entry: PlanEntry,
  command: string,
  allowed: (path: string) => boolean,
  dependencies: RegenerateDependencies,
): Promise<string | PlannedFile[]> {
  const edited = new Map<string, string>();
  for (const path of [...new Set(entry.triples.map((triple) => triple.path))].sort()) {
    const text = await dependencies.readFile(path);
    const triples = entry.triples.filter((triple) => triple.path === path);
    if (!triples.every((triple) => text.includes(triple.old))) {
      return `${path} no longer holds the planned pin`;
    }
    edited.set(path, applyTriples(text, triples));
    await dependencies.writeFile(path, edited.get(path) as string);
  }
  const code = await dependencies.run(command);
  if (code !== 0) {
    return `the regenerate command exited with ${code}`;
  }
  const refused: string[] = [];
  for (const [path, text] of edited) {
    if ((await dependencies.readFile(path).catch(() => null)) !== text) {
      refused.push(path);
    }
  }
  const files: PlannedFile[] = [];
  for (const { code: status, path } of parseStatus(await dependencies.status())) {
    if (edited.has(path)) {
      continue;
    }
    if (status.trim() === "M" && allowed(path) && dependencies.isRegularFile(path)) {
      files.push({ path, content: await dependencies.readFile(path) });
    } else {
      refused.push(path);
    }
  }
  if (refused.length > 0) {
    return `the regenerate command changed paths it may not: ${refused.sort().join(", ")}`;
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export function summarise(plan: Plan, dryRun: boolean): string {
  const lines = [`## Image security watch scan`, "", `Base commit ${plan.baseSha}.`, ""];
  if (plan.entries.length === 0) {
    lines.push("No pinned image has a qualifying advisory fix.");
  }
  for (const entry of plan.entries) {
    lines.push(`- ${dryRun ? "Would open" : "Planned"} \`${entry.branch}\`: ${entry.title}`);
    for (const triple of entry.triples) {
      lines.push(`  - \`${triple.path}\`: \`${triple.old}\` to \`${triple.new}\``);
    }
  }
  if (plan.standing.length > 0) {
    lines.push("", "### Needs a person");
    for (const item of plan.standing) {
      lines.push(`- ${item.class}: ${item.image ?? `${item.path}:${item.line}`}: ${item.detail}`);
    }
  }
  if (plan.notExamined.length > 0 || plan.errors.length > 0) {
    lines.push("", "### Not examined");
    for (const item of plan.notExamined) {
      lines.push(`- ${item.image}: ${item.reason}`);
    }
    for (const error of plan.errors) {
      lines.push(`- ${error}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

// Runs in the regenerate job, which holds no credential the command could
// use and shares no runner with the scan or publish jobs: the command is the
// caller's code.
async function mainRegenerate(env: Record<string, string | undefined>): Promise<void> {
  const root = requireEnv(env, "SCAN_ROOT");
  const plan = (await Bun.file(requireEnv(env, "PLAN_FILE")).json()) as Plan;
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) {
      throw new Error(`git ${args[0]} failed: ${result.stderr.toString().trim()}`);
    }
    return result.stdout.toString();
  };
  if (plan.version !== 2 || git("rev-parse", "HEAD").trim() !== plan.baseSha) {
    throw new Error("the checkout is not the scanned commit, or the plan is of another version");
  }
  const result = await regenerate(plan, requireEnv(env, "REGENERATE_COMMAND"), splitList(env.ALLOWED_PATHS ?? ""), {
    reset: async () => {
      git("reset", "--hard", "--quiet", "HEAD");
      git("clean", "-ffdx", "--quiet");
    },
    readFile: (path) => Bun.file(join(root, path)).text(),
    writeFile: async (path, text) => {
      await Bun.write(join(root, path), text);
    },
    run: async (command) => {
      const child = Bun.spawn(["bash", "-euo", "pipefail", "-c", command], { cwd: root, stdout: "inherit", stderr: "inherit" });
      return child.exited;
    },
    status: async () => git("status", "--porcelain=v1", "-z", "--untracked-files=all"),
    isRegularFile: (path) => lstatSync(join(root, path)).isFile(),
  });
  await Bun.write(requireEnv(env, "REGENERATED_FILE"), `${JSON.stringify(result, null, 2)}\n`);
  const lines = ["## Image security watch regeneration", ""];
  for (const entry of result.entries) {
    lines.push(`- \`${entry.branch}\`: ${entry.files.length > 0 ? entry.files.map((file) => `\`${file.path}\``).join(", ") : "no file changed"}`);
  }
  for (const item of result.failed) {
    lines.push(`- \`${item.branch}\`: not publishable, ${item.detail}`);
  }
  await appendOutput("GITHUB_STEP_SUMMARY", `${lines.join("\n")}\n`);
  console.log(`${result.entries.length} entr(ies) regenerated; ${result.failed.length} failed.`);
}

if (import.meta.main && process.env.MODE === "regenerate") {
  try {
    await mainRegenerate(process.env);
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
} else if (import.meta.main) {
  const env = process.env;
  try {
    const labelFile = requireEnv(env, "LABEL_CACHE");
    const planFile = requireEnv(env, "PLAN_FILE");
    const labelSource = Bun.file(labelFile);
    const labels = (await labelSource.exists()) ? ((await labelSource.json()) as Record<string, string>) : {};
    const before = JSON.stringify(labels);
    // The step runs from the action's directory, so Bun reads no bunfig or
    // .env file from the scanned repository; the checkout is named here.
    const root = requireEnv(env, "SCAN_ROOT");
    const listed = Bun.spawnSync(["git", "-C", root, "ls-files", "-z"], { stdout: "pipe" });
    if (listed.exitCode !== 0) {
      throw new Error("git ls-files failed");
    }
    const baseSha = Bun.spawnSync(["git", "-C", root, "rev-parse", "HEAD"], { stdout: "pipe" }).stdout.toString().trim();
    const plan = await runScan(
      {
        repository: requireEnv(env, "REPO"),
        baseSha,
        apiUrl: env.GITHUB_API_URL ?? "https://api.github.com",
        token: requireEnv(env, "GH_TOKEN"),
        excludePaths: splitList(env.EXCLUDE_PATHS ?? ""),
        ignoreImages: splitList(env.IGNORE_IMAGES ?? ""),
        imageSources: parseImageSources(env.IMAGE_SOURCES ?? ""),
        labels,
        deadlineMs: Number(env.DEADLINE_MINUTES ?? "12") * 60_000,
      },
      {
        http: realHttp,
        listFiles: async () => listed.stdout.toString().split("\0").filter(Boolean),
        readFile: (path) => Bun.file(join(root, path)).text(),
        log: (message) => console.log(message),
      },
    );
    await Bun.write(planFile, `${JSON.stringify(plan, null, 2)}\n`);
    if (JSON.stringify(labels) !== before) {
      await Bun.write(labelFile, `${JSON.stringify(labels)}\n`);
    }
    await appendOutput("GITHUB_STEP_SUMMARY", summarise(plan, env.DRY_RUN === "true"));
    await appendOutput(
      "GITHUB_OUTPUT",
      `entries=${plan.entries.length}\nlabels-changed=${JSON.stringify(labels) !== before}\n`,
    );
    console.log(`${plan.entries.length} planned pull request(s); ${plan.standing.length} item(s) for a person; ${plan.notExamined.length} image(s) not examined.`);
    for (const error of plan.errors) {
      console.log(`::warning::${escapeSlack(error)}`);
    }
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
