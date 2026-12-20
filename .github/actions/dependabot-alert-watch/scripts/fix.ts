// Deterministic fixer for Dependabot alerts that have no open Dependabot pull
// request. `gate` decides from the alert list alone whether a run has
// anything to fix or report; `list` writes the unattended alerts to the fix directory with the
// workflow token; `apply` changes the checked-out working tree without any
// token, so the install and test scripts it runs never see a credential.
//
// Per alert, for npm, pnpm and bun lockfiles:
//   1. update the package within the version ranges already declared;
//   2. if a direct dependency's own range excludes the patched version, raise
//      that range within the same major version line;
//   3. if the lockfile still resolves a vulnerable version, add an override
//      scoped to the vulnerable range, pointing at the first patched version;
//      a package pnpm installed only as a peer of another (autoInstallPeers)
//      ignores overrides, so it is declared as a direct dependency instead.
// Every package version a fix adds to the lockfile must have been published
// at least MIN_RELEASE_AGE_MINUTES before; a younger one reverts the project,
// the alert is marked as waiting rather than reported, and a later run tries
// again.
// A step that would move a direct dependency to a new major version is never
// taken; the alert is reported with the reason instead. After the alerts of a
// project are applied, the project is installed and its `test` script, or
// its `check` script when it has no `test`, runs; a failure reverts the whole
// project.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { buildPrompt, MAX_PROMPT_BYTES, readContext, sha256 } from "./agent.ts";
import {
  addReleaseAgeExclude,
  dropMarkedExcludes,
  excludeComment,
  excludeEntry,
  ExcludeEditError,
  markedExcludes,
  packageDocument,
  type PackageDocument,
  provenanceHold,
} from "./release-age.ts";

import {
  type AgentContext,
  applyEdits,
  type ContextAlert,
  type ContextProject,
  type Edit,
  EditRejected,
  effectViolations,
  isModel,
  type Manager,
  normalizeRange,
  type Proposal,
  releaseLine,
  type Rule,
  RULES,
  SIMPLE_SPEC,
  validateEdits,
  viewFromContext,
  wrapComment,
  writeJson,
  yamlQuote,
} from "./edits.ts";
import {
  type AlertNode,
  type FixOutcome,
  type FixResults,
  fetchOpenAlerts,
  fetchOpenPullRequests,
  unattendedAlerts,
  uncoveredAlerts,
  type WatchEnvironment,
} from "./watch.ts";

export { type Manager, normalizeRange, releaseLine, wrapComment, writeJson };

export const LOCKFILES: Record<string, Manager> = {
  "pnpm-lock.yaml": "pnpm",
  "package-lock.json": "npm",
  "npm-shrinkwrap.json": "npm",
  "bun.lock": "bun",
};

// The only files a fix may change; anything else the install or test scripts
// touch stays out of the pull request.
export const PUBLISHABLE = new Set([
  "package.json",
  "pnpm-workspace.yaml",
  ...Object.keys(LOCKFILES),
]);

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

// pnpm 11 rejects "Infinity" for --depth and takes only a number; any real
// dependency tree is shallower than this.
const PNPM_UPDATE_DEPTH = "10000";

// "policy": a fixer rule refuses the change (a new major version, a range it
// cannot raise), and no allowed edit resolves it. "judgement": the alert needs
// a choice the deterministic steps do not make, so a model-proposed edit set
// may resolve it. "transient": a command failed, which the next run retries.
export type FixErrorKind = "policy" | "judgement" | "transient";

export class FixError extends Error {
  constructor(
    message: string,
    readonly kind: FixErrorKind = "judgement",
  ) {
    super(message);
  }
}

export interface Project {
  dir: string;
  manager: Manager;
  lockfile: string;
}

export function locateProject(
  manifestPath: string,
  exists: (path: string) => boolean,
): Project | string {
  const dir = dirname(manifestPath) === "." ? "" : dirname(manifestPath);
  const name = basename(manifestPath);
  const at = (file: string) => (dir ? `${dir}/${file}` : file);
  if (name === "yarn.lock") {
    return "Yarn lockfiles are not handled by the fixer";
  }
  if (name === "bun.lockb") {
    return "the binary bun.lockb is not handled by the fixer; migrate the project to the text bun.lock";
  }
  let lockfile: string | undefined;
  if (name in LOCKFILES) {
    lockfile = name;
  } else if (name === "package.json") {
    lockfile = Object.keys(LOCKFILES).find((candidate) => exists(at(candidate)));
    if (!lockfile) {
      return `${manifestPath} has no npm, pnpm or bun lockfile beside it`;
    }
  } else {
    return `${manifestPath} is not an npm, pnpm or bun manifest`;
  }
  if (!exists(at(lockfile))) {
    return `${at(lockfile)} is not in the checked-out revision`;
  }
  return { dir, manager: LOCKFILES[lockfile], lockfile: at(lockfile) };
}

function splitNameVersion(spec: string): [string, string] | undefined {
  const at = spec.lastIndexOf("@");
  if (at <= 0) {
    return undefined;
  }
  return [spec.slice(0, at), spec.slice(at + 1)];
}

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*)?$/;

// Every package and version the lockfile resolves, in any position in the
// tree. Workspace links and non-registry sources carry no semver version and
// are left out.
export function resolvedPackages(manager: Manager, content: string): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  if (manager === "npm") {
    const lock = JSON.parse(content) as {
      packages?: Record<string, { name?: string; version?: string; link?: boolean }>;
      dependencies?: Record<string, NpmV1Entry>;
    };
    if (lock.packages) {
      for (const [key, entry] of Object.entries(lock.packages)) {
        const marker = key.lastIndexOf("node_modules/");
        if (marker < 0 || entry.link || !entry.version) {
          continue;
        }
        found.push([entry.name ?? key.slice(marker + "node_modules/".length), entry.version]);
      }
    } else if (lock.dependencies) {
      collectNpmV1(lock.dependencies, found);
    }
  } else if (manager === "pnpm") {
    const lock = Bun.YAML.parse(content) as { packages?: Record<string, unknown> } | null;
    for (const rawKey of Object.keys(lock?.packages ?? {})) {
      // v9 "name@1.2.3", v6 "/name@1.2.3(peer@1.0.0)", v5 "/name/1.2.3_peer".
      const key = rawKey.replace(/^\//, "").replace(/\(.*$/, "");
      const parsed =
        splitNameVersion(key) ??
        (() => {
          const slash = key.lastIndexOf("/");
          return slash > 0
            ? ([key.slice(0, slash), key.slice(slash + 1).replace(/_.*$/, "")] as [string, string])
            : undefined;
        })();
      if (parsed) {
        found.push(parsed);
      }
    }
  } else {
    const lock = Bun.JSONC.parse(content) as { packages?: Record<string, unknown[]> };
    for (const entry of Object.values(lock.packages ?? {})) {
      const parsed = typeof entry[0] === "string" ? splitNameVersion(entry[0]) : undefined;
      if (parsed) {
        found.push(parsed);
      }
    }
  }
  return found.filter(([, version]) => SEMVER.test(version));
}

// Package names and the names they depend on, from every entry of the
// lockfile, versions merged. Used to tell whether a dependency's tree can
// reach a package at all.
export function dependencyGraph(manager: Manager, content: string): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  const link = (name: string, dependencies: unknown) => {
    const edges = graph.get(name) ?? new Set<string>();
    graph.set(name, edges);
    if (dependencies && typeof dependencies === "object") {
      for (const dependency of Object.keys(dependencies)) {
        edges.add(dependency);
      }
    }
  };
  const fields = (entry: Record<string, unknown> | undefined) =>
    [entry?.dependencies, entry?.optionalDependencies, entry?.peerDependencies];
  if (manager === "npm") {
    const lock = JSON.parse(content) as { packages?: Record<string, Record<string, unknown>> };
    for (const [key, entry] of Object.entries(lock.packages ?? {})) {
      const marker = key.lastIndexOf("node_modules/");
      const name = marker < 0 ? "" : ((entry.name as string | undefined) ?? key.slice(marker + "node_modules/".length));
      for (const dependencies of fields(entry)) {
        link(name, dependencies);
      }
    }
  } else if (manager === "pnpm") {
    const lock = Bun.YAML.parse(content) as {
      packages?: Record<string, Record<string, unknown>>;
      snapshots?: Record<string, Record<string, unknown>>;
    } | null;
    for (const entries of [lock?.packages ?? {}, lock?.snapshots ?? {}]) {
      for (const [rawKey, entry] of Object.entries(entries)) {
        const key = rawKey.replace(/^\//, "").replace(/\(.*$/, "");
        const name = splitNameVersion(key)?.[0];
        if (name) {
          for (const dependencies of fields(entry ?? undefined)) {
            link(name, dependencies);
          }
        }
      }
    }
  } else {
    const lock = Bun.JSONC.parse(content) as { packages?: Record<string, unknown[]> };
    for (const entry of Object.values(lock.packages ?? {})) {
      const name = typeof entry[0] === "string" ? splitNameVersion(entry[0])?.[0] : undefined;
      const info = entry.find((part, index) => index > 0 && part && typeof part === "object" && !Array.isArray(part));
      if (name) {
        for (const dependencies of fields(info as Record<string, unknown> | undefined)) {
          link(name, dependencies);
        }
      }
    }
  }
  return graph;
}

// The packages whose dependency tree contains one of `targets`, the targets
// included.
export function reachingPackages(graph: Map<string, Set<string>>, targets: string[]): Set<string> {
  const reverse = new Map<string, string[]>();
  for (const [name, dependencies] of graph) {
    for (const dependency of dependencies) {
      reverse.set(dependency, [...(reverse.get(dependency) ?? []), name]);
    }
  }
  const found = new Set(targets);
  const queue = [...targets];
  while (queue.length > 0) {
    for (const parent of reverse.get(queue.pop() as string) ?? []) {
      if (parent && !found.has(parent)) {
        found.add(parent);
        queue.push(parent);
      }
    }
  }
  return found;
}

// Every version of `name` the lockfile resolves.
export function resolvedVersions(manager: Manager, content: string, name: string): string[] {
  const versions = new Set(
    resolvedPackages(manager, content)
      .filter(([entryName]) => entryName === name)
      .map(([, version]) => version),
  );
  return [...versions].sort();
}

// The `name@version` pairs `after` resolves and `before` does not.
export function addedPackages(manager: Manager, before: string, after: string): string[] {
  const key = ([name, version]: [string, string]) => `${name}@${version}`;
  const existing = new Set(before ? resolvedPackages(manager, before).map(key) : []);
  return [...new Set(resolvedPackages(manager, after).map(key))].filter((entry) => !existing.has(entry)).sort();
}

interface NpmV1Entry {
  version?: string;
  dependencies?: Record<string, NpmV1Entry>;
}

function collectNpmV1(tree: Record<string, NpmV1Entry>, found: Array<[string, string]>): void {
  for (const [key, entry] of Object.entries(tree)) {
    if (entry.version) {
      found.push([key, entry.version.replace(/^npm:.*@/, "")]);
    }
    if (entry.dependencies) {
      collectNpmV1(entry.dependencies, found);
    }
  }
}

export function vulnerableVersions(versions: string[], range: string): string[] {
  return versions.filter((version) => Bun.semver.satisfies(version, range));
}

// The raised spec for a direct dependency whose declared range excludes the
// patched version, keeping its operator. Throws instead of crossing a release
// line, so a direct dependency never moves to a new major version.
export function raiseSpec(spec: string, patched: string, where: string): string {
  const match = SIMPLE_SPEC.exec(spec.trim());
  if (!match) {
    throw new FixError(`the direct dependency range ${spec} in ${where} cannot be raised automatically`, "policy");
  }
  const [, operator = "", current] = match;
  if (releaseLine(current) !== releaseLine(patched)) {
    throw new FixError(
      `the patched version ${patched} is a new major version of a direct dependency (${spec} in ${where})`,
      "policy",
    );
  }
  return `${operator}${patched}`;
}

interface PackageJson {
  [field: string]: unknown;
  scripts?: Record<string, string>;
  overrides?: Record<string, unknown>;
  resolutions?: Record<string, unknown>;
  pnpm?: { overrides?: Record<string, unknown> };
}

export function readJson(text: string): PackageJson {
  return JSON.parse(text) as PackageJson;
}

function overrideTargets(key: string): string {
  // "a>b@1" targets b; "@scope/b@<2" targets @scope/b.
  const last = key.split(">").at(-1) ?? key;
  return splitNameVersion(last)?.[0] ?? last;
}

export function hasOverrideFor(overrides: Record<string, unknown> | undefined, name: string): boolean {
  if (!overrides) {
    return false;
  }
  return Object.entries(overrides).some(
    ([key, value]) =>
      overrideTargets(key) === name ||
      (typeof value === "object" && value !== null && hasOverrideFor(value as Record<string, unknown>, name)),
  );
}

// Adds one entry to the `overrides` block of pnpm-workspace.yaml as text, so
// the file's comments and layout survive. Each entry carries the comment the
// repositories' convention asks for: why it exists and when it can go.
export function addPnpmWorkspaceOverride(
  original: string,
  key: string,
  value: string,
  comment: string,
): string {
  const entry = [...wrapComment(comment, "  # "), `  ${yamlQuote(key)}: ${yamlQuote(value)}`];
  const lines = original === "" ? [] : original.replace(/\n$/, "").split("\n");
  const start = lines.findIndex((line) => /^overrides:\s*(#.*)?$/.test(line));
  if (start < 0) {
    if (lines.some((line) => /^overrides:/.test(line))) {
      throw new FixError("the overrides key in pnpm-workspace.yaml is not a block mapping", "policy");
    }
    const separator = lines.length > 0 ? [""] : [];
    return [...lines, ...separator, "overrides:", ...entry, ""].join("\n");
  }
  let end = lines.findIndex((line, index) => index > start && /^[^\s#]/.test(line));
  if (end < 0) {
    end = lines.length;
  }
  // Blank lines and column-0 comments ahead of the next key belong to it.
  while (end - 1 > start && (lines[end - 1].trim() === "" || lines[end - 1].startsWith("#"))) {
    end--;
  }
  const separator = end - 1 > start ? [""] : [];
  lines.splice(end, 0, ...separator, ...entry);
  return `${lines.join("\n")}\n`;
}

export interface Runner {
  run: (command: string[], cwd: string) => boolean;
  read: (path: string) => string | null;
  write: (path: string, content: string | null) => void;
  trackedFiles: (dir: string) => string[];
  log: (message: string) => void;
  // When the registry published `name@version`; null when it cannot say.
  releaseTime: (name: string, version: string) => Promise<Date | null>;
  // Why the young `name@version` may not skip the release age on provenance
  // grounds, or null when it may. Without it nothing skips the release age.
  provenance?: (name: string, version: string) => Promise<string | null>;
}

function projectPath(project: Project, file: string): string {
  return project.dir ? `${project.dir}/${file}` : file;
}

function packageJsonFiles(project: Project, runner: Runner): string[] {
  return runner
    .trackedFiles(project.dir)
    .filter((path) => basename(path) === "package.json" && !path.includes("node_modules/"));
}

interface DirectSpec {
  file: string;
  field: (typeof DEPENDENCY_FIELDS)[number];
  spec: string;
}

function directSpecs(project: Project, name: string, runner: Runner): DirectSpec[] {
  const specs: DirectSpec[] = [];
  for (const file of packageJsonFiles(project, runner)) {
    const manifest = readJson(runner.read(file) ?? "{}");
    for (const field of DEPENDENCY_FIELDS) {
      const spec = (manifest[field] as Record<string, string> | undefined)?.[name];
      if (typeof spec === "string") {
        specs.push({ file, field, spec });
      }
    }
  }
  return specs;
}

function currentVersions(project: Project, name: string, runner: Runner): string[] {
  return resolvedVersions(project.manager, runner.read(project.lockfile) ?? "", name);
}

function pnpmMajor(project: Project, runner: Runner): number {
  const declared = readJson(runner.read(projectPath(project, "package.json")) ?? "{}").packageManager;
  const match = typeof declared === "string" ? /^pnpm@(\d+)/.exec(declared) : null;
  return match ? Number(match[1]) : 11;
}

function isPnpmWorkspace(project: Project, runner: Runner): boolean {
  const text = runner.read(projectPath(project, "pnpm-workspace.yaml"));
  const parsed = text ? (Bun.YAML.parse(text) as { packages?: unknown[] } | null) : null;
  return Array.isArray(parsed?.packages) && parsed.packages.length > 0;
}

function lockfileOnlyInstall(project: Project): string[] {
  switch (project.manager) {
    case "pnpm":
      // pnpm freezes the lockfile by default when CI is set.
      return ["pnpm", "install", "--lockfile-only", "--no-frozen-lockfile"];
    case "npm":
      return ["npm", "install", "--package-lock-only", "--ignore-scripts"];
    case "bun":
      return ["bun", "install", "--lockfile-only"];
  }
}

function mustRun(command: string[], project: Project, runner: Runner): void {
  if (!runner.run(command, project.dir || ".")) {
    throw new FixError(`\`${command.join(" ")}\` failed`, "transient");
  }
}

// The last package in a bun.lock key: "a/@scope/b" is "@scope/b".
export function bunKeyPackage(key: string): string {
  const segments = key.split("/");
  const last = segments.at(-1) ?? key;
  const scope = segments.at(-2);
  return scope?.startsWith("@") ? `${scope}/${last}` : last;
}

// Removes every bun.lock "packages" entry for `name`, one entry per line, so
// the next install resolves it again.
export function dropBunLockEntries(lock: string, name: string): string {
  return lock
    .split("\n")
    .filter((line) => {
      const key = /^ {4}"([^"]+)": \[/.exec(line)?.[1];
      return !(key && bunKeyPackage(key) === name);
    })
    .join("\n");
}

// Step 1: re-resolve the package inside the ranges already declared. bun has
// no transitive update (`bun update` adds the package as a direct
// dependency), so its lockfile entries are dropped and resolved again.
function updateWithinRanges(project: Project, name: string, runner: Runner): void {
  switch (project.manager) {
    case "pnpm": {
      const recursive = isPnpmWorkspace(project, runner) ? ["--recursive"] : [];
      mustRun(
        ["pnpm", "update", ...recursive, name, "--depth", PNPM_UPDATE_DEPTH, "--lockfile-only"],
        project,
        runner,
      );
      return;
    }
    case "npm":
      mustRun(["npm", "update", name, "--package-lock-only", "--ignore-scripts"], project, runner);
      return;
    case "bun": {
      const lock = runner.read(project.lockfile) ?? "";
      runner.write(project.lockfile, dropBunLockEntries(lock, name));
      mustRun(lockfileOnlyInstall(project), project, runner);
      return;
    }
  }
}

// Step 2: raise a direct dependency's declared range that excludes the
// patched version, within its release line.
function raiseDirectRanges(
  project: Project,
  name: string,
  range: string,
  patched: string,
  runner: Runner,
): string[] {
  const raised: string[] = [];
  for (const { file, field, spec } of directSpecs(project, name, runner)) {
    if (Bun.semver.satisfies(patched, spec)) {
      continue;
    }
    // A range that starts outside the vulnerable range (a newer major
    // version, say) is not the vulnerable copy.
    const lowest = SIMPLE_SPEC.exec(spec.trim())?.[2];
    if (lowest && !Bun.semver.satisfies(lowest, range)) {
      continue;
    }
    const next = raiseSpec(spec, patched, file);
    const original = runner.read(file) ?? "{}";
    const manifest = readJson(original);
    (manifest[field] as Record<string, string>)[name] = next;
    runner.write(file, writeJson(original, manifest));
    raised.push(`${spec} to ${next} in ${file}`);
  }
  if (raised.length > 0) {
    mustRun(lockfileOnlyInstall(project), project, runner);
  }
  return raised;
}

// Step 3: an override scoped to the vulnerable range. bun reads only a bare
// package name as an override key, so there it applies to every copy, and it
// is added only when every resolved copy is vulnerable and none is direct.
function addOverride(
  project: Project,
  alert: AlertNode,
  range: string,
  patched: string,
  runner: Runner,
): string {
  const name = alert.securityVulnerability?.package.name ?? "";
  const ghsaId = alert.securityAdvisory?.ghsaId ?? "the advisory";
  const value = `^${patched}`;
  const manifestPath = projectPath(project, "package.json");
  const manifestText = runner.read(manifestPath);
  if (manifestText === null) {
    throw new FixError(`${manifestPath} does not exist, so no override can be added`, "policy");
  }
  const manifest = readJson(manifestText);

  if (project.manager === "pnpm") {
    const workspacePath = projectPath(project, "pnpm-workspace.yaml");
    const workspaceText = runner.read(workspacePath);
    const workspace = workspaceText
      ? (Bun.YAML.parse(workspaceText) as { overrides?: Record<string, unknown> } | null)
      : null;
    if (hasOverrideFor(workspace?.overrides, name) || hasOverrideFor(manifest.pnpm?.overrides, name)) {
      throw new FixError(`an override for ${name} already exists; adjust it by hand`);
    }
    const key = `${name}@${range}`;
    // pnpm 11 reads overrides only from pnpm-workspace.yaml; earlier
    // versions also read the pnpm field of package.json.
    if (workspaceText !== null || pnpmMajor(project, runner) >= 10) {
      const updated = addPnpmWorkspaceOverride(
        workspaceText ?? "",
        key,
        value,
        `${ghsaId}: an update within the declared version ranges leaves ${name} in the vulnerable range ${range}. Remove once every dependent resolves ${name} ${value} on its own.`,
      );
      const check = Bun.YAML.parse(updated) as { overrides?: Record<string, unknown> } | null;
      if (check?.overrides?.[key] !== value) {
        throw new FixError("the override could not be written to pnpm-workspace.yaml", "policy");
      }
      runner.write(workspacePath, updated);
      mustRun(lockfileOnlyInstall(project), project, runner);
      return `added the override ${key}: ${value} to ${workspacePath}`;
    }
    manifest.pnpm = { ...manifest.pnpm, overrides: { ...manifest.pnpm?.overrides, [key]: value } };
    runner.write(manifestPath, writeJson(manifestText, manifest));
    mustRun(lockfileOnlyInstall(project), project, runner);
    return `added the override ${key}: ${value} to ${manifestPath}`;
  }

  if (hasOverrideFor(manifest.overrides, name) || hasOverrideFor(manifest.resolutions, name)) {
    throw new FixError(`an override for ${name} already exists in ${manifestPath}; adjust it by hand`);
  }
  let key = `${name}@${range}`;
  if (project.manager === "bun") {
    const versions = currentVersions(project, name, runner);
    if (directSpecs(project, name, runner).length > 0) {
      throw new FixError(
        `${name} is also a direct dependency, and a bun override cannot be scoped to the vulnerable range`,
      );
    }
    if (vulnerableVersions(versions, range).length !== versions.length) {
      throw new FixError(
        `${name} also resolves outside the vulnerable range, and a bun override cannot be scoped to it`,
      );
    }
    key = name;
  }
  manifest.overrides = { ...manifest.overrides, [key]: value };
  runner.write(manifestPath, writeJson(manifestText, manifest));
  mustRun(lockfileOnlyInstall(project), project, runner);
  return `added the override ${key}: ${value} to ${manifestPath}`;
}

interface PnpmLock {
  importers?: Record<string, Partial<Record<(typeof DEPENDENCY_FIELDS)[number], Record<string, { version?: string }>>>>;
  packages?: Record<string, { peerDependencies?: Record<string, string> } | null>;
}

// Whether pnpm installed `name` only to satisfy another package's peer
// dependency (autoInstallPeers). pnpm keeps such a peer at the version the
// lockfile already holds: neither `pnpm update` nor an override moves it.
export function isAutoInstalledPeer(lock: string, name: string): boolean {
  const parsed = Bun.YAML.parse(lock) as PnpmLock | null;
  const declared = Object.values(parsed?.importers ?? {}).some((importer) =>
    DEPENDENCY_FIELDS.some((field) => importer?.[field]?.[name] !== undefined),
  );
  const peer = Object.values(parsed?.packages ?? {}).some((entry) => entry?.peerDependencies?.[name] !== undefined);
  return peer && !declared;
}

// Whether a production dependency of the root project brings in `name` as a
// peer: pnpm writes each resolved peer into the dependent's version suffix.
function peerOfProductionDependency(lock: string, name: string): boolean {
  const parsed = Bun.YAML.parse(lock) as PnpmLock | null;
  return Object.values(parsed?.importers?.["."]?.dependencies ?? {}).some((entry) =>
    (entry?.version ?? "").includes(`(${name}@`),
  );
}

// Step 3 for an auto-installed peer: declare it as a direct dependency of the
// root project, in the field of the dependency that needs it, from the
// patched version up. In a workspace the peer belongs to whichever package
// uses it, so that case is left to a person.
function declarePeer(project: Project, name: string, patched: string, runner: Runner): string {
  if (isPnpmWorkspace(project, runner)) {
    throw new FixError(
      `${name} is an auto-installed peer dependency in a pnpm workspace; declare it in the package that uses it`,
    );
  }
  const production = peerOfProductionDependency(runner.read(project.lockfile) ?? "", name);
  mustRun(
    ["pnpm", "add", ...(production ? [] : ["--save-dev"]), `${name}@^${patched}`, "--lockfile-only"],
    project,
    runner,
  );
  const field = production ? "dependencies" : "devDependencies";
  return `declared the auto-installed peer dependency ${name} in the ${field} of ${projectPath(project, "package.json")}`;
}

function stillVulnerable(project: Project, name: string, range: string, runner: Runner): string[] {
  return vulnerableVersions(currentVersions(project, name, runner), range);
}

export function fixAlert(project: Project, alert: AlertNode, runner: Runner): string {
  const name = alert.securityVulnerability?.package.name ?? "";
  const range = normalizeRange(alert.securityVulnerability?.vulnerableVersionRange ?? "");
  const patched = alert.securityVulnerability?.firstPatchedVersion?.identifier ?? "";

  updateWithinRanges(project, name, runner);
  if (stillVulnerable(project, name, range, runner).length === 0) {
    return `updated ${name} within the declared version ranges`;
  }
  const raised = raiseDirectRanges(project, name, range, patched, runner);
  if (raised.length > 0 && stillVulnerable(project, name, range, runner).length === 0) {
    return `raised the direct dependency range ${raised.join(", ")}`;
  }
  if (project.manager === "pnpm" && isAutoInstalledPeer(runner.read(project.lockfile) ?? "", name)) {
    const declared = declarePeer(project, name, patched, runner);
    const remaining = stillVulnerable(project, name, range, runner);
    if (remaining.length > 0) {
      throw new FixError(`${project.lockfile} still resolves ${name} ${remaining.join(", ")} after declaring it`);
    }
    return raised.length > 0 ? `raised the direct dependency range ${raised.join(", ")}, and ${declared}` : declared;
  }
  const override = addOverride(project, alert, range, patched, runner);
  const remaining = stillVulnerable(project, name, range, runner);
  if (remaining.length > 0) {
    throw new FixError(`${project.lockfile} still resolves ${name} ${remaining.join(", ")} after the override`);
  }
  return raised.length > 0 ? `raised the direct dependency range ${raised.join(", ")}, and ${override}` : override;
}

function snapshot(project: Project, runner: Runner): Map<string, string | null> {
  const files = new Map<string, string | null>();
  for (const path of [
    project.lockfile,
    projectPath(project, "pnpm-workspace.yaml"),
    ...packageJsonFiles(project, runner),
  ]) {
    files.set(path, runner.read(path));
  }
  return files;
}

function restore(files: Map<string, string | null>, runner: Runner): void {
  for (const [path, content] of files) {
    runner.write(path, content);
  }
}

function fullInstall(project: Project): string[] {
  switch (project.manager) {
    case "pnpm":
      return ["pnpm", "install", "--frozen-lockfile"];
    case "npm":
      return ["npm", "ci"];
    case "bun":
      return ["bun", "install", "--frozen-lockfile"];
  }
}

function outcome(
  alert: AlertNode,
  status: FixOutcome["status"],
  detail: string,
  escalate = false,
  waiting = false,
): FixOutcome {
  return {
    number: alert.number,
    ghsaId: alert.securityAdvisory?.ghsaId ?? "",
    packageName: alert.securityVulnerability?.package.name ?? "",
    manifestPath: alert.vulnerableManifestPath,
    status,
    detail,
    ...(escalate ? { escalate } : {}),
    ...(waiting ? { waiting } : {}),
  };
}

// Alerts whose project cannot be fixed at all, before any command runs.
export function precheck(alert: AlertNode, exists: (path: string) => boolean): Project | string {
  const vulnerability = alert.securityVulnerability;
  if (!vulnerability) {
    return "the alert carries no package details";
  }
  if (vulnerability.package.ecosystem !== "NPM") {
    return `the fixer handles npm, pnpm and bun lockfiles only, not ${vulnerability.package.ecosystem.toLowerCase()}`;
  }
  return locateProject(alert.vulnerableManifestPath, exists);
}

// The deterministic fix pull request merges without a person, so a fix never
// brings in a version younger than the organisation's three-day minimum
// package age, the window in which registry malware is usually found and
// pulled.
export const MIN_RELEASE_AGE_MINUTES = 3 * 24 * 60;

export interface ReleaseAgeHold {
  detail: string;
  // The only obstacle is time: a later run retries once the version is old
  // enough, so the alert needs no person yet.
  waiting: boolean;
}

// Why to hold the fix back when a package version it adds is younger than
// the floor, or its publish time cannot be read; null when every added
// version is old enough.
export async function youngestAdded(added: string[], runner: Runner, now: Date): Promise<ReleaseAgeHold | null> {
  const times = await Promise.all(
    added.map(async (entry) => {
      const [name, version] = splitNameVersion(entry) ?? [entry, ""];
      return { entry, published: await runner.releaseTime(name, version) };
    }),
  );
  const unknown = times.find(({ published }) => published === null);
  if (unknown) {
    return {
      detail: `the publish time of ${unknown.entry} could not be read from the registry, so its age is unconfirmed; the next run tries again`,
      waiting: false,
    };
  }
  const floor = now.getTime() - MIN_RELEASE_AGE_MINUTES * 60 * 1000;
  const young = times
    .filter(({ published }) => (published as Date).getTime() > floor)
    .sort((a, b) => (b.published as Date).getTime() - (a.published as Date).getTime())[0];
  if (!young) {
    return null;
  }
  const minutes = Math.max(0, Math.floor((now.getTime() - (young.published as Date).getTime()) / 60000));
  return {
    detail: `${young.entry} was published ${minutes} minutes ago, under the ${MIN_RELEASE_AGE_MINUTES}-minute minimum release age; the next run tries again`,
    waiting: true,
  };
}

// A pnpm workspace's marked exclude entries whose version is now at least
// MIN_RELEASE_AGE_MINUTES old; an unreadable publish time counts as young.
async function agedMarkedExcludes(text: string, runner: Runner, now: Date): Promise<Set<string>> {
  const aged = new Set<string>();
  for (const entry of markedExcludes(text)) {
    const [name, version] = splitNameVersion(entry) ?? ["", ""];
    const published = name ? await runner.releaseTime(name, version) : null;
    if (published && !isYoung(published, now)) {
      aged.add(entry);
    }
  }
  return aged;
}

function isYoung(published: Date, now: Date): boolean {
  return published.getTime() > now.getTime() - MIN_RELEASE_AGE_MINUTES * 60 * 1000;
}

// Marked exclude entries in any workspace that the resolved set holds while
// their version is under the floor or of unreadable age. An unparseable
// workspace counts as holding one, so the caller keeps install and tests out
// of the fixer.
async function youngMarkedResolved(runner: Runner, resolved: Set<string>, now: Date): Promise<string[]> {
  const found: string[] = [];
  for (const path of workspaceFiles(runner)) {
    let entries: string[];
    try {
      entries = markedExcludes(runner.read(path) ?? "");
    } catch {
      found.push(`an unreadable exclusion list in ${path}`);
      continue;
    }
    for (const entry of entries) {
      if (!resolved.has(entry)) {
        continue;
      }
      const [name, version] = splitNameVersion(entry) ?? ["", ""];
      const published = name ? await runner.releaseTime(name, version) : null;
      if (!published || isYoung(published, now)) {
        found.push(entry);
      }
    }
  }
  return found;
}

function workspaceFiles(runner: Runner): string[] {
  return runner
    .trackedFiles("")
    .filter((path) => basename(path) === "pnpm-workspace.yaml" && !path.includes("node_modules/"));
}

type FastLane = { entry: string } | { note: string } | null;

// Whether the alert's exact first patched version may skip the release age:
// only when it is younger than the floor, in a pnpm project, and built from
// the same source repository as the package's earlier attested releases.
// pnpm alone records the exemption in the tree (a marked workspace entry), so
// a later run can still tell that the lockfile holds a young version; npm and
// bun keep the hold.
async function fastLane(project: Project, alert: AlertNode, runner: Runner, now: Date): Promise<FastLane> {
  if (project.manager !== "pnpm") {
    return null;
  }
  const name = alert.securityVulnerability?.package.name ?? "";
  const patched = alert.securityVulnerability?.firstPatchedVersion?.identifier ?? "";
  let entry: string;
  try {
    entry = excludeEntry(name, patched);
  } catch {
    return null;
  }
  const published = await runner.releaseTime(name, patched);
  if (!published || !isYoung(published, now)) {
    return null;
  }
  const reason = runner.provenance
    ? await runner.provenance(name, patched)
    : "the fixer cannot compare its provenance here";
  return reason ? { note: `${entry} does not skip the release age: ${reason}` } : { entry };
}

export interface FixOptions {
  report?: FixReport;
  // Whether an advisory's exact fix may skip the release age at all.
  fastLane?: boolean;
}

export interface FixReport {
  // Marked exclude entries removed because their version is old enough.
  pruned: string[];
}

export async function applyFixes(
  alerts: AlertNode[],
  runner: Runner,
  exists: (path: string) => boolean,
  now = new Date(),
  options: FixOptions = {},
): Promise<FixOutcome[]> {
  const fastLaneEnabled = options.fastLane ?? true;
  const outcomes = new Map<number, FixOutcome>();
  const projects = new Map<string, { project: Project; alerts: AlertNode[] }>();
  for (const alert of alerts) {
    const located = precheck(alert, exists);
    if (typeof located === "string") {
      outcomes.set(alert.number, outcome(alert, "unfixed", located));
      continue;
    }
    const group = projects.get(located.lockfile) ?? { project: located, alerts: [] };
    group.alerts.push(alert);
    projects.set(located.lockfile, group);
  }

  // The prune comes before any project snapshot, so a project hold, which
  // restores that snapshot, never undoes it. It rides only with a fix: a
  // run that fixes no alert puts the workspaces back as they were.
  const baseWorkspaces = new Map(workspaceFiles(runner).map((path) => [path, runner.read(path) ?? ""]));
  for (const [path, text] of baseWorkspaces) {
    try {
      const aged = await agedMarkedExcludes(text, runner, now);
      if (aged.size > 0) {
        runner.write(path, dropMarkedExcludes(text, aged));
      }
    } catch (error) {
      runner.log(`Leaving the release age exclusions in ${path} as they are: ${String(error)}`);
    }
  }

  for (const { project, alerts: projectAlerts } of projects.values()) {
    const original = snapshot(project, runner);
    const originalLock = original.get(project.lockfile) ?? "";
    const workspacePath = projectPath(project, "pnpm-workspace.yaml");
    const fixed: AlertNode[] = [];
    // Exact name@version entries exempt from the hold, by alert number.
    const exempt = new Map<number, string>();
    // Entries this run wrote into the workspace, as opposed to ones already there.
    const written = new Set<string>();
    const notes: string[] = [];
    // Alerts whose young fix was refused the fast lane on provenance grounds.
    const noted = new Set<number>();
    for (const alert of projectAlerts) {
      const name = alert.securityVulnerability?.package.name ?? "";
      const range = normalizeRange(alert.securityVulnerability?.vulnerableVersionRange ?? "");
      if (vulnerableVersions(resolvedVersions(project.manager, originalLock, name), range).length === 0) {
        outcomes.set(
          alert.number,
          outcome(alert, "unfixed", `${project.lockfile} no longer resolves a vulnerable ${name}; Dependabot closes the alert on its next scan`),
        );
        continue;
      }
      if (!alert.securityVulnerability?.firstPatchedVersion) {
        outcomes.set(alert.number, outcome(alert, "unfixed", "the advisory lists no patched version"));
        continue;
      }
      if (stillVulnerable(project, name, range, runner).length === 0) {
        outcomes.set(alert.number, outcome(alert, "fixed", `resolved by another change in the same pull request`));
        fixed.push(alert);
        continue;
      }
      const lane = fastLaneEnabled ? await fastLane(project, alert, runner, now) : null;
      if (lane && "note" in lane) {
        notes.push(lane.note);
        noted.add(alert.number);
      }
      const before = snapshot(project, runner);
      try {
        if (lane && "entry" in lane && project.manager === "pnpm") {
          const text = runner.read(workspacePath) ?? "";
          const edited = addReleaseAgeExclude(text, lane.entry, excludeComment(alert.securityAdvisory?.ghsaId ?? "", lane.entry));
          if (edited !== text) {
            runner.write(workspacePath, edited);
            written.add(lane.entry);
          }
        }
        outcomes.set(alert.number, outcome(alert, "fixed", fixAlert(project, alert, runner)));
        fixed.push(alert);
        if (lane && "entry" in lane) {
          exempt.set(alert.number, lane.entry);
        }
      } catch (error) {
        restore(before, runner);
        if (lane && "entry" in lane) {
          written.delete(lane.entry);
        }
        const reason =
          error instanceof FixError
            ? error.message
            : error instanceof ExcludeEditError
              ? `the release age exclusion could not be written: ${error.message}`
              : `unexpected error: ${String(error)}`;
        const escalate = error instanceof FixError && error.kind === "judgement";
        outcomes.set(alert.number, outcome(alert, "unfixed", reason, escalate));
      }
    }
    if (fixed.length === 0) {
      continue;
    }
    const finalLock = runner.read(project.lockfile) ?? "";
    const added = addedPackages(project.manager, originalLock, finalLock);
    // An entry exempts only while the final lockfile resolves its exact
    // version, whether this fix added it or another path already held it;
    // a young version the final lockfile resolves never runs in this job.
    const resolved = new Set(resolvedPackages(project.manager, finalLock).map(([name, version]) => `${name}@${version}`));
    for (const [number, entry] of exempt) {
      if (!resolved.has(entry)) {
        exempt.delete(number);
      }
    }
    const exemptEntries = new Set(exempt.values());
    const unused = new Set([...written].filter((entry) => !exemptEntries.has(entry)));
    if (unused.size > 0) {
      try {
        runner.write(workspacePath, dropMarkedExcludes(runner.read(workspacePath) ?? "", unused));
      } catch (error) {
        restore(original, runner);
        for (const alert of fixed) {
          outcomes.set(
            alert.number,
            outcome(alert, "unfixed", `the unused release age exclusion could not be removed: ${String(error)}`),
          );
        }
        continue;
      }
    }
    const young = await youngestAdded(
      added.filter((entry) => !exemptEntries.has(entry)),
      runner,
      now,
    );
    if (young) {
      restore(original, runner);
      const detail = [young.detail, ...notes].join("; ");
      // A provenance refusal is reported, not left waiting: it can be the
      // first sign of a compromised fixing release.
      for (const alert of fixed) {
        outcomes.set(alert.number, outcome(alert, "unfixed", detail, false, young.waiting && !noted.has(alert.number)));
      }
      continue;
    }
    // Whether the project is fast lane is read from the final tree, so a young
    // version an earlier fix exempted and merged is covered as well as this
    // run's own entries.
    const laneEntries = new Set([...exemptEntries, ...(await youngMarkedResolved(runner, resolved, now))]);
    if (laneEntries.size > 0) {
      // A version younger than the floor never runs in this job: no install,
      // no lifecycle script, no test. The pull request's own CI runs them.
      for (const alert of fixed) {
        const current = outcomes.get(alert.number) as FixOutcome;
        const entry = exempt.get(alert.number);
        outcomes.set(alert.number, {
          ...current,
          detail: `${current.detail}; install and tests run in the pull request's CI, not in the fixer, because ${[...laneEntries].join(", ")} is younger than the release age`,
          ...(entry ? { releaseAgeExempt: entry } : {}),
        });
      }
      continue;
    }
    const manifest = readJson(runner.read(projectPath(project, "package.json")) ?? "{}");
    const checks = [fullInstall(project)];
    const script = ["test", "check"].find((name) => manifest.scripts?.[name]);
    if (script) {
      checks.push([project.manager, "run", script]);
    }
    const failed = checks.find((command) => !runner.run(command, project.dir || "."));
    if (failed) {
      restore(original, runner);
      for (const alert of fixed) {
        outcomes.set(
          alert.number,
          outcome(alert, "unfixed", `\`${failed.join(" ")}\` fails in ${project.dir || "the repository root"} after the update`),
        );
      }
    }
  }

  if (![...outcomes.values()].some((o) => o.status === "fixed")) {
    for (const [path, text] of baseWorkspaces) {
      if ((runner.read(path) ?? "") !== text) {
        runner.write(path, text);
      }
    }
  }

  // What the pull request says is read from the final tree: an exempt line
  // only where the final workspace holds the entry, and the pruned entries
  // are those gone from the base.
  const finalMarked = new Set<string>();
  const pruned: string[] = [];
  for (const [path, base] of baseWorkspaces) {
    const finalText = runner.read(path) ?? "";
    const finalEntries = safeMarked(finalText);
    for (const entry of finalEntries) {
      finalMarked.add(`${path}\0${entry}`);
    }
    pruned.push(...safeMarked(base).filter((entry) => !finalEntries.includes(entry)));
  }
  options.report?.pruned.push(...pruned);
  return alerts
    .map((alert) => outcomes.get(alert.number))
    .filter((o): o is FixOutcome => o !== undefined)
    .map((o) => {
      if (!o.releaseAgeExempt) {
        return o;
      }
      const located = precheck(alerts.find((alert) => alert.number === o.number) as AlertNode, exists);
      const keep =
        o.status === "fixed" &&
        typeof located !== "string" &&
        located.manager === "pnpm" &&
        finalMarked.has(`${projectPath(located, "pnpm-workspace.yaml")}\0${o.releaseAgeExempt}`);
      if (keep) {
        return o;
      }
      const { releaseAgeExempt: _, ...rest } = o;
      return rest;
    });
}

function safeMarked(text: string): string[] {
  try {
    return markedExcludes(text);
  } catch {
    return [];
  }
}

// The version each importer resolves for each dependency it declares, keyed
// "<importer>><name>".
export function directVersions(manager: Manager, content: string): Map<string, string> {
  const found = new Map<string, string>();
  if (!content) {
    return found;
  }
  const declared = (entry: Record<string, unknown> | undefined) =>
    DEPENDENCY_FIELDS.flatMap((field) => {
      const section = entry?.[field];
      return section && typeof section === "object" ? Object.entries(section as Record<string, unknown>) : [];
    });
  if (manager === "pnpm") {
    const lock = Bun.YAML.parse(content) as { importers?: Record<string, Record<string, unknown>> } | null;
    for (const [importer, entry] of Object.entries(lock?.importers ?? {})) {
      for (const [name, info] of declared(entry ?? undefined)) {
        const version = String((info as { version?: unknown } | null)?.version ?? "").replace(/\(.*$/, "");
        if (SEMVER.test(version)) {
          found.set(`${importer}>${name}`, version);
        }
      }
    }
  } else if (manager === "npm") {
    const lock = JSON.parse(content) as { packages?: Record<string, Record<string, unknown>> };
    const packages = lock.packages ?? {};
    for (const [importer, entry] of Object.entries(packages)) {
      if (importer.includes("node_modules/")) {
        continue;
      }
      for (const [name] of declared(entry)) {
        const nested = packages[`${importer ? `${importer}/` : ""}node_modules/${name}`] ?? packages[`node_modules/${name}`];
        const version = typeof nested?.version === "string" ? nested.version : "";
        if (SEMVER.test(version)) {
          found.set(`${importer}>${name}`, version);
        }
      }
    }
  } else {
    const lock = Bun.JSONC.parse(content) as {
      workspaces?: Record<string, Record<string, unknown>>;
      packages?: Record<string, unknown[]>;
    };
    for (const [importer, entry] of Object.entries(lock.workspaces ?? {})) {
      const workspaceName = typeof entry?.name === "string" ? entry.name : "";
      for (const [name] of declared(entry)) {
        const package_ = lock.packages?.[`${workspaceName}/${name}`] ?? lock.packages?.[name];
        const version = typeof package_?.[0] === "string" ? (splitNameVersion(package_[0])?.[1] ?? "") : "";
        if (SEMVER.test(version)) {
          found.set(`${importer}>${name}`, version);
        }
      }
    }
  }
  return found;
}

// One project's files for the model and the validators: the tracked
// manifests and pnpm-workspace.yaml as given, plus what the lockfile says.
export function contextProject(
  project: Project,
  manifests: Record<string, string>,
  workspace: string | null,
  lock: string,
  alerts: ContextAlert[],
): ContextProject {
  let pnpm = 11;
  try {
    const declared = (JSON.parse(manifests[projectPath(project, "package.json")] ?? "{}") as PackageJson).packageManager;
    const match = typeof declared === "string" ? /^pnpm@(\d+)/.exec(declared) : null;
    pnpm = match ? Number(match[1]) : pnpm;
  } catch {
    // An unparsable root manifest keeps the default.
  }
  const packages = lock ? resolvedPackages(project.manager, lock) : [];
  const graph = lock ? dependencyGraph(project.manager, lock) : new Map<string, Set<string>>();
  return {
    dir: project.dir,
    manager: project.manager,
    lockfile: project.lockfile,
    pnpmMajor: pnpm,
    manifests,
    workspace,
    lockNames: [...new Set(packages.map(([name]) => name))].sort(),
    reaching: [...reachingPackages(graph, alerts.map((alert) => alert.package))].sort(),
    alerts,
    why: "",
  };
}

function readProjectFiles(project: Project, runner: Runner) {
  const manifests: Record<string, string> = {};
  for (const file of packageJsonFiles(project, runner)) {
    const text = runner.read(file);
    if (text !== null) {
      manifests[file] = text;
    }
  }
  return {
    manifests,
    workspace: runner.read(projectPath(project, "pnpm-workspace.yaml")),
    lock: runner.read(project.lockfile) ?? "",
  };
}

function rangeAlert(name: string, range: string): AlertNode {
  return { securityVulnerability: { package: { name }, vulnerableVersionRange: range } } as AlertNode;
}

function resolvesVulnerable(manager: Manager, lock: string, alert: ContextAlert): boolean {
  return vulnerableVersions(resolvedVersions(manager, lock, alert.package), normalizeRange(alert.vulnerableRange)).length > 0;
}

// Validates and applies one project's proposed edits on the clean base, then
// proves them without running any package script: the lockfile resolves,
// nothing regresses, at least one escalated alert resolves, every edit is
// needed and every added version is old enough. Throws EditRejected or
// FixError; the caller restores.
async function resolveProjectEdits(
  project: Project,
  entry: ContextProject,
  rawEdits: unknown,
  ranges: AlertNode[],
  runner: Runner,
  now: Date,
): Promise<{ accepted: Set<number>; files: string[]; lock: string }> {
  const base = readProjectFiles(project, runner);
  const view = viewFromContext(contextProject(project, base.manifests, base.workspace, base.lock, entry.alerts));
  const edits = validateEdits(rawEdits, view);
  const baseFiles: Record<string, string | null> = {
    ...base.manifests,
    [projectPath(project, "pnpm-workspace.yaml")]: base.workspace,
  };
  const resolve = (subset: Edit[]): { lock: string | null; changed: string[] } => {
    const changed = applyEdits(view, baseFiles, subset);
    for (const [path, content] of Object.entries({ ...baseFiles, ...changed })) {
      runner.write(path, content);
    }
    runner.write(project.lockfile, base.lock);
    const ok = runner.run(lockfileOnlyInstall(project), project.dir || ".");
    return { lock: ok ? (runner.read(project.lockfile) ?? "") : null, changed: Object.keys(changed) };
  };

  const full = resolve(edits);
  if (full.lock === null) {
    throw new FixError(`\`${lockfileOnlyInstall(project).join(" ")}\` failed`, "transient");
  }
  const lock = full.lock;
  const accepted = entry.alerts.filter((alert) => !resolvesVulnerable(project.manager, lock, alert));
  if (accepted.length === 0) {
    throw new EditRejected("unresolved");
  }
  const violations = effectViolations(
    resolvedPackages(project.manager, base.lock),
    resolvedPackages(project.manager, lock),
    directVersions(project.manager, base.lock),
    directVersions(project.manager, lock),
    ranges,
    [],
  );
  if (violations.length > 0) {
    throw new EditRejected(violations[0]);
  }
  const resolved = snapshot(project, runner);
  if (edits.length > 1) {
    for (let index = 0; index < edits.length; index++) {
      const without = resolve(edits.filter((_, other) => other !== index));
      if (without.lock !== null && accepted.every((alert) => !resolvesVulnerable(project.manager, without.lock as string, alert))) {
        throw new EditRejected("unneeded", index);
      }
    }
    restore(resolved, runner);
  }
  if (await youngestAdded(addedPackages(project.manager, base.lock, lock), runner, now)) {
    throw new EditRejected("young");
  }
  return {
    accepted: new Set(accepted.map((alert) => alert.number)),
    files: [...new Set([...full.changed, project.lockfile])].sort(),
    lock,
  };
}

// Installs and tests one resolved project. Throws EditRejected when a
// command fails or a script changes an approved file.
function verifyProject(project: Project, runner: Runner): void {
  const approved = snapshot(project, runner);
  const manifest = readJson(runner.read(projectPath(project, "package.json")) ?? "{}");
  const checks = [fullInstall(project)];
  const script = ["test", "check"].find((name) => manifest.scripts?.[name]);
  if (script) {
    checks.push([project.manager, "run", script]);
  }
  if (checks.some((command) => !runner.run(command, project.dir || "."))) {
    throw new EditRejected("command");
  }
  const after = snapshot(project, runner);
  for (const [path, content] of approved) {
    if (after.get(path) !== content) {
      throw new EditRejected("changed");
    }
  }
}

// A proposal after the script-free stage: final outcomes for the projects it
// rejected, provisional "fixed" outcomes for the projects still to install
// and test, each pending project's base files for a restore, and the
// SHA-256 of each pending lockfile as the lockfile-only install wrote it.
export interface ResolvedProposal {
  model: string;
  outcomes: FixOutcome[];
  rule: Rule | "";
  pending: Array<{ lockfile: string; files: string[]; original: Record<string, string | null> }>;
  lockfiles: Record<string, string>;
}

function projectOf(context: AgentContext, lockfile: string): Project {
  const entry = context.projects.find((candidate) => candidate.lockfile === lockfile);
  if (!entry) {
    throw new Error(`${lockfile} is not an escalated project`);
  }
  return { dir: entry.dir, manager: entry.manager, lockfile: entry.lockfile };
}

function rejectProject(resolved: ResolvedProposal, entry: ContextProject, rule: Rule): void {
  resolved.rule ||= rule;
  for (const outcome of resolved.outcomes) {
    if (entry.alerts.some((alert) => alert.number === outcome.number)) {
      outcome.status = "unfixed";
      outcome.detail = `the model-proposed edits were not used: ${RULES[rule]}`;
      delete outcome.model;
    }
  }
}

// The script-free stage: validates and resolves each project's edits on the
// clean base. A project whose edits fail any check is restored and reports
// the rule it broke; outcomes cover exactly the escalated alerts.
export async function resolveProposal(
  context: AgentContext,
  proposal: Proposal,
  runner: Runner,
  now = new Date(),
): Promise<ResolvedProposal> {
  const resolved: ResolvedProposal = { model: proposal.model, outcomes: [], rule: "", pending: [], lockfiles: {} };
  const ranges = context.ranges.map(([name, range]) => rangeAlert(name, range));
  for (const entry of context.projects) {
    const project: Project = { dir: entry.dir, manager: entry.manager, lockfile: entry.lockfile };
    const record = (alert: ContextAlert, fixed: boolean, detail: string) =>
      resolved.outcomes.push({
        number: alert.number,
        ghsaId: alert.ghsaId,
        packageName: alert.package,
        manifestPath: alert.manifestPath,
        status: fixed ? "fixed" : "unfixed",
        detail,
        ...(fixed ? { model: proposal.model } : {}),
      });
    const proposed = proposal.projects.find((candidate) => candidate.lockfile === entry.lockfile);
    if (!proposed) {
      entry.alerts.forEach((alert) => record(alert, false, "the model proposed no edits for this project"));
      continue;
    }
    const original = snapshot(project, runner);
    try {
      runner.log(`Applying ${proposed.edits.length} model-proposed edit(s) in ${entry.lockfile}`);
      const result = await resolveProjectEdits(project, entry, proposed.edits, ranges, runner, now);
      resolved.pending.push({ lockfile: entry.lockfile, files: result.files, original: Object.fromEntries(original) });
      resolved.lockfiles[entry.lockfile] = sha256(result.lock);
      for (const alert of entry.alerts) {
        const fixed = result.accepted.has(alert.number);
        record(alert, fixed, fixed ? "applied the model-proposed dependency edits" : "the model-proposed edits leave it vulnerable");
      }
    } catch (error) {
      restore(original, runner);
      if (!(error instanceof EditRejected || error instanceof FixError)) {
        throw error;
      }
      const rule: Rule = error instanceof EditRejected ? error.rule : "command";
      resolved.rule ||= rule;
      runner.log(`Rejected the edits for ${entry.lockfile}: ${RULES[rule]}`);
      entry.alerts.forEach((alert) => record(alert, false, `the model-proposed edits were not used: ${RULES[rule]}`));
    }
  }
  return resolved;
}

// The stage that runs package scripts: installs and tests each resolved
// project. A project that fails is restored to its base files and reports
// the rule it broke. Every kept project's files are checked once more after
// all scripts ran, since a later project's scripts can reach them.
export function verifyProposal(
  context: AgentContext,
  resolved: ResolvedProposal,
  runner: Runner,
): { outcomes: FixOutcome[]; files: string[]; rule: Rule | "" } {
  const kept: Array<{
    project: Project;
    files: string[];
    approved: Map<string, string | null>;
    original: Record<string, string | null>;
  }> = [];
  for (const pending of resolved.pending) {
    const project = projectOf(context, pending.lockfile);
    const entry = context.projects.find((candidate) => candidate.lockfile === pending.lockfile) as ContextProject;
    const approved = snapshot(project, runner);
    try {
      verifyProject(project, runner);
      kept.push({ project, files: pending.files, approved, original: pending.original });
    } catch (error) {
      restore(new Map(Object.entries(pending.original)), runner);
      if (!(error instanceof EditRejected)) {
        throw error;
      }
      runner.log(`Rejected the edits for ${pending.lockfile}: ${RULES[error.rule]}`);
      rejectProject(resolved, entry, error.rule);
    }
  }
  const files: string[] = [];
  for (const { project, files: changed, approved, original } of kept) {
    const after = snapshot(project, runner);
    if ([...approved].some(([path, content]) => after.get(path) !== content)) {
      restore(new Map(Object.entries(original)), runner);
      rejectProject(resolved, context.projects.find((candidate) => candidate.lockfile === project.lockfile) as ContextProject, "changed");
      continue;
    }
    files.push(...changed);
  }
  return { outcomes: resolved.outcomes, files: files.sort(), rule: resolved.rule };
}

// Both stages in one call.
export async function applyProposal(
  context: AgentContext,
  proposal: Proposal,
  runner: Runner,
  now = new Date(),
): Promise<{ outcomes: FixOutcome[]; files: string[]; rule: Rule | "" }> {
  return verifyProposal(context, await resolveProposal(context, proposal, runner, now), runner);
}

function git(args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { stderr: "inherit" });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed`);
  }
  return result.stdout.toString();
}

// The environment for the repository's install and test scripts, without the
// runner's command files and service tokens, so a script cannot set a step
// output, an environment variable or PATH for a later step or job.
export function childEnvironment(env: Record<string, string | undefined>): Record<string, string> {
  const withheld = /^(GITHUB_(OUTPUT|ENV|PATH|STATE|STEP_SUMMARY)|ACTIONS_.*)$/;
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && !withheld.test(entry[0])),
  );
}

export const workingTreeRunner: Runner = {
  run(command, cwd) {
    // This repository's run logs are public and its alerts are not, so the
    // log names the tool and its exit status only: a package manager's
    // arguments and output name the packages being fixed.
    // CI=true keeps test runners such as Vitest out of watch mode.
    const result = Bun.spawnSync(command, {
      cwd,
      env: { ...childEnvironment(process.env), CI: "true" },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: 20 * 60 * 1000,
    });
    console.log(`$ ${command[0]} ${command[1] ?? ""}: exit ${result.exitCode}`);
    return result.exitCode === 0;
  },
  read(path) {
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  },
  write(path, content) {
    if (content === null) {
      rmSync(path, { force: true });
      return;
    }
    writeFileSync(path, content);
  },
  trackedFiles(dir) {
    return git(["ls-files", "-z", "--", dir || "."]).split("\0").filter(Boolean);
  },
  log: console.log,
  async releaseTime(name, version) {
    const published = (await registryDocument(name))?.time[version];
    return published ? new Date(published) : null;
  },
  async provenance(name, version) {
    const doc = await registryDocument(name);
    return doc ? provenanceHold(name, version, doc, readAttestations) : `the registry document of ${name} could not be read`;
  },
};

const registryDocumentCache = new Map<string, Promise<PackageDocument | null>>();

// The publish times and attestation URLs of a package's registry document:
// one request per package, shared by every version of it.
function registryDocument(name: string): Promise<PackageDocument | null> {
  let doc = registryDocumentCache.get(name);
  if (!doc) {
    doc = (async () => {
      try {
        const response = await fetch(`https://registry.npmjs.org/${name.replaceAll("/", "%2f")}`, {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(60_000),
        });
        return response.ok ? packageDocument(await response.json()) : null;
      } catch {
        return null;
      }
    })();
    registryDocumentCache.set(name, doc);
  }
  return doc;
}

// One attestation response, with no retry: a slow or failed read holds the
// alert with its reason rather than spend the job's time.
async function readAttestations(url: string): Promise<unknown> {
  const response = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    throw new Error(`${url} answered HTTP ${response.status}`);
  }
  return response.json();
}

// Changed and new files the pull request may carry.
export function changedFiles(status: string): string[] {
  return status
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(3))
    .filter((path) => PUBLISHABLE.has(basename(path)) && !path.includes("node_modules/"))
    .sort();
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function appendFile(variable: string, text: string): void {
  const path = process.env[variable];
  if (path) {
    writeFileSync(path, text, { flag: "a" });
  }
}

// A short digest of a set of alerts, for cache keys that record what a run
// already did with exactly that set.
export function alertSetKey(alerts: AlertNode[]): string {
  const numbers = alerts.map((alert) => alert.number).sort((a, b) => a - b).join(",");
  return new Bun.CryptoHasher("sha256").update(numbers).digest("hex").slice(0, 16);
}

// What a scheduled run has to do, from the alert and pull request lists alone
// and without a checkout: report the unattended alerts, and fix the npm ones
// the open fix pull request does not already cover.
export function gateOutputs(unattended: AlertNode[], uncovered: AlertNode[], now: Date): Record<string, string> {
  const fixable = uncovered.filter((alert) => alert.securityVulnerability?.package.ecosystem === "NPM");
  return {
    "report-count": String(unattended.length),
    "report-key": alertSetKey(unattended),
    "fix-count": String(fixable.length),
    "fix-key": alertSetKey(fixable),
    date: now.toISOString().slice(0, 10),
  };
}

async function gate(): Promise<void> {
  const env: WatchEnvironment = {
    GH_TOKEN: requireEnv("GH_TOKEN"),
    REPO: requireEnv("REPO"),
    MIN_AGE_HOURS: requireEnv("MIN_AGE_HOURS"),
    GITHUB_API_URL: process.env.GITHUB_API_URL,
    GITHUB_GRAPHQL_URL: process.env.GITHUB_GRAPHQL_URL,
  };
  const now = new Date();
  const dependencies = { fetch, now: () => now, log: console.log };
  const alerts = await fetchOpenAlerts(env, dependencies);
  const pulls = alerts.length > 0 ? await fetchOpenPullRequests(env, dependencies) : [];
  const unattended = unattendedAlerts(alerts, pulls, now, Number(env.MIN_AGE_HOURS));
  const outputs = gateOutputs(unattended, uncoveredAlerts(unattended, pulls, env.REPO), now);
  console.log(
    `${alerts.length} open alert(s), ${outputs["report-count"]} without an open pull request, ${outputs["fix-count"]} for the fixer.`,
  );
  appendFile("GITHUB_OUTPUT", `${Object.entries(outputs).map(([key, value]) => `${key}=${value}`).join("\n")}\n`);
}

async function list(): Promise<void> {
  const fixDirectory = requireEnv("FIX_DIRECTORY");
  const env: WatchEnvironment = {
    GH_TOKEN: requireEnv("GH_TOKEN"),
    REPO: requireEnv("REPO"),
    MIN_AGE_HOURS: requireEnv("MIN_AGE_HOURS"),
    GITHUB_API_URL: process.env.GITHUB_API_URL,
    GITHUB_GRAPHQL_URL: process.env.GITHUB_GRAPHQL_URL,
  };
  const dependencies = { fetch, now: () => new Date(), log: console.log };
  const alerts = await fetchOpenAlerts(env, dependencies);
  const pulls = alerts.length > 0 ? await fetchOpenPullRequests(env, dependencies) : [];
  const unattended = unattendedAlerts(alerts, pulls, new Date(), Number(env.MIN_AGE_HOURS));
  mkdirSync(fixDirectory, { recursive: true });
  writeFileSync(join(fixDirectory, "alerts.json"), JSON.stringify(unattended, null, 2));

  const projects = unattended
    .map((alert) => precheck(alert, existsSync))
    .filter((project): project is Project => typeof project !== "string");
  const pnpmProject = projects.find((project) => project.manager === "pnpm");
  let pnpmPackageJson = "";
  let pnpmVersion = "";
  if (pnpmProject) {
    pnpmPackageJson = projectPath(pnpmProject, "package.json");
    const declared = readJson(workingTreeRunner.read(pnpmPackageJson) ?? "{}").packageManager;
    // pnpm/action-setup reads packageManager itself and fails when a version
    // is passed as well, so a version is named only when the field is absent.
    pnpmVersion = typeof declared === "string" && declared.startsWith("pnpm@") ? "" : "latest";
  }
  console.log(`${alerts.length} open alert(s), ${unattended.length} without an open pull request.`);
  appendFile(
    "GITHUB_OUTPUT",
    [
      `count=${unattended.length}`,
      `projects=${projects.length}`,
      `pnpm=${pnpmProject ? "true" : "false"}`,
      `pnpm-package-json=${pnpmPackageJson}`,
      `pnpm-version=${pnpmVersion}`,
      "",
    ].join("\n"),
  );
}

// The counts only: this repository's run summaries are public and its alerts
// are not, so each alert's detail goes to the Slack report alone.
function summaryTable(_repo: string, outcomes: FixOutcome[]): string {
  return [
    "### Dependabot alert fixer",
    "",
    countLine(outcomes),
    "",
  ].join("\n");
}

function countLine(outcomes: FixOutcome[]): string {
  const fixed = outcomes.filter((o) => o.status === "fixed").length;
  return `${outcomes.length} alert(s): ${fixed} fixed, ${outcomes.length - fixed} not fixed.`;
}

async function apply(): Promise<void> {
  const fixDirectory = requireEnv("FIX_DIRECTORY");
  const repo = requireEnv("REPO");
  const alerts = (await Bun.file(join(fixDirectory, "alerts.json")).json()) as AlertNode[];
  const report: FixReport = { pruned: [] };
  // Off unless the calling workflow opts in: a caller pinned to an older
  // workflow loads this script from main without that workflow's Socket wait.
  const fastLane = process.env.RELEASE_AGE_FAST_LANE === "true";
  const outcomes = await applyFixes(alerts, workingTreeRunner, existsSync, new Date(), { report, fastLane });
  const files = changedFiles(git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
  const fixedCount = outcomes.filter((o) => o.status === "fixed").length;
  if (fixedCount > 0 && files.length === 0) {
    throw new Error("Alerts were fixed but no lockfile or manifest changed");
  }
  for (const file of files) {
    const target = join(fixDirectory, "files", file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, workingTreeRunner.read(file) ?? "");
  }
  const results: FixResults = {
    baseSha: git(["rev-parse", "HEAD"]).trim(),
    alerts: outcomes,
    files,
    ...(report.pruned.length > 0 ? { pruned: report.pruned } : {}),
  };
  writeFileSync(join(fixDirectory, "results.json"), JSON.stringify(results, null, 2));
  console.log(countLine(outcomes));
  if (files.length > 0) {
    console.log(`${files.length} file(s) changed.`);
  }
  if (report.pruned.length > 0) {
    console.log(`Removed ${report.pruned.length} release age exclusion(s) old enough to drop.`);
  }
  appendFile("GITHUB_STEP_SUMMARY", summaryTable(repo, outcomes));
  appendFile("GITHUB_OUTPUT", `fixed=${fixedCount}\n`);
}

// The longest `why` output kept per alert package.
const WHY_LIMIT = 6_000;

// `pnpm why` or `bun why` for each package, run on a copy of the project's
// base files in a temporary directory, so no install or test change and no
// pnpmfile is read. npm has no lockfile-only equivalent.
function whyOutput(project: Project, files: Record<string, string | null>, packages: string[]): string {
  if (project.manager === "npm") {
    return "";
  }
  const root = mkdtempSync(join(tmpdir(), "agent-why-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      if (content === null) {
        continue;
      }
      const target = join(root, project.dir ? path.slice(project.dir.length + 1) : path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    const workspace = files[projectPath(project, "pnpm-workspace.yaml")];
    const packagesListed = Array.isArray((workspace ? (Bun.YAML.parse(workspace) as { packages?: unknown }) : null)?.packages);
    return packages
      .map((name) => {
        const command =
          project.manager === "pnpm" ? ["pnpm", "why", ...(packagesListed ? ["--recursive"] : []), name] : ["bun", "why", name];
        const result = Bun.spawnSync(command, {
          cwd: root,
          env: { ...childEnvironment(process.env), CI: "true" },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          timeout: 120_000,
        });
        const text = result.stdout.toString().replace(/\x1b\[[0-9;]*m/g, "").trim();
        return `$ ${command.join(" ")}\n${text.length > WHY_LIMIT ? `${text.slice(0, WHY_LIMIT)}\n[truncated]` : text}`;
      })
      .join("\n\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export interface BaseReader {
  // Tracked paths under a directory at the base revision.
  list: (dir: string) => string[];
  read: (path: string) => string | null;
  why: (project: Project, files: Record<string, string | null>, packages: string[]) => string;
}

// context.json for the alerts the deterministic steps escalated, read at the
// base revision; null when none escalated or the prompt would not fit.
export function buildContext(
  repo: string,
  baseSha: string,
  alerts: AlertNode[],
  outcomes: FixOutcome[],
  base: BaseReader,
): AgentContext | null {
  const reasons = new Map(
    outcomes.filter((o) => o.status === "unfixed" && o.escalate).map((o) => [o.number, o.detail]),
  );
  const escalated = alerts.filter((alert) => reasons.has(alert.number));
  if (escalated.length === 0) {
    return null;
  }
  const groups = new Map<string, { project: Project; alerts: ContextAlert[] }>();
  for (const alert of escalated) {
    const project = precheck(alert, (path) => base.read(path) !== null);
    if (typeof project === "string") {
      continue;
    }
    const group = groups.get(project.lockfile) ?? { project, alerts: [] };
    group.alerts.push({
      number: alert.number,
      ghsaId: alert.securityAdvisory?.ghsaId ?? "",
      package: alert.securityVulnerability?.package.name ?? "",
      manifestPath: alert.vulnerableManifestPath,
      vulnerableRange: alert.securityVulnerability?.vulnerableVersionRange ?? "",
      patched: alert.securityVulnerability?.firstPatchedVersion?.identifier ?? "",
      reason: reasons.get(alert.number) ?? "",
    });
    groups.set(project.lockfile, group);
  }
  const projects = [...groups.values()].map(({ project, alerts: projectAlerts }) => {
    const manifests: Record<string, string> = {};
    for (const path of base.list(project.dir)) {
      const text = basename(path) === "package.json" && !path.includes("node_modules/") ? base.read(path) : null;
      if (text !== null) {
        manifests[path] = text;
      }
    }
    const workspace = base.read(projectPath(project, "pnpm-workspace.yaml"));
    const lock = base.read(project.lockfile) ?? "";
    const entry = contextProject(project, manifests, workspace, lock, projectAlerts);
    const files = { ...manifests, [projectPath(project, "pnpm-workspace.yaml")]: workspace, [project.lockfile]: lock };
    entry.why = base.why(project, files, [...new Set(projectAlerts.map((alert) => alert.package))]);
    return entry;
  });
  if (projects.length === 0) {
    return null;
  }
  const context: AgentContext = {
    repo,
    baseSha,
    key: alertSetKey(projects.flatMap((project) => project.alerts.map((alert) => ({ number: alert.number }) as AlertNode))),
    projects,
    ranges: alerts
      .filter((alert) => alert.securityVulnerability?.package.ecosystem === "NPM")
      .map((alert) => [alert.securityVulnerability?.package.name ?? "", alert.securityVulnerability?.vulnerableVersionRange ?? ""]),
  };
  const fits = () => new TextEncoder().encode(buildPrompt(context, [...Object.keys(RULES)] as Rule[])).length <= MAX_PROMPT_BYTES;
  if (!fits()) {
    for (const project of context.projects) {
      project.why = "";
    }
  }
  return fits() ? context : null;
}

// Best effort: any failure leaves escalate-count at 0 with a warning, and
// the deterministic result stands.
async function writeContext(): Promise<void> {
  const fixDirectory = requireEnv("FIX_DIRECTORY");
  const agentDirectory = requireEnv("AGENT_DIRECTORY");
  const repo = requireEnv("REPO");
  let outputs = { "escalate-count": "0", "escalate-key": "", "context-sha256": "" };
  try {
    const results = (await Bun.file(join(fixDirectory, "results.json")).json()) as FixResults;
    const alerts = (await Bun.file(join(fixDirectory, "alerts.json")).json()) as AlertNode[];
    const show = (path: string): string | null => {
      const result = Bun.spawnSync(["git", "show", `${results.baseSha}:${path}`], { stdout: "pipe", stderr: "ignore" });
      return result.exitCode === 0 ? result.stdout.toString() : null;
    };
    const context = buildContext(repo, results.baseSha, alerts, results.alerts, {
      list: (dir) => git(["ls-tree", "-r", "-z", "--name-only", results.baseSha, "--", dir || "."]).split("\0").filter(Boolean),
      read: show,
      why: whyOutput,
    });
    if (context) {
      const text = JSON.stringify(context);
      mkdirSync(agentDirectory, { recursive: true });
      writeFileSync(join(agentDirectory, "context.json"), text);
      outputs = {
        "escalate-count": String(context.projects.reduce((sum, project) => sum + project.alerts.length, 0)),
        "escalate-key": context.key,
        "context-sha256": sha256(text),
      };
      console.log(`${outputs["escalate-count"]} alert(s) escalated for a model-proposed fix.`);
    } else if (results.alerts.some((o) => o.escalate)) {
      console.log("::warning::The escalated alerts' context does not fit the prompt limit; no model call.");
    }
  } catch (error) {
    console.log(`::warning::The model escalation context could not be built: ${error instanceof Error ? error.message : String(error)}`);
  }
  appendFile("GITHUB_OUTPUT", `${Object.entries(outputs).map(([key, value]) => `${key}=${value}`).join("\n")}\n`);
}

function agentInputs(): { agentDirectory: string; context: AgentContext; model: string } {
  const agentDirectory = requireEnv("AGENT_DIRECTORY");
  mkdirSync(agentDirectory, { recursive: true });
  const context = readContext(requireEnv("CONTEXT_FILE"), requireEnv("CONTEXT_SHA256"));
  const model = requireEnv("MODEL");
  if (!isModel(model)) {
    throw new Error("MODEL is not one of the escalation's model ids");
  }
  if (git(["rev-parse", "HEAD"]).trim() !== context.baseSha) {
    throw new Error("The checkout is not the revision the fix job read");
  }
  return { agentDirectory, context, model };
}

// The script-free stage of applying the model's edits to the clean base
// checkout, without any token. Its lockfile-sha256 output is final before
// any package script runs, so publish-agent can refuse a lockfile a later
// script rewrote.
async function agentResolve(): Promise<void> {
  const { agentDirectory, context, model } = agentInputs();
  const projects = JSON.parse(requireEnv("EDITS")) as Proposal["projects"];
  if (!Array.isArray(projects)) {
    throw new Error("EDITS is not a list of projects");
  }
  const resolved = await resolveProposal(context, { model, projects }, workingTreeRunner);
  writeFileSync(join(agentDirectory, "stage.json"), JSON.stringify(resolved));
  appendFile("GITHUB_OUTPUT", `lockfile-sha256=${JSON.stringify(resolved.lockfiles)}\n`);
}

// The stage that installs and tests the resolved projects, and records the
// result for publish-agent.
async function agentApply(): Promise<void> {
  const { agentDirectory, context, model } = agentInputs();
  const repo = requireEnv("REPO");
  const resolved = JSON.parse(readFileSync(join(agentDirectory, "stage.json"), "utf8")) as ResolvedProposal;
  if (resolved.model !== model) {
    throw new Error("The resolved stage names another model");
  }
  const { outcomes, files, rule } = verifyProposal(context, resolved, workingTreeRunner);
  for (const file of files) {
    const target = join(agentDirectory, "files", file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, workingTreeRunner.read(file) ?? "");
  }
  const results: FixResults = { baseSha: context.baseSha, alerts: outcomes, files };
  writeFileSync(join(agentDirectory, "results.json"), JSON.stringify(results, null, 2));
  const fixedCount = outcomes.filter((o) => o.status === "fixed").length;
  appendFile("GITHUB_STEP_SUMMARY", summaryTable(repo, outcomes).replace("### Dependabot alert fixer", `### Model-proposed edits (${model})`));
  appendFile(
    "GITHUB_OUTPUT",
    `fixed=${fixedCount}\nreason=${fixedCount === 0 && rule ? "rule-rejected" : ""}\nrule=${fixedCount === 0 ? rule : ""}\n`,
  );
}

if (import.meta.main) {
  try {
    const command = process.argv[2];
    if (command === "gate") {
      await gate();
    } else if (command === "list") {
      await list();
    } else if (command === "apply") {
      await apply();
    } else if (command === "context") {
      await writeContext();
    } else if (command === "agent-resolve") {
      await agentResolve();
    } else if (command === "agent-apply") {
      await agentApply();
    } else {
      throw new Error("Usage: fix.ts gate|list|apply|context|agent-resolve|agent-apply");
    }
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
