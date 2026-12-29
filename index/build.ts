#!/usr/bin/env bun
// Build the static explorer page (plus its branding assets) into ./dist.
// Reads the bucket contents to enumerate ISOs, fetches Kubernetes support
// dates from endoflife.date, emits dist/index.html and dist/manifest.json.
// Does not write to S3.
//
// Env:
//   AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_ENDPOINT_URL, BUCKET_NAME
//     required (read-only)
//   DOCS_URL                  link shown in the header + footer
//   S3_PREFIX                 object prefix for CKS artifacts (default: cks/)
//   ARTIFACT_BASE_URL         public base URL for objects in BUCKET_NAME (required)
//   SITE_BASE_URL             public base URL for this GitHub Pages site (required)
//   KEY_URL                   public URL for the current artifact signing key
//   SIGNING_FINGERPRINT       current Atlas artifact key fingerprint (display only)
//   REVOKED_KEY_URL           public URL for the revoked artifact signing key
//   REVOKED_SIGNING_FINGERPRINT
//                             revoked Atlas artifact key fingerprint (display only)
//   CKS_MIN_CPU               CloudStack mincpunumber in manifest (default: 2)
//   CKS_MIN_MEMORY            CloudStack minmemory in manifest (default: 2048)
//   CKS_DIRECT_DOWNLOAD       CloudStack directdownload in manifest (default: false)

import {
  S3Client,
  ListObjectsV2Command,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { supportMapFrom, type SupportMap } from "./lifecycle.ts";

const need = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`missing required env: ${k}`);
  return v;
};

const AWS_ACCESS_KEY_ID = need("AWS_ACCESS_KEY_ID");
const AWS_SECRET_ACCESS_KEY = need("AWS_SECRET_ACCESS_KEY");
const AWS_ENDPOINT_URL = need("AWS_ENDPOINT_URL");
const BUCKET = need("BUCKET_NAME");
const S3_PREFIX = normalizePrefix(process.env.S3_PREFIX ?? "cks/");
const DOCS_URL =
  process.env.DOCS_URL ??
  "https://github.com/RunAtlas-is/cks-images/blob/main/docs/cloudstack-integration.md";
const ARTIFACT_BASE_URL = need("ARTIFACT_BASE_URL");
const SITE_BASE_URL = need("SITE_BASE_URL");
// The current key signs and verifies every published artifact. The previous
// key is published only in its revoked form, so a consumer who refreshes it
// stops trusting it; it is never offered as a signing key. The transition
// statement is signed by both. See docs/operations.md.
const KEY_PATH = "keys/atlas-cloud-artifact-signing-2026.asc";
const REVOKED_KEY_PATH = "keys/atlas-cloud-artifact-signing.asc";
const TRANSITION_PATH = "keys/atlas-artifact-signing-key-transition-2026.txt.asc";
const SIGNING_FINGERPRINT =
  process.env.SIGNING_FINGERPRINT ?? "4BB5C9F558FBD4A0981F07EF1A2D98FB5D036FC3";
const REVOKED_SIGNING_FINGERPRINT =
  process.env.REVOKED_SIGNING_FINGERPRINT ?? "4C2D72FDDEF77A5CC4A7D2C421CA4588DCB6991E";
const CKS_MIN_CPU = Number(process.env.CKS_MIN_CPU ?? "2");
const CKS_MIN_MEMORY = Number(process.env.CKS_MIN_MEMORY ?? "2048");
const CKS_DIRECT_DOWNLOAD = /^true$/i.test(process.env.CKS_DIRECT_DOWNLOAD ?? "false");
// CloudStack major.minor whose ISO contract the registry consumes. Only
// artifacts carrying this format marker in their name are offered to the
// CloudStack sync as manifest images; artifacts for other (or unmarked)
// contracts stay listed in the HTML index but are never registered.
const CLOUDSTACK_FORMAT = process.env.CLOUDSTACK_FORMAT ?? "4.22";
// CCM marker of the cloud controller manager the build currently ships (the
// first 12 hex digits of the CCM_IMAGE digest, as scripts/build-iso.sh names
// it), or null when ISOs keep the upstream controller. The manifest offers one
// artifact per version and prefers the one carrying this marker.
const CCM_MARKER = /@sha256:([0-9a-f]{12})[0-9a-f]{52}$/.exec(process.env.CCM_IMAGE ?? "")?.[1] ?? null;
// Rebuilt Kubernetes versions and the revision each ships, as scripts/build-iso.sh
// reads them: "<version>=<revision>" separated by spaces.
const ISO_REVISIONS = new Map(
  (process.env.ISO_REVISIONS ?? "").split(/\s+/).filter(Boolean).map((entry): [string, string] => {
    const [version = "", revision = ""] = entry.split("=");
    return [version, revision];
  }),
);

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = process.env.DIST_DIR ?? join(HERE, "dist");
const BRANDING = join(HERE, "assets");
const PUBLISHED_KEY_FILES = [KEY_PATH, REVOKED_KEY_PATH, TRANSITION_PATH];

const s3 = new S3Client({
  region: "us-east-1",
  endpoint: AWS_ENDPOINT_URL,
  credentials: {
    accessKeyId: AWS_ACCESS_KEY_ID,
    secretAccessKey: AWS_SECRET_ACCESS_KEY,
  },
  forcePathStyle: true,
});

type Entry = { key: string; size: number; modified: Date };
type ParsedIso = {
  major: number;
  minor: number;
  patch: number;
  version: string;
  minorKey: string;
  revision: string | null;
  formatTag: string | null;
  ccmMarker: string | null;
  sourceArch: string;
  cloudstackArch: string;
  sortKey: number;
};

function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim().replace(/^\/+/, "");
  if (!trimmed) return "";
  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
}

function stripPrefix(key: string): string {
  return key.startsWith(S3_PREFIX) ? key.slice(S3_PREFIX.length) : key;
}

function objectKey(name: string): string {
  return `${S3_PREFIX}${name}`;
}

async function listCks(): Promise<Entry[]> {
  const entries: Entry[] = [];
  let token: string | undefined;
  do {
    let page;
    try {
      page = await s3.send(
        new ListObjectsV2Command({
          Bucket: BUCKET,
          Prefix: S3_PREFIX,
          ContinuationToken: token,
        }),
      );
    } catch (err) {
      throw new Error(`[build] list-objects-v2 failed on ${S3_PREFIX}${token ? ` (token=${token})` : ""}: ${err}`);
    }
    for (const o of page.Contents ?? []) {
      if (!o.Key || o.Size == null || !o.LastModified) continue;
      entries.push({ key: o.Key, size: o.Size, modified: o.LastModified });
    }
    if (page.IsTruncated) {
      if (!page.NextContinuationToken) {
        throw new Error("S3 listing is truncated but missing NextContinuationToken");
      }
      token = page.NextContinuationToken;
    } else {
      token = undefined;
    }
  } while (token);
  return entries;
}

async function fetchSha(key: string): Promise<string | null> {
  let r;
  try {
    r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  } catch (err) {
    throw new Error(`[build] get-object failed on ${key}: ${err}`);
  }
  const body = await r.Body?.transformToString();
  const digest = body?.trim().split(/\s+/, 1)[0];
  return digest && /^[0-9a-f]{64}$/i.test(digest) ? digest : null;
}

async function fetchSupportMap(): Promise<SupportMap> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const r = await fetch("https://endoflife.date/api/kubernetes.json", {
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return supportMapFrom(await r.json());
    } catch (err) {
      lastError = err;
      if (attempt < 4) {
        console.warn(`[build] endoflife.date fetch attempt ${attempt} failed: ${err}`);
        await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
      }
    }
  }
  throw new Error(`[build] endoflife.date fetch failed after retries: ${lastError}`);
}

function humanBytes(n: number): string {
  const G = 1073741824, M = 1048576, K = 1024;
  if (n >= G) return `${(n / G).toFixed(1)}G`;
  if (n >= M) return `${(n / M).toFixed(1)}M`;
  if (n >= K) return `${(n / K).toFixed(1)}K`;
  return `${n}`;
}

function escape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function joinUrl(base: string, path: string): string {
  const trimmedBase = base.replace(/\/+$/, "");
  const encodedPath = path
    .replace(/^\/+/, "")
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
  return encodedPath ? `${trimmedBase}/${encodedPath}` : `${trimmedBase}/`;
}

function artifactHref(key: string): string {
  return joinUrl(ARTIFACT_BASE_URL, key);
}

const KEY_URL = process.env.KEY_URL ?? joinUrl(SITE_BASE_URL, KEY_PATH);
const REVOKED_KEY_URL =
  process.env.REVOKED_KEY_URL ?? joinUrl(SITE_BASE_URL, REVOKED_KEY_PATH);
const TRANSITION_URL = joinUrl(SITE_BASE_URL, TRANSITION_PATH);

function formatTimestamp(d: Date): string {
  const iso = d.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

const isoNameRe =
  /^setup-v(\d+)\.(\d+)\.(\d+)-[^-]+(?:-r(\d+))?(?:-cs(\d+\.\d+))?(?:-ccm([0-9a-f]{12}))?-(amd64|arm64)(?:-(x86_64|aarch64))?\.iso$/;
function cloudstackArch(sourceArch: string, explicitArch?: string): string {
  if (explicitArch) return explicitArch;
  return sourceArch === "arm64" ? "aarch64" : "x86_64";
}

function parseIso(name: string): ParsedIso | null {
  const m = isoNameRe.exec(name);
  if (!m || !m[1] || !m[2] || !m[3] || !m[7]) return null;
  const major = Number(m[1]), minor = Number(m[2]), patch = Number(m[3]);
  const sourceArch = m[7];
  return {
    major, minor, patch,
    version: `${major}.${minor}.${patch}`,
    minorKey: `${major}.${minor}`,
    revision: m[4] ?? null,
    formatTag: m[5] ?? null,
    ccmMarker: m[6] ?? null,
    sourceArch,
    cloudstackArch: cloudstackArch(sourceArch, m[8]),
    sortKey: major * 1_000_000 + minor * 1_000 + patch,
  };
}

// CloudStack registers one artifact per Kubernetes version, so the manifest
// offers exactly one: of the builds with the revision ISO_REVISIONS names, the
// one carrying the current CCM marker, else the unmarked upstream-controller
// build, else the newest other build. Rolling CCM_IMAGE or ISO_REVISIONS back
// therefore returns every version to the artifact it had.
function preferredArtifact<T extends { entry: Entry; iso: ParsedIso }>(all: T[], iso: ParsedIso): T | undefined {
  const rank = (candidate: ParsedIso) =>
    candidate.ccmMarker === CCM_MARKER ? 0 : candidate.ccmMarker === null ? 1 : 2;
  const revision = ISO_REVISIONS.get(iso.version) ?? null;
  const otherRevision = (candidate: ParsedIso) => Number(candidate.revision !== revision);
  return all
    .filter((other) => other.iso.version === iso.version && other.iso.cloudstackArch === iso.cloudstackArch)
    .sort((a, b) =>
      otherRevision(a.iso) - otherRevision(b.iso) || rank(a.iso) - rank(b.iso) || b.entry.modified.getTime() - a.entry.modified.getTime())[0];
}

function buildManifest(args: {
  entries: Entry[];
  support: SupportMap;
  shaByIso: Map<string, string>;
  ascNames: Set<string>;
  minorsWithChecksum: string[];
}): unknown {
  const { entries, support, shaByIso, ascNames, minorsWithChecksum } = args;
  const checksumSetByMinor = new Map(
    minorsWithChecksum.map((minor) => [
      minor,
      {
        url: artifactHref(objectKey(`CHECKSUM-${minor}`)),
        signatureUrl: artifactHref(objectKey(`CHECKSUM-${minor}.asc`)),
      },
    ]),
  );

  const images = entries
    .map((entry) => ({ entry, name: stripPrefix(entry.key), iso: parseIso(stripPrefix(entry.key)) }))
    .filter((item): item is { entry: Entry; name: string; iso: ParsedIso } => item.iso != null)
    .filter(({ iso }) => iso.formatTag === CLOUDSTACK_FORMAT)
    .filter((item, _, all) => item === preferredArtifact(all, item.iso))
    .map(({ entry, name, iso }) => {
      const checksum = checksumSetByMinor.get(iso.minorKey);
      return {
        version: iso.version,
        minor: iso.minorKey,
        patch: iso.patch,
        filename: name,
        key: entry.key,
        url: artifactHref(entry.key),
        sha256: shaByIso.get(name) ?? null,
        sha256Url: artifactHref(`${entry.key}.sha256`),
        signatureUrl: ascNames.has(`${name}.asc`) ? artifactHref(`${entry.key}.asc`) : null,
        checksumSetUrl: checksum?.url ?? null,
        checksumSetSignatureUrl: checksum?.signatureUrl ?? null,
        sizeBytes: entry.size,
        lastModified: entry.modified.toISOString(),
        lifecycle: support[iso.minorKey] ?? {},
        cloudstack: {
          name: `v${iso.version}`,
          semanticVersion: iso.version,
          arch: iso.cloudstackArch,
          format: iso.formatTag,
          minCpuNumber: CKS_MIN_CPU,
          minMemory: CKS_MIN_MEMORY,
          directDownload: CKS_DIRECT_DOWNLOAD,
        },
      };
    })
    .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    cloudstackFormat: CLOUDSTACK_FORMAT,
    artifactBaseUrl: ARTIFACT_BASE_URL.replace(/\/+$/, ""),
    siteBaseUrl: SITE_BASE_URL.replace(/\/+$/, ""),
    storage: {
      bucket: BUCKET,
      prefix: S3_PREFIX,
    },
    // signingKey names the key that signs new artifacts; signingKeys carries
    // every key a consumer needs to verify what is currently published.
    // revokedKeys lists keys that must no longer be trusted, so a consumer can
    // fetch the revocation; nothing published depends on them.
    signingKey: {
      url: KEY_URL,
      fingerprint: SIGNING_FINGERPRINT.toUpperCase(),
    },
    signingKeys: [
      {
        url: KEY_URL,
        fingerprint: SIGNING_FINGERPRINT.toUpperCase(),
        status: "current",
      },
    ],
    revokedKeys: [
      {
        url: REVOKED_KEY_URL,
        fingerprint: REVOKED_SIGNING_FINGERPRINT.toUpperCase(),
        status: "revoked",
      },
    ],
    keyTransitionUrl: TRANSITION_URL,
    checksumSets: minorsWithChecksum.map((minor) => ({
      minor,
      url: artifactHref(objectKey(`CHECKSUM-${minor}`)),
      signatureUrl: artifactHref(objectKey(`CHECKSUM-${minor}.asc`)),
    })),
    images,
  };
}

function dateDisplay(iso: string | undefined): string {
  if (!iso) return "&mdash;";
  const safeIso = escape(iso);
  const note = `<span class="relative-date" data-relative-date="${safeIso}"></span>`;
  return `${safeIso} ${note}`;
}

function dateCell(iso: string | undefined): { display: string; sortKey: string } {
  if (!iso) return { display: "&mdash;", sortKey: "9999-99-99" };
  return { display: dateDisplay(iso), sortKey: escape(iso) };
}

function formatFingerprint(fpr: string): string {
  const groups = (fpr.match(/.{1,4}/g) ?? []).map((g) => g.toUpperCase());
  const first = groups.slice(0, 5).join(" ");
  const second = groups.slice(5).join(" ");
  return `${escape(first)}<br>${escape(second)}`;
}

function renderHtml(args: {
  entries: Entry[];
  support: SupportMap;
  shaByIso: Map<string, string>;
  ascNames: Set<string>;
  minorsWithChecksum: string[];
}): string {
  const { entries, support, shaByIso, ascNames, minorsWithChecksum } = args;
  const hidden = new Set(["index.html", "favicon.svg", "logo.svg"]);
  const isChecksum = (n: string) => n.startsWith("CHECKSUM-") && !n.endsWith(".asc");

  const display = entries
    .map((e) => ({ ...e, name: stripPrefix(e.key) }))
    .filter((e) => !hidden.has(e.name))
    .filter((e) => !e.name.endsWith(".sha256") && !e.name.endsWith(".asc") && !isChecksum(e.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  const rows: string[] = [];
  for (const e of display) {
    const iso = parseIso(e.name);
    const sizeH = humanBytes(e.size);
    const modH = formatTimestamp(e.modified);
    const modSort = String(e.modified.getTime());

    if (iso) {
      const supInfo = support[iso.minorKey];
      const maint = dateCell(supInfo?.maintenance);
      const deadline = dateCell(supInfo?.eol);
      const supportAttrs = `data-support-cycle="${escape(iso.minorKey)}"`;
      const sha = shaByIso.get(e.name);
      const hasAsc = ascNames.has(`${e.name}.asc`);
      const subLinks: string[] = [];
      if (sha) {
        subLinks.push(
          `<a class="sub" href="${escape(artifactHref(`${objectKey(e.name)}.sha256`))}" title="${escape(sha)}">sha</a>`,
        );
      }
      if (hasAsc) {
        subLinks.push(`<a class="sub" href="${escape(artifactHref(`${objectKey(e.name)}.asc`))}">.asc</a>`);
      }
      const subBlock = subLinks.length ? ` <span class="sub">(${subLinks.join(", ")})</span>` : "";
      rows.push(
        `<tr>` +
          `<td>&#x1F4BE;</td>` +
          `<td data-sort="${iso.sortKey}"><a href="${escape(artifactHref(objectKey(e.name)))}">${escape(e.name)}</a>${subBlock}</td>` +
          `<td data-sort="${escape(iso.cloudstackArch)}">${escape(iso.cloudstackArch)}</td>` +
          `<td data-sort="${modSort}" align="right">${escape(modH)}</td>` +
          `<td data-sort="${e.size}" align="right"><tt>${sizeH}</tt></td>` +
          `<td data-sort="${maint.sortKey}" ${supportAttrs} data-support-field="maintenance">${maint.display}</td>` +
          `<td data-sort="${deadline.sortKey}" ${supportAttrs} data-support-field="eol">${deadline.display}</td>` +
          `</tr>`,
      );
    } else {
      rows.push(
        `<tr>` +
          `<td>&#x1F4C4;</td>` +
          `<td data-sort="${escape(e.name)}"><a href="${escape(artifactHref(objectKey(e.name)))}">${escape(e.name)}</a></td>` +
          `<td data-sort="">&mdash;</td>` +
          `<td data-sort="${modSort}" align="right">${escape(modH)}</td>` +
          `<td data-sort="${e.size}" align="right"><tt>${sizeH}</tt></td>` +
          `<td data-sort="9999-99-99">&mdash;</td>` +
          `<td data-sort="9999-99-99">&mdash;</td>` +
          `</tr>`,
      );
    }
  }

  const now = new Date().toISOString().slice(0, 19) + "Z";

  return `<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 3.2 Final//EN">
<html>
 <head>
  <title>Index of /cks</title>
  <link rel="icon" href="favicon.svg" type="image/svg+xml">
  <style>
    body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; margin: 1.5rem; }
    header { display: flex; align-items: center; gap: 0.9rem; margin-bottom: 0.6rem; }
    header img { height: 2rem; }
    header a { text-decoration: none; color: inherit; }
    h1 { font-size: 1.2rem; margin: 0; }
    /* The table itself keeps its intrinsic width; the surrounding wrapper
       scrolls horizontally when the viewport can't fit it. */
    .table-wrap { overflow-x: auto; margin: 0.5rem 0; }
    table { border-collapse: collapse; }
    th, td { padding: 0.2rem 0.6rem; white-space: nowrap; }
    th { cursor: pointer; user-select: none; text-align: left; }
    th .arrow { color: #999; margin-left: 0.3rem; }
    .sub, .sub a { color: #888; font-size: 0.85em; text-decoration: none; }
    .sub a:hover { text-decoration: underline; }
    .meta { display: flex; flex-wrap: wrap; gap: 1rem; background: #f6f6f6; border: 1px solid #eee; padding: 0.6rem 0.9rem; margin: 1rem 0; border-radius: 4px; }
    /* min-width: 0 lets the flex item shrink so its <pre> child can scroll instead of forcing the container wider than the viewport. */
    .meta .body { flex: 1 1 20rem; min-width: 0; }
    .meta .fpr { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.8rem; white-space: nowrap; color: #555; text-align: right; }
    .meta pre { background: #fff; padding: 0.5rem 0.7rem; border: 1px solid #eee; border-radius: 3px; overflow-x: auto; margin: 0.5rem 0 0; max-width: 100%; }
    address { color: #666; margin-top: 1rem; font-style: normal; font-size: 0.85rem; }
    code, tt { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  </style>
 </head>
 <body>
<header>
  <a href="https://atlascloud.is"><img src="logo.svg" alt="Atlas Cloud"></a>
  <h1>Index of /cks</h1>
</header>
<p>Apache CloudStack Kubernetes Service (CKS) binaries ISOs, published by Atlas Cloud. Each <code>.iso</code> has a sibling SHA-256 and a GPG detached signature (collapsed into the filename as <code>(sha, .asc)</code>). Per-minor <code>CHECKSUM-&lt;minor&gt;</code> files are signed with the Atlas signing key (detached <code>.asc</code>). See the <a href="${escape(DOCS_URL)}">CloudStack integration guide</a>; support dates follow the official <a href="https://kubernetes.io/releases/patch-releases/">Kubernetes policy</a>.</p>
<div class="meta">
  <div class="body">
    <strong>Verify the set:</strong>
    ${minorsWithChecksum.length
      ? minorsWithChecksum
          .map(
            (m) =>
              `<a href="${escape(artifactHref(objectKey(`CHECKSUM-${m}`)))}">CHECKSUM-${escape(m)}</a> <span class="sub">(<a href="${escape(artifactHref(objectKey(`CHECKSUM-${m}.asc`)))}">.asc</a>)</span>`,
          )
          .join(" &middot; ")
      : "<em>no checksum files yet</em>"}
<pre>curl -sO ${escape(KEY_URL)} && gpg --import atlas-cloud-artifact-signing-2026.asc
curl -sO ${escape(artifactHref(objectKey("CHECKSUM-1.33")))}
curl -sO ${escape(artifactHref(objectKey("CHECKSUM-1.33.asc")))}
gpg --verify CHECKSUM-1.33.asc CHECKSUM-1.33
sha256sum --check --ignore-missing CHECKSUM-1.33</pre>
  </div>
  <div class="fpr">
    <a href="${escape(KEY_URL)}">KEY.asc</a><br>
    Atlas Cloud signing<br>
    ${formatFingerprint(SIGNING_FINGERPRINT)}<br>
    <br>
    <a href="${escape(REVOKED_KEY_URL)}">KEY-revoked.asc</a><br>
    revoked; do not trust signatures made with it<br>
    ${formatFingerprint(REVOKED_SIGNING_FINGERPRINT)}<br>
    <br>
    <a href="${escape(TRANSITION_URL)}">key transition statement</a>
  </div>
</div>
<div class="table-wrap">
<table id="idx">
<thead>
<tr>
<th data-col="0">&nbsp;<span class="arrow"></span></th>
<th data-col="1">Name<span class="arrow"></span></th>
<th data-col="2">Arch<span class="arrow"></span></th>
<th data-col="3">Last modified<span class="arrow"></span></th>
<th data-col="4">Size<span class="arrow"></span></th>
<th data-col="5">Maintenance<span class="arrow"></span></th>
<th data-col="6">EOL<span class="arrow"></span></th>
</tr>
<tr><th colspan="7"><hr></th></tr>
</thead>
<tbody>
<tr data-role="bucket"><td>&nbsp;</td><td><a href="${escape(artifactHref(""))}">Artifact bucket</a></td><td>&mdash;</td><td>&nbsp;</td><td align="right">-</td><td>&nbsp;</td><td>&nbsp;</td></tr>
${rows.join("\n")}
</tbody>
<tfoot><tr><th colspan="7"><hr></th></tr></tfoot>
</table>
</div>
<address>Atlas Cloud Downloads &middot; generated ${now} &middot; <a href="${escape(DOCS_URL)}">docs</a></address>
<script>
(() => {
  const table = document.getElementById('idx');
  const tbody = table.querySelector('tbody');
  const headers = Array.from(table.querySelectorAll('thead th[data-col]'));
  const isPinned = (row) => row.dataset.role === 'bucket';
  let dir = { col: 1, asc: false };
  const numericRe = /^-?\\d+(?:\\.\\d+)?$/;
  const cmp = (a, b) => {
    if (numericRe.test(a) && numericRe.test(b)) return Number(a) - Number(b);
    return a < b ? -1 : a > b ? 1 : 0;
  };
  const daysFromToday = (iso) => {
    const parts = iso.split('-').map(Number);
    if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
    const target = Date.UTC(parts[0], parts[1] - 1, parts[2]);
    const now = new Date();
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    return Math.round((target - today) / 86400000);
  };
  const updateRelativeDates = () => {
    document.querySelectorAll('[data-relative-date]').forEach((el) => {
      const days = daysFromToday(el.dataset.relativeDate || '');
      if (days == null) {
        el.textContent = '';
        return;
      }
      let color = '#666';
      if (days < 0) color = '#a33';
      else if (days < 60) color = '#a60';
      const sign = days > 0 ? '+' : '';
      el.style.color = color;
      el.textContent = '(' + sign + days + 'd)';
    });
  };
  const isIsoDate = (value) => /^\\d{4}-\\d{2}-\\d{2}$/.test(value || '');
  const renderDateCell = (cell, iso) => {
    cell.dataset.sort = isIsoDate(iso) ? iso : '9999-99-99';
    cell.replaceChildren();
    if (!isIsoDate(iso)) {
      cell.textContent = '\\u2014';
      return;
    }
    cell.append(document.createTextNode(iso + ' '));
    const relative = document.createElement('span');
    relative.className = 'relative-date';
    relative.dataset.relativeDate = iso;
    cell.append(relative);
  };
  const applyLifecycleData = (items) => {
    const byCycle = new Map();
    items.forEach((item) => {
      if (item && typeof item.cycle === 'string') byCycle.set(item.cycle, item);
    });
    document.querySelectorAll('[data-support-cycle][data-support-field]').forEach((cell) => {
      const info = byCycle.get(cell.dataset.supportCycle || '');
      if (!info) return;
      const field = cell.dataset.supportField === 'maintenance' ? 'support' : 'eol';
      const iso = info[field];
      if (isIsoDate(iso)) renderDateCell(cell, iso);
    });
    updateRelativeDates();
    render();
  };
  const refreshLifecycleData = async () => {
    try {
      const response = await fetch('https://endoflife.date/api/kubernetes.json', { cache: 'no-store' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const items = await response.json();
      if (Array.isArray(items)) applyLifecycleData(items);
    } catch (err) {
      console.warn('Kubernetes lifecycle refresh failed', err);
    }
  };
  const render = () => {
    headers.forEach(h => h.querySelector('.arrow').textContent = '');
    if (dir.col == null) return;
    headers[dir.col].querySelector('.arrow').textContent = dir.asc ? '▲' : '▼';
    const rows = Array.from(tbody.querySelectorAll('tr'));
    const parent = rows.find(isPinned);
    const body = rows.filter(r => !isPinned(r));
    body.sort((r1, r2) => {
      const c1 = r1.children[dir.col], c2 = r2.children[dir.col];
      const k1 = c1?.dataset.sort ?? c1?.textContent ?? '';
      const k2 = c2?.dataset.sort ?? c2?.textContent ?? '';
      return dir.asc ? cmp(k1, k2) : -cmp(k1, k2);
    });
    tbody.replaceChildren(...(parent ? [parent, ...body] : body));
  };
  headers.forEach(h => {
    h.addEventListener('click', () => {
      const col = Number(h.dataset.col);
      if (col === 0) return;
      if (dir.col === col) dir.asc = !dir.asc;
      else { dir.col = col; dir.asc = true; }
      render();
    });
  });
  updateRelativeDates();
  refreshLifecycleData();
  setInterval(updateRelativeDates, 60 * 60 * 1000);
  render();
})();
</script>
 </body>
</html>
`;
}

async function main() {
  const [entries, support] = await Promise.all([listCks(), fetchSupportMap()]);
  const bareNames = entries.map((e) => stripPrefix(e.key));
  const ascNames = new Set(bareNames.filter((n) => n.endsWith(".asc")));
  const isoMinors = Array.from(
    new Set(
      bareNames
        .map((name) => parseIso(name)?.minorKey)
        .filter((minor): minor is string => minor != null),
    ),
  ).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const missingSupport = isoMinors.filter((minor) => !support[minor]?.maintenance || !support[minor]?.eol);
  if (missingSupport.length) {
    throw new Error(`[build] missing Kubernetes lifecycle dates for: ${missingSupport.join(", ")}`);
  }

  const shaByIso = new Map<string, string>();
  const shaFailures: string[] = [];
  const shaResults = await Promise.allSettled(
    entries
      .filter((e) => e.key.endsWith(".iso.sha256"))
      .map(async (e) => {
        const digest = await fetchSha(e.key);
        return { name: stripPrefix(e.key).replace(/\.sha256$/, ""), digest };
      }),
  );
  for (const r of shaResults) {
    if (r.status === "fulfilled" && r.value.digest) {
      shaByIso.set(r.value.name, r.value.digest);
    } else if (r.status === "fulfilled") {
      shaFailures.push(`${r.value.name}: .sha256 object has no valid digest`);
    } else {
      shaFailures.push(String(r.reason));
    }
  }
  // Publishing sha256: null would make the CloudStack sync verifier hard-fail
  // on that image later; fail here instead, where the cause is visible.
  const missingSha = bareNames
    .filter((name) => parseIso(name) != null && !shaByIso.has(name))
    .map((name) => `${name}: no usable .sha256 sibling`);
  if (shaFailures.length || missingSha.length) {
    throw new Error(`[build] ISO digests unavailable:\n${[...shaFailures, ...missingSha].join("\n")}`);
  }

  const minorsWithChecksum = bareNames
    .filter((n) => n.startsWith("CHECKSUM-") && !n.endsWith(".asc"))
    .map((n) => n.replace(/^CHECKSUM-/, ""))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const html = renderHtml({ entries, support, shaByIso, ascNames, minorsWithChecksum });
  const manifest = JSON.stringify(
    buildManifest({ entries, support, shaByIso, ascNames, minorsWithChecksum }),
    null,
    2,
  ) + "\n";

  for (const target of [DIST, join(DIST, "cks")]) {
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "index.html"), html);
    writeFileSync(join(target, "manifest.json"), manifest);
    // Copy static assets verbatim into the Pages artifact.
    for (const asset of ["favicon.svg", "logo.svg"]) {
      writeFileSync(join(target, asset), readFileSync(join(BRANDING, asset)));
    }
    mkdirSync(join(target, "keys"), { recursive: true });
    for (const keyFile of PUBLISHED_KEY_FILES) {
      writeFileSync(join(target, keyFile), readFileSync(join(HERE, "..", keyFile)));
    }
  }

  const isoCount = entries.filter((e) => parseIso(stripPrefix(e.key))).length;
  console.log(`[build] wrote ${DIST}/index.html, /cks/index.html, and manifest.json (${html.length} bytes, ${isoCount} ISOs) + Pages assets`);
}

await main();
