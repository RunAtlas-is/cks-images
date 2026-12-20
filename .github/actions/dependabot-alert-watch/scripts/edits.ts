// Dependency edit sets: the only change a language model may propose for an
// alert the deterministic steps cannot fix. An edit sets or removes one entry
// of a dependency or overrides map; every rule here is checked before any
// file is touched, and the set is used whole or not at all.

import type { AlertNode } from "./watch.ts";

export type Manager = "npm" | "pnpm" | "bun";

export const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

export const MAX_EDITS = 20;

export interface Edit {
  file: string;
  section: string;
  key: string;
  value: string | null;
}

// The model ids the escalation calls, in order. Nothing else is ever
// reported as the model behind a pull request.
export const MODELS = ["openrouter/moonshotai/kimi-k2.6", "openrouter/z-ai/glm-4.7"] as const;

export function isModel(value: string): boolean {
  return (MODELS as readonly string[]).includes(value);
}

// A validated proposal: the edits for each project, by lockfile.
export interface Proposal {
  model: string;
  projects: Array<{ lockfile: string; edits: Edit[] }>;
}

// One escalated alert as the model and the validators see it.
export interface ContextAlert {
  number: number;
  ghsaId: string;
  package: string;
  manifestPath: string;
  vulnerableRange: string;
  patched: string;
  reason: string;
}

// One project with escalated alerts, read at the base revision: the tracked
// manifests and pnpm-workspace.yaml as text, the names the lockfile
// resolves, the packages whose tree reaches an escalated alert's package,
// and the package manager's `why` output for each alert package.
export interface ContextProject {
  dir: string;
  manager: Manager;
  lockfile: string;
  pnpmMajor: number;
  manifests: Record<string, string>;
  workspace: string | null;
  lockNames: string[];
  reaching: string[];
  alerts: ContextAlert[];
  why: string;
}

// context.json: what the model job receives, and the escalated set that
// later jobs limit their claims to. `ranges` holds every unattended npm
// alert's package and vulnerable range, for the regression check.
export interface AgentContext {
  repo: string;
  baseSha: string;
  key: string;
  projects: ContextProject[];
  ranges: Array<[string, string]>;
}

// The comment on a pnpm-workspace.yaml override an accepted edit adds. It is
// fixed text, so the publisher can rebuild the file byte for byte.
export const AGENT_OVERRIDE_COMMENT =
  "Model-proposed edit for open security alerts. Remove once every dependent resolves a patched version on its own.";

export function viewFromContext(project: ContextProject): ProjectView {
  const manifests: Record<string, Record<string, unknown>> = {};
  for (const [path, text] of Object.entries(project.manifests)) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (isRecord(parsed)) {
        manifests[path] = parsed;
      }
    } catch {
      // An unparsable manifest accepts no edit.
    }
  }
  let workspaceOverrides: Record<string, unknown> | null = null;
  if (project.workspace) {
    const parsed = Bun.YAML.parse(project.workspace) as { overrides?: unknown } | null;
    workspaceOverrides = isRecord(parsed?.overrides) ? parsed.overrides : null;
  }
  return {
    dir: project.dir,
    manager: project.manager,
    lockfile: project.lockfile,
    pnpmMajor: project.pnpmMajor,
    manifests,
    workspaceOverrides,
    lockNames: new Set(project.lockNames),
    reaching: new Set(project.reaching),
    escalated: project.alerts.map((alert) => ({ name: alert.package, patched: alert.patched })),
  };
}

// The package an edit points at: an override's last selector, or a
// dependency entry's name.
export function editTarget(edit: Edit): string {
  if (edit.section === "overrides") {
    return parseOverrideKey(edit.key)?.at(-1)?.[0] ?? "";
  }
  return edit.key;
}

// Applies validated edits to a project's files: pnpm overrides to
// pnpm-workspace.yaml as text, every other edit to its package.json.
// `files` maps a path to its content, null when absent; the result holds
// only the files that changed.
export function applyEdits(
  view: Pick<ProjectView, "dir" | "manager">,
  files: Record<string, string | null>,
  edits: Edit[],
): Record<string, string> {
  const workspacePath = projectFile(view as ProjectView, "pnpm-workspace.yaml");
  const updated: Record<string, string> = {};
  const current = (path: string) => (Object.hasOwn(updated, path) ? updated[path] : files[path]);
  for (const edit of edits) {
    if (view.manager === "pnpm" && edit.section === "overrides") {
      updated[workspacePath] = setWorkspaceOverride(
        current(workspacePath) ?? "",
        edit.key,
        edit.value,
        AGENT_OVERRIDE_COMMENT,
      );
      continue;
    }
    const text = current(edit.file);
    if (text === null || text === undefined) {
      throw new EditRejected("file");
    }
    updated[edit.file] = applyManifestEdits(text, [edit]);
  }
  return updated;
}

// The rules a rejected edit set broke, by fixed id. Reports carry only these
// texts and an edit index, never a key or value the model wrote.
export const RULES = {
  shape: "the answer was not a list of dependency edits",
  file: "it changed a file or field the fixer does not allow",
  package: "it named a package the lockfile does not contain",
  range: "the proposed version range is not allowed",
  "release-line": "it moved a direct dependency to a new major version or a lower version",
  unresolved: "the lockfile still resolved a vulnerable version",
  regression: "it lowered or added a vulnerable package version",
  young: "a package version it added is less than three days old",
  command: "an install or test command failed",
  changed: "an install or test script changed an approved file",
  scope: "it changed a dependency that does not lead to the vulnerable package",
  unneeded: "it carried an edit the fix does not need",
  "no-answer": "the model gave no usable answer",
} as const;

export type Rule = keyof typeof RULES;

export class EditRejected extends Error {
  constructor(
    readonly rule: Rule,
    readonly index = -1,
  ) {
    super(index >= 0 ? `edit ${index + 1}: ${RULES[rule]}` : RULES[rule]);
  }
}

// What the validator knows about one project: its manifests as tracked in
// the checkout, the package names its lockfile resolves, and the alerts the
// edits are for.
export interface ProjectView {
  dir: string;
  manager: Manager;
  lockfile: string;
  pnpmMajor: number;
  manifests: Record<string, Record<string, unknown>>;
  workspaceOverrides: Record<string, unknown> | null;
  lockNames: Set<string>;
  // Packages whose dependency tree in the lockfile contains an escalated
  // alert's package, the alert packages included.
  reaching: Set<string>;
  escalated: Array<{ name: string; patched: string }>;
}

const NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

export function isPackageName(name: string): boolean {
  return name.length <= 214 && NAME.test(name);
}

const COMPARATOR = /^(?:<=|>=|<|>|=|\^|~)?(?:\*|[xX]|\d+(?:\.(?:\d+|[xX*])){0,2}(?:-[0-9A-Za-z.-]+)?)$/;
const PLAIN_VERSION = /^\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?$/;

// A plain semver range: versions, x and * wildcards, comparison operators,
// hyphen ranges and ||. Never a protocol, path, URL, alias, tag or reference.
export function isPlainRange(value: string): boolean {
  if (value.length === 0 || value.length > 100 || /[:/#$@\\]/.test(value)) {
    return false;
  }
  return value.split("||").every((set) => {
    const tokens = set.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) {
      return false;
    }
    if (tokens.length === 3 && tokens[1] === "-") {
      return PLAIN_VERSION.test(tokens[0]) && PLAIN_VERSION.test(tokens[2]);
    }
    return tokens.every((token) => COMPARATOR.test(token));
  });
}

export const SIMPLE_SPEC = /^(\^|~|=)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

// The release line a caret range stays on: the major version, or the first
// non-zero component below 1.0.0.
export function releaseLine(version: string): string {
  const [major, minor, patch] = version.split(/[.+-]/).map(Number);
  if (major > 0) {
    return `${major}`;
  }
  return minor > 0 ? `0.${minor}` : `0.0.${patch}`;
}

const NAME_PREFIX = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*/;

function selectorParses(text: string, depth: number): Array<Array<[string, string]>> {
  const name = NAME_PREFIX.exec(text)?.[0];
  if (!name || depth > 8) {
    return [];
  }
  const rest = text.slice(name.length);
  if (rest === "") {
    return [[[name, ""]]];
  }
  if (rest.startsWith(">")) {
    return selectorParses(rest.slice(1), depth + 1).map((tail) => [[name, ""], ...tail]);
  }
  if (!rest.startsWith("@")) {
    return [];
  }
  const range = rest.slice(1);
  const parses: Array<Array<[string, string]>> = [];
  for (let end = 1; end <= range.length; end++) {
    if (end < range.length && range[end] !== ">") {
      continue;
    }
    const head = range.slice(0, end);
    if (!isPlainRange(head)) {
      continue;
    }
    if (end === range.length) {
      parses.push([[name, head]]);
    } else {
      for (const tail of selectorParses(range.slice(end + 1), depth + 1)) {
        parses.push([[name, head], ...tail]);
      }
    }
  }
  return parses;
}

// An override key as package selectors joined by the parent separator ">":
// "a>b@<2" is [["a", ""], ["b", "<2"]], and "js-yaml@>=3.0.0" is
// [["js-yaml", ">=3.0.0"]], since ">" inside a range is a comparator. A key
// with no reading, or with more than one, is null.
export function parseOverrideKey(key: string): Array<[string, string]> | null {
  const parses = selectorParses(key, 0);
  return parses.length === 1 ? parses[0] : null;
}

function projectFile(view: ProjectView, file: string): string {
  return view.dir ? `${view.dir}/${file}` : file;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A simple spec whose minimum is on the release line of an escalated
// alert's patched version for the package, and not below it.
function onPatchedLine(view: ProjectView, name: string, value: string): boolean {
  const minimum = SIMPLE_SPEC.exec(value)?.[2];
  return (
    minimum !== undefined &&
    view.escalated.some(
      (alert) =>
        alert.name === name &&
        SIMPLE_SPEC.test(alert.patched) &&
        releaseLine(minimum) === releaseLine(alert.patched) &&
        Bun.semver.order(minimum, alert.patched) >= 0,
    )
  );
}

function validateEdit(edit: Edit, index: number, view: ProjectView): void {
  const reject = (rule: Rule): never => {
    throw new EditRejected(rule, index);
  };
  const escalatedNames = new Set(view.escalated.map((alert) => alert.name));
  const known = (name: string) => isPackageName(name) && (view.lockNames.has(name) || escalatedNames.has(name));
  const workspaceFile = projectFile(view, "pnpm-workspace.yaml");
  const rootManifest = projectFile(view, "package.json");

  if (edit.section === "overrides") {
    const allowedFile = view.manager === "pnpm" ? workspaceFile : rootManifest;
    if (edit.file !== allowedFile || (view.manager === "pnpm" && view.pnpmMajor < 10)) {
      reject("file");
    }
    const segments = parseOverrideKey(edit.key);
    if (!segments) {
      return reject("range");
    }
    if (segments.some(([name]) => !known(name))) {
      reject("package");
    }
    // bun reads only a bare package name as an override key.
    if (view.manager === "bun" && (segments.length > 1 || segments[0][1] !== "")) {
      reject("range");
    }
    if (!escalatedNames.has(segments.at(-1)?.[0] ?? "")) {
      reject("file");
    }
    const existing =
      view.manager === "pnpm"
        ? view.workspaceOverrides
        : Object.hasOwn(view.manifests, rootManifest)
          ? view.manifests[rootManifest].overrides
          : undefined;
    if (edit.value === null) {
      if (!isRecord(existing) || !Object.hasOwn(existing, edit.key)) {
        reject("file");
      }
      return;
    }
    // An override value resolves the alert package itself, so it is held to
    // the rule for a new direct dependency: one version on the patched
    // release line, at or above the patched version.
    if (!SIMPLE_SPEC.test(edit.value)) {
      reject("range");
    }
    if (!onPatchedLine(view, segments.at(-1)?.[0] ?? "", edit.value)) {
      reject("release-line");
    }
    return;
  }

  if (!(DEPENDENCY_SECTIONS as readonly string[]).includes(edit.section)) {
    reject("file");
  }
  if (!Object.hasOwn(view.manifests, edit.file) || !isRecord(view.manifests[edit.file])) {
    reject("file");
  }
  const manifest = view.manifests[edit.file];
  if (!isPackageName(edit.key)) {
    reject("package");
  }
  if (edit.value === null) {
    reject("file");
  }
  const value = edit.value as string;
  const next = SIMPLE_SPEC.exec(value);
  if (!next) {
    reject("range");
  }
  const section = manifest[edit.section];
  if (section !== undefined && (typeof section !== "object" || section === null || Array.isArray(section))) {
    reject("file");
  }
  const current = isRecord(section) && Object.hasOwn(section, edit.key) ? section[edit.key] : undefined;
  if (current === undefined) {
    // A new direct dependency only for an alert's own package (the
    // auto-installed peer case), from its patched version up.
    if (!escalatedNames.has(edit.key)) {
      reject("package");
    }
    if (!onPatchedLine(view, edit.key, value)) {
      reject("release-line");
    }
    return;
  }
  if (!known(edit.key)) {
    reject("package");
  }
  // Only the alert package itself, or a dependency whose tree reaches it.
  if (!view.reaching.has(edit.key)) {
    reject("scope");
  }
  const before = typeof current === "string" ? SIMPLE_SPEC.exec(current.trim()) : null;
  if (!before) {
    reject("release-line");
  }
  const [oldMinimum, newMinimum] = [(before as RegExpExecArray)[2], (next as RegExpExecArray)[2]];
  if (releaseLine(oldMinimum) !== releaseLine(newMinimum) || Bun.semver.order(newMinimum, oldMinimum) < 0) {
    reject("release-line");
  }
}

// Parses and checks a proposed edit list against one project.
// Throws EditRejected for the first broken rule; the set is used whole or
// not at all.
export function validateEdits(raw: unknown, view: ProjectView): Edit[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_EDITS) {
    throw new EditRejected("shape");
  }
  const seen = new Set<string>();
  const edits = raw.map((entry, index): Edit => {
    if (
      !entry ||
      typeof entry !== "object" ||
      Object.keys(entry).some((key) => !["file", "section", "key", "value"].includes(key)) ||
      typeof entry.file !== "string" ||
      typeof entry.section !== "string" ||
      typeof entry.key !== "string" ||
      !(typeof entry.value === "string" || entry.value === null)
    ) {
      throw new EditRejected("shape", index);
    }
    const edit = { file: entry.file, section: entry.section, key: entry.key, value: entry.value };
    const identity = JSON.stringify([edit.file, edit.section, edit.key]);
    if (seen.has(identity)) {
      throw new EditRejected("shape", index);
    }
    seen.add(identity);
    return edit;
  });
  edits.forEach((edit, index) => validateEdit(edit, index, view));
  return edits;
}

// Re-serialise with the file's own indentation and final newline.
export function writeJson(original: string, value: unknown): string {
  const indent = /^[ \t]+(?=")/m.exec(original)?.[0] ?? "  ";
  return `${JSON.stringify(value, null, indent)}${original.endsWith("\n") ? "\n" : ""}`;
}

// Applies validated edits for one file of package.json form.
export function applyManifestEdits(original: string, edits: Edit[]): string {
  const manifest = JSON.parse(original) as Record<string, unknown>;
  for (const edit of edits) {
    const section = { ...((manifest[edit.section] as Record<string, unknown> | undefined) ?? {}) };
    if (edit.value === null) {
      delete section[edit.key];
    } else {
      section[edit.key] = edit.value;
    }
    manifest[edit.section] = section;
  }
  return writeJson(original, manifest);
}

export function yamlQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function wrapComment(text: string, prefix: string, width = 80): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && prefix.length + line.length + 1 + word.length > width) {
      lines.push(`${prefix}${line}`);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) {
    lines.push(`${prefix}${line}`);
  }
  return lines;
}

// Sets or removes one key of the top-level `overrides` block mapping of
// pnpm-workspace.yaml as text, so the file's comments and layout survive. A
// new entry carries a comment naming the advisories it is for.
export function setWorkspaceOverride(original: string, key: string, value: string | null, comment: string): string {
  const lines = original === "" ? [] : original.replace(/\n$/, "").split("\n");
  const start = lines.findIndex((line) => /^overrides:\s*(#.*)?$/.test(line));
  if (start < 0 && lines.some((line) => /^overrides:/.test(line))) {
    throw new EditRejected("file");
  }
  let end = start < 0 ? -1 : lines.findIndex((line, index) => index > start && /^[^\s#]/.test(line));
  if (start >= 0 && end < 0) {
    end = lines.length;
  }
  const existing =
    start < 0
      ? -1
      : lines.findIndex((line, index) => {
          if (index <= start || index >= end || !/^ {2}\S/.test(line) || line.trimStart().startsWith("#")) {
            return false;
          }
          const parsed = Bun.YAML.parse(line.trim()) as Record<string, unknown> | null;
          return parsed !== null && typeof parsed === "object" && Object.keys(parsed)[0] === key;
        });
  const entry = value === null ? [] : [`  ${yamlQuote(key)}: ${yamlQuote(value)}`];
  if (existing >= 0) {
    let first = existing;
    if (value === null) {
      // The comment lines directly above a removed entry belong to it.
      while (first - 1 > start && /^ {2}#/.test(lines[first - 1])) {
        first--;
      }
    }
    lines.splice(first, existing - first + 1, ...entry);
  } else if (value !== null) {
    const block = [...wrapComment(comment, "  # "), ...entry];
    if (start < 0) {
      lines.push(...(lines.length > 0 ? [""] : []), "overrides:", ...block);
    } else {
      while (end - 1 > start && (lines[end - 1].trim() === "" || lines[end - 1].startsWith("#"))) {
        end--;
      }
      lines.splice(end, 0, ...(end - 1 > start ? [""] : []), ...block);
    }
  }
  const updated = lines.length > 0 ? `${lines.join("\n")}\n` : "";
  const parsed = (Bun.YAML.parse(updated) as { overrides?: Record<string, unknown> } | null)?.overrides ?? {};
  if (value === null ? key in parsed : parsed[key] !== value) {
    throw new EditRejected("file");
  }
  return updated;
}

// GitHub writes a vulnerable range as "< 1.2.2", ">= 1.0.0, < 1.2.2" or
// "= 1.0.0"; node-semver wants ">=1.0.0 <1.2.2".
export function normalizeRange(range: string): string {
  return range
    .split(",")
    .map((part) => part.trim().replace(/^(<=|>=|<|>|=)\s*/, (op) => (op.trim() === "=" ? "" : op.trim())))
    .filter(Boolean)
    .join(" ");
}

function versionsByName(packages: Array<[string, string]>): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const [name, version] of packages) {
    const set = map.get(name) ?? new Set<string>();
    set.add(version);
    map.set(name, set);
  }
  return map;
}

// What an edit set did to the lockfile, as rule violations: a package
// version replaced by a lower one, a newly resolved version inside any
// alert's vulnerable range, a direct dependency moved off its release line,
// and an alert that should resolve but still does not. `before` and `after`
// are the lockfile's resolved packages; `directBefore` and `directAfter` map
// an importer and package to the version it resolves.
export function effectViolations(
  before: Array<[string, string]>,
  after: Array<[string, string]>,
  directBefore: Map<string, string>,
  directAfter: Map<string, string>,
  alerts: AlertNode[],
  mustResolve: AlertNode[],
): Rule[] {
  const violations = new Set<Rule>();
  const old = versionsByName(before);
  const now = versionsByName(after);
  for (const [name, versions] of now) {
    const previous = old.get(name);
    if (!previous) {
      continue;
    }
    const added = [...versions].filter((version) => !previous.has(version));
    const removed = [...previous].filter((version) => !versions.has(version));
    const lowest = [...previous].sort(Bun.semver.order)[0];
    if (added.some((version) => Bun.semver.order(version, lowest) < 0)) {
      violations.add("regression");
    }
    if (added.length > 0 && removed.length > 0) {
      const highest = (list: string[]) => [...list].sort(Bun.semver.order).at(-1) as string;
      if (Bun.semver.order(highest(added), highest(removed)) < 0) {
        violations.add("regression");
      }
    }
  }
  for (const alert of alerts) {
    const name = alert.securityVulnerability?.package.name ?? "";
    const range = normalizeRange(alert.securityVulnerability?.vulnerableVersionRange ?? "");
    const previous = old.get(name) ?? new Set<string>();
    const added = [...(now.get(name) ?? [])].filter((version) => !previous.has(version));
    if (range && added.some((version) => Bun.semver.satisfies(version, range))) {
      violations.add("regression");
    }
  }
  for (const [key, version] of directAfter) {
    const previous = directBefore.get(key);
    if (previous && releaseLine(previous) !== releaseLine(version)) {
      violations.add("release-line");
    }
  }
  for (const alert of mustResolve) {
    const name = alert.securityVulnerability?.package.name ?? "";
    const range = normalizeRange(alert.securityVulnerability?.vulnerableVersionRange ?? "");
    if ([...(now.get(name) ?? [])].some((version) => Bun.semver.satisfies(version, range))) {
      violations.add("unresolved");
    }
  }
  return [...violations];
}
