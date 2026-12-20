// The advisory's exact fixing version skips the three-day release age. These
// are the pure parts: the `minimumReleaseAgeExclude` entries the fixer writes
// into pnpm-workspace.yaml and removes once the version is old enough, and
// the provenance comparison that decides whether a young fixing version
// comes from the same source repository as the package's earlier releases.

import { yamlQuote } from "./edits.ts";

export const EXCLUDE_KEY = "minimumReleaseAgeExclude";
// Every comment line the fixer writes carries this; only entries under such
// a comment are ever removed.
export const EXCLUDE_MARKER = "added by the alert-watch fixer";

const GHSA_ID = /^GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}$/;
const PACKAGE_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const KEY_LINE = /^minimumReleaseAgeExclude\s*:/;
const ITEM_LINE = /^(\s*)-\s+(.+?)\s*$/;

export class ExcludeEditError extends Error {}

export function excludeEntry(name: string, version: string): string {
  if (!PACKAGE_NAME.test(name) || !EXACT_VERSION.test(version)) {
    throw new ExcludeEditError(`${name}@${version} is not a plain package name and exact version`);
  }
  return `${name}@${version}`;
}

export function excludeComment(ghsaId: string, entry: string): string {
  if (!GHSA_ID.test(ghsaId)) {
    throw new ExcludeEditError(`${ghsaId} is not a GHSA id`);
  }
  return `# ${ghsaId} https://github.com/advisories/${ghsaId}: ${EXCLUDE_MARKER}; removed once ${entry} is three days old.`;
}

function parseWorkspace(text: string): Record<string, unknown> {
  const parsed = text.trim() ? Bun.YAML.parse(text) : {};
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ExcludeEditError("pnpm-workspace.yaml is not a mapping");
  }
  return parsed as Record<string, unknown>;
}

function excludeList(doc: Record<string, unknown>): string[] {
  const value = doc[EXCLUDE_KEY];
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new ExcludeEditError(`${EXCLUDE_KEY} is not a list of strings`);
  }
  return value as string[];
}

function withoutExclude(doc: Record<string, unknown>): string {
  const { [EXCLUDE_KEY]: _, ...rest } = doc;
  return JSON.stringify(rest);
}

// The edited text must parse, keep every other key unchanged and hold
// exactly the expected entries.
function verify(before: string, after: string, expected: string[]): void {
  let doc: Record<string, unknown>;
  try {
    doc = parseWorkspace(after);
  } catch (error) {
    throw new ExcludeEditError(`the edited pnpm-workspace.yaml does not parse: ${String(error)}`);
  }
  const list = excludeList(doc);
  const same = [...list].sort().join("\n") === [...expected].sort().join("\n");
  if (!same || withoutExclude(doc) !== withoutExclude(parseWorkspace(before))) {
    throw new ExcludeEditError(`the edit to ${EXCLUDE_KEY} changed more than the intended entries`);
  }
  if (expected.length === 0 && EXCLUDE_KEY in doc) {
    throw new ExcludeEditError(`an empty ${EXCLUDE_KEY} was left in place`);
  }
}

// The lines [start, end) of the exclude block after its key line: list
// items, their comments and blank lines, up to the next top-level key.
function blockEnd(lines: string[], keyIndex: number): number {
  let end = keyIndex + 1;
  while (end < lines.length && (/^\s/.test(lines[end]) || /^(-|#|$)/.test(lines[end]))) {
    end++;
  }
  // Trailing blank lines and comments belong to whatever follows.
  while (end > keyIndex + 1 && !ITEM_LINE.test(lines[end - 1])) {
    end--;
  }
  return end;
}

export function addReleaseAgeExclude(text: string, entry: string, comment: string): string {
  const old = excludeList(parseWorkspace(text));
  if (old.includes(entry)) {
    return text;
  }
  const lines = text.split("\n");
  const keyIndex = lines.findIndex((line) => KEY_LINE.test(line));
  let result: string;
  if (keyIndex === -1) {
    const body = text === "" || text.endsWith("\n") ? text : `${text}\n`;
    result = `${body}${body ? "\n" : ""}${EXCLUDE_KEY}:\n  ${comment}\n  - ${yamlQuote(entry)}\n`;
  } else {
    const rest = lines[keyIndex].replace(KEY_LINE, "").trim();
    if (rest === "" || rest.startsWith("#")) {
      let indent = "  ";
      for (let index = keyIndex + 1; index < blockEnd(lines, keyIndex); index++) {
        const item = ITEM_LINE.exec(lines[index]);
        if (item) {
          indent = item[1];
          break;
        }
      }
      lines.splice(keyIndex + 1, 0, `${indent}${comment}`, `${indent}- ${yamlQuote(entry)}`);
    } else if (rest.startsWith("[") && /\]\s*(#.*)?$/.test(rest)) {
      lines.splice(
        keyIndex,
        1,
        `${EXCLUDE_KEY}:`,
        ...old.map((existing) => `  - ${yamlQuote(existing)}`),
        `  ${comment}`,
        `  - ${yamlQuote(entry)}`,
      );
    } else {
      throw new ExcludeEditError(`${EXCLUDE_KEY} has a form the fixer does not edit`);
    }
    result = lines.join("\n");
  }
  verify(text, result, [...old, entry]);
  return result;
}

interface MarkedEntry {
  entry: string;
  commentIndex: number;
}

function marked(lines: string[]): MarkedEntry[] {
  const keyIndex = lines.findIndex((line) => KEY_LINE.test(line));
  if (keyIndex === -1) {
    return [];
  }
  const found: MarkedEntry[] = [];
  const end = blockEnd(lines, keyIndex);
  for (let index = keyIndex + 1; index + 1 < end; index++) {
    const item = ITEM_LINE.exec(lines[index + 1]);
    if (/^\s*#/.test(lines[index]) && lines[index].includes(EXCLUDE_MARKER) && item) {
      const value = Bun.YAML.parse(item[2]);
      if (typeof value === "string") {
        found.push({ entry: value, commentIndex: index });
      }
    }
  }
  return found;
}

// The entries the fixer wrote, each under its marker comment.
export function markedExcludes(text: string): string[] {
  excludeList(parseWorkspace(text));
  return marked(text.split("\n")).map(({ entry }) => entry);
}

// Removes the marked entries named in `drop`, each with its comment line;
// unmarked entries and comments stay. A list left empty loses its key.
export function dropMarkedExcludes(text: string, drop: Set<string>): string {
  const old = excludeList(parseWorkspace(text));
  const lines = text.split("\n");
  const removed = marked(lines).filter(({ entry }) => drop.has(entry));
  if (removed.length === 0) {
    return text;
  }
  for (const { commentIndex } of [...removed].reverse()) {
    lines.splice(commentIndex, 2);
  }
  const keyIndex = lines.findIndex((line) => KEY_LINE.test(line));
  const end = blockEnd(lines, keyIndex);
  if (!lines.slice(keyIndex + 1, end).some((line) => ITEM_LINE.test(line))) {
    lines.splice(keyIndex, end - keyIndex);
    // The blank line the writer put ahead of the key goes with it.
    if (keyIndex > 0 && lines[keyIndex - 1] === "" && (keyIndex >= lines.length || lines[keyIndex] === "")) {
      lines.splice(keyIndex - 1, 1);
    }
  }
  const result = lines.join("\n");
  const removedEntries = new Set(removed.map(({ entry }) => entry));
  verify(text, result, old.filter((entry) => !removedEntries.has(entry)));
  return result;
}

export const SLSA_PROVENANCE = "https://slsa.dev/provenance/v1";
export const ATTESTATION_PREFIX = "https://registry.npmjs.org/-/npm/v1/attestations/";

// What the fixer keeps of a package's registry document.
export interface PackageDocument {
  time: Record<string, string>;
  // Version to its `dist.attestations.url`, for versions that publish one.
  attestations: Record<string, string>;
}

export function packageDocument(raw: unknown): PackageDocument | null {
  const doc = raw as {
    time?: Record<string, string>;
    versions?: Record<string, { dist?: { attestations?: { url?: unknown } } }>;
  } | null;
  if (!doc?.time) {
    return null;
  }
  const attestations: Record<string, string> = {};
  for (const [version, manifest] of Object.entries(doc.versions ?? {})) {
    const url = manifest?.dist?.attestations?.url;
    if (typeof url === "string") {
      attestations[version] = url;
    }
  }
  return { time: doc.time, attestations };
}

// The source repository an npm attestation response names for
// `name@version`, from its SLSA v1 provenance statement.
export function attestedRepository(response: unknown, name: string, version: string): string {
  const attestations = (response as { attestations?: unknown[] } | null)?.attestations ?? [];
  for (const attestation of attestations) {
    const { predicateType, bundle } = attestation as {
      predicateType?: string;
      bundle?: { dsseEnvelope?: { payload?: string } };
    };
    if (predicateType !== SLSA_PROVENANCE || typeof bundle?.dsseEnvelope?.payload !== "string") {
      continue;
    }
    const statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, "base64").toString("utf8")) as {
      subject?: Array<{ name?: string }>;
      predicate?: { buildDefinition?: { externalParameters?: { workflow?: { repository?: unknown } } } };
    };
    const subjects = (statement.subject ?? []).map((subject) => decodeURIComponent(subject.name ?? ""));
    if (!subjects.includes(`pkg:npm/${name}@${version}`)) {
      throw new Error(`the provenance statement for ${name}@${version} names another package`);
    }
    const repository = statement.predicate?.buildDefinition?.externalParameters?.workflow?.repository;
    if (typeof repository !== "string" || !repository.startsWith("https://github.com/")) {
      throw new Error(`the provenance statement for ${name}@${version} names no GitHub repository`);
    }
    return repository;
  }
  throw new Error(`no SLSA provenance statement is attested for ${name}@${version}`);
}

// Why `name@patched` may not skip the release age on provenance grounds, or
// null when it may: either no earlier version publishes provenance, or the
// latest earlier attested version and `patched` name the same source
// repository. `read` fetches an attestation URL; a failure or timeout there
// is a reason, not a pass.
export async function provenanceHold(
  name: string,
  patched: string,
  doc: PackageDocument,
  read: (url: string) => Promise<unknown>,
): Promise<string | null> {
  const earlier = Object.keys(doc.attestations)
    .filter((version) => Bun.semver.order(version, patched) < 0)
    .sort((a, b) => Bun.semver.order(b, a))[0];
  if (!earlier) {
    return null;
  }
  const patchedUrl = doc.attestations[patched];
  if (!patchedUrl) {
    return `${name}@${earlier} publishes provenance and ${name}@${patched} does not`;
  }
  for (const url of [patchedUrl, doc.attestations[earlier]]) {
    if (!url.startsWith(ATTESTATION_PREFIX)) {
      return `the attestation URL of ${name} is not on the npm registry`;
    }
  }
  try {
    const [patchedResponse, earlierResponse] = await Promise.all([read(patchedUrl), read(doc.attestations[earlier])]);
    const patchedRepository = attestedRepository(patchedResponse, name, patched);
    const earlierRepository = attestedRepository(earlierResponse, name, earlier);
    if (patchedRepository !== earlierRepository) {
      return `${name}@${patched} was built from ${patchedRepository}, ${name}@${earlier} from ${earlierRepository}`;
    }
    return null;
  } catch (error) {
    return `the provenance of ${name}@${patched} could not be compared: ${error instanceof Error ? error.message : String(error)}`;
  }
}
