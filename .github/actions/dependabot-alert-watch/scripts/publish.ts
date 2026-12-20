// Publishes the fixer's changes as one pull request per repository, on a
// fixed branch, through the Git database API. The commit sits on the revision
// the fixer checked out; when the branch already exists, the commit also
// takes the branch head as a parent, so the update is a fast-forward and the
// branch is never force-pushed. The pull request diff against the default
// branch is exactly the fixer's change.

import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { sha256 } from "./agent.ts";
import {
  type AgentContext,
  applyEdits,
  type ContextAlert,
  type Edit,
  editTarget,
  isModel,
  isPackageName,
  type Proposal,
  validateEdits,
  viewFromContext,
} from "./edits.ts";
import { contextProject, dependencyGraph, type Project, PUBLISHABLE, reachingPackages } from "./fix.ts";
import {
  AGENT_BRANCH_PREFIX,
  BRANCH,
  type FixOutcome,
  type FixResults,
  fetchOpenPullRequests,
  fixPullRequests,
} from "./watch.ts";

export { BRANCH };
export const TITLE = "fix(deps): update dependencies with open security alerts";

export interface PublishEnvironment {
  GH_TOKEN: string;
  REPO: string;
  FIX_DIRECTORY: string;
  GITHUB_API_URL?: string;
}

export interface PublishDependencies {
  fetch: typeof fetch;
  readFile: (path: string) => Promise<Uint8Array>;
  log: (message: string) => void;
}

const EXEMPT_ENTRY = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

// Release age lines for the body: each exact fixing version that skips the
// three-day release age, with its advisory, and each exclusion removed
// because its version is now old enough.
function releaseAgeLines(fixed: FixOutcome[], pruned: string[]): string[] {
  const exempt = fixed.filter((alert) => alert.releaseAgeExempt && EXEMPT_ENTRY.test(alert.releaseAgeExempt));
  const lines: string[] = [];
  if (exempt.length > 0) {
    lines.push(
      "",
      "Release age: these exact fixing versions are younger than the three-day minimum release age and skip it as the advisory's fix. The fixer only updated the lockfile; this pull request's CI is the first install and test run. Auto-merge waits for Socket's pull request alert check.",
      "",
      ...exempt.map(
        (alert) =>
          `- \`${alert.releaseAgeExempt}\` fixes [${alert.ghsaId}](https://github.com/advisories/${alert.ghsaId}).`,
      ),
    );
  }
  const removed = pruned.filter((entry) => EXEMPT_ENTRY.test(entry));
  if (removed.length > 0) {
    lines.push(
      "",
      "Removes release age exclusions whose version is now at least three days old:",
      "",
      ...removed.map((entry) => `- \`${entry}\``),
    );
  }
  return lines;
}

export function composeBody(repo: string, fixed: FixOutcome[], pruned: string[] = []): string {
  const lines = fixed.map(
    (alert) =>
      `- [${alert.ghsaId}](https://github.com/${repo}/security/dependabot/${alert.number}): \`${alert.packageName}\` in \`${alert.manifestPath}\`; ${alert.detail}.`,
  );
  return [
    "Resolves Dependabot alerts that have no open Dependabot pull request. Each package moves to its first patched release or later, through an update within the declared version ranges, a raised direct dependency range, or an override scoped to the vulnerable versions. No direct dependency moves to a new major version.",
    "",
    ...lines,
    ...releaseAgeLines(fixed, pruned),
    "",
    "The Dependabot alert watch workflow maintains this branch and updates this pull request on each run while the alerts stay open.",
  ].join("\n");
}

export function composeCommitMessage(fixed: FixOutcome[], pruned: string[] = []): string {
  return [
    TITLE,
    "",
    ...fixed.map(
      (alert) =>
        `- ${alert.ghsaId}: ${alert.packageName} in ${alert.manifestPath}${alert.releaseAgeExempt ? ` (${alert.releaseAgeExempt} skips the release age, https://github.com/advisories/${alert.ghsaId})` : ""}`,
    ),
    ...pruned.map((entry) => `- remove the release age exclusion ${entry}`),
  ].join("\n");
}

export class GitHub {
  constructor(
    private readonly env: PublishEnvironment,
    private readonly dependencies: PublishDependencies,
  ) {}

  send(method: string, path: string, body?: unknown): Promise<Response> {
    const base = this.env.GITHUB_API_URL ?? "https://api.github.com";
    return this.dependencies.fetch(`${base}/repos/${this.env.REPO}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.env.GH_TOKEN}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async request<T>(method: string, path: string, body?: unknown, allowNotFound = false): Promise<T | null> {
    const response = await this.send(method, path, body);
    if (allowNotFound && response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new Error(`GitHub ${method} ${path} failed with HTTP ${response.status}`);
    }
    return (await response.json()) as T;
  }
}

interface CommitObject {
  sha: string;
  tree: { sha: string };
}

interface PullRequest {
  number: number;
  html_url: string;
}

export async function publish(
  env: PublishEnvironment,
  dependencies: PublishDependencies,
): Promise<string> {
  const github = new GitHub(env, dependencies);
  const results = JSON.parse(
    new TextDecoder().decode(await dependencies.readFile(join(env.FIX_DIRECTORY, "results.json"))),
  ) as FixResults;
  const fixed = results.alerts.filter((alert) => alert.status === "fixed");
  const pruned = results.pruned ?? [];
  if (fixed.length === 0 || results.files.length === 0) {
    dependencies.log("Nothing to publish.");
    return "";
  }

  const repository = await github.request<{ default_branch: string }>("GET", "");
  const base = (await github.request<CommitObject>("GET", `/git/commits/${results.baseSha}`)) as CommitObject;

  const entries = [];
  for (const path of results.files) {
    const content = await dependencies.readFile(join(env.FIX_DIRECTORY, "files", path));
    const blob = await github.request<{ sha: string }>("POST", "/git/blobs", {
      content: Buffer.from(content).toString("base64"),
      encoding: "base64",
    });
    entries.push({ path, mode: "100644", type: "blob", sha: blob?.sha });
  }
  const tree = (await github.request<{ sha: string }>("POST", "/git/trees", {
    base_tree: base.tree.sha,
    tree: entries,
  })) as { sha: string };

  const ref = await github.request<{ object: { sha: string } }>("GET", `/git/ref/heads/${BRANCH}`, undefined, true);
  const head = ref
    ? ((await github.request<CommitObject>("GET", `/git/commits/${ref.object.sha}`)) as CommitObject)
    : null;
  if (head?.tree.sha === tree.sha) {
    dependencies.log(`${BRANCH} already carries this change.`);
  } else {
    const commit = (await github.request<{ sha: string }>("POST", "/git/commits", {
      message: composeCommitMessage(fixed, pruned),
      tree: tree.sha,
      parents: head ? [head.sha, base.sha] : [base.sha],
    })) as { sha: string };
    if (head) {
      await github.request("PATCH", `/git/refs/heads/${BRANCH}`, { sha: commit.sha, force: false });
    } else {
      await github.request("POST", "/git/refs", { ref: `refs/heads/${BRANCH}`, sha: commit.sha });
    }
    dependencies.log(`Pushed ${commit.sha} to ${BRANCH}.`);
  }

  const owner = env.REPO.split("/")[0];
  const open = (await github.request<PullRequest[]>(
    "GET",
    `/pulls?state=open&head=${encodeURIComponent(`${owner}:${BRANCH}`)}`,
  )) as PullRequest[];
  const body = composeBody(env.REPO, fixed, pruned);
  const pull = open[0]
    ? ((await github.request<PullRequest>("PATCH", `/pulls/${open[0].number}`, { title: TITLE, body })) as PullRequest)
    : ((await github.request<PullRequest>("POST", "/pulls", {
        title: TITLE,
        head: BRANCH,
        base: repository?.default_branch,
        body,
      })) as PullRequest);
  dependencies.log(`${open[0] ? "Updated" : "Opened"} ${pull.html_url}`);
  return pull.html_url;
}

export const AGENT_TITLE = "fix(deps): apply model-proposed dependency edits for open security alerts";

const GHSA_ID = /^GHSA(?:-[0-9a-z]{4}){3}$/;
const MANIFEST_PATH = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

// An escalated alert as the pull request body names it. Every field comes
// from the hash-checked context and must have its own shape, so no text in
// the body can link another alert, mention anyone or break the Markdown.
export function describedAlert(alert: ContextAlert): ContextAlert {
  if (
    !Number.isSafeInteger(alert.number) ||
    alert.number <= 0 ||
    !GHSA_ID.test(alert.ghsaId) ||
    !isPackageName(alert.package) ||
    !MANIFEST_PATH.test(alert.manifestPath) ||
    alert.manifestPath.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new Error(`Escalated alert ${String(alert.number)} has malformed metadata`);
  }
  return alert;
}

const CODE_SPAN = /^[^`\n\r]{1,214}$/;

// One validated edit as a line of the pull request body. Every part sits in
// a code span and may hold no backtick or line break.
export function describedEdit(edit: Edit): string {
  const parts = [edit.file, edit.section, edit.key, ...(edit.value === null ? [] : [edit.value])];
  if (!MANIFEST_PATH.test(edit.file) || parts.some((part) => !CODE_SPAN.test(part))) {
    throw new Error("A validated edit cannot be shown in the pull request body");
  }
  const change = edit.value === null ? "removed" : `set to \`${edit.value}\``;
  return `- \`${edit.file}\`, ${edit.section}: \`${edit.key}\` ${change}.`;
}

export function composeAgentBody(repo: string, model: string, fixed: ContextAlert[], edits: Edit[] = []): string {
  return [
    "Resolves Dependabot alerts the deterministic fixer could not resolve.",
    "",
    ...fixed.map(describedAlert).map(
      (alert) =>
        `- [${alert.ghsaId}](https://github.com/${repo}/security/dependabot/${alert.number}): \`${alert.package}\` in \`${alert.manifestPath}\`.`,
    ),
    ...(edits.length > 0 ? ["", "Dependency edits (each lockfile is regenerated from them):", "", ...edits.map(describedEdit)] : []),
    "",
    `A language model (${model}) proposed these dependency edits; the fixer validated them against fixed rules, regenerated the lockfile, installed and tested them. The Files changed tab shows every edit. Close this pull request to reject the change. To allow one new attempt for the same alerts, close it and delete its branch.`,
  ].join("\n");
}

export interface AgentPublishEnvironment extends PublishEnvironment {
  AGENT_KEY: string;
  BASE_SHA: string;
  EDITS: string;
  MODEL: string;
  CONTEXT_FILE: string;
  CONTEXT_SHA256: string;
  LOCKFILE_SHA256: string;
}

// The branch exists and no pull request on its commit could be opened or
// found. Nothing deletes it: watch reports it, and a person deletes it to
// allow a new attempt.
export class OrphanBranch extends Error {
  constructor(readonly url: string) {
    super(`No pull request could be opened for ${url}; delete the branch to allow a new attempt`);
  }
}

interface TreeEntry {
  path: string;
  type: string;
  sha: string;
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function safePath(path: string): boolean {
  return (
    path.length > 0 &&
    !path.startsWith("/") &&
    !path.split("/").some((segment) => segment === ".." || segment === "." || segment === "") &&
    PUBLISHABLE.has(path.split("/").at(-1) ?? "") &&
    !path.includes("node_modules/")
  );
}

function parseDigests(text: string): Map<string, string> {
  const parsed = JSON.parse(text || "{}") as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("LOCKFILE_SHA256 is not an object of lockfile digests");
  }
  const digests = new Map<string, string>();
  for (const [path, digest] of Object.entries(parsed)) {
    if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new Error("LOCKFILE_SHA256 holds a malformed digest");
    }
    digests.set(path, digest);
  }
  return digests;
}

// Publishes one model-proposed fix on its own branch, once. Only the
// projects whose escalated alerts agent-apply reports fixed are published,
// each whole: its edits are validated again against the base blobs read
// through the API, every manifest is rebuilt from them and must equal the
// uploaded file byte for byte, and its lockfile must match the digest
// agent-apply recorded before any package script ran. results.json only
// selects alert numbers; every alert field in the pull request comes from
// the hash-checked context, and only the alerts the edits target or reach
// are claimed. The ref is created with POST and never updated or deleted.
export async function publishAgent(env: AgentPublishEnvironment, dependencies: PublishDependencies): Promise<string> {
  if (!/^[0-9a-f]{16}$/.test(env.AGENT_KEY) || !/^[0-9a-f]{40}$/.test(env.BASE_SHA) || !isModel(env.MODEL)) {
    throw new Error("The alert set key, base revision or model id is malformed");
  }
  const github = new GitHub(env, dependencies);
  const branch = `${AGENT_BRANCH_PREFIX}${env.AGENT_KEY}`;
  const contextBytes = await dependencies.readFile(env.CONTEXT_FILE);
  if (sha256(contextBytes) !== env.CONTEXT_SHA256) {
    throw new Error("context.json does not match the digest the fix job recorded");
  }
  const context = JSON.parse(decode(contextBytes)) as AgentContext;
  const results = JSON.parse(decode(await dependencies.readFile(join(env.FIX_DIRECTORY, "results.json")))) as FixResults;
  if (context.baseSha !== env.BASE_SHA || results.baseSha !== env.BASE_SHA || context.key !== env.AGENT_KEY) {
    throw new Error("The context, the results and the job inputs name different revisions or alert sets");
  }
  const proposal = JSON.parse(env.EDITS) as Proposal["projects"];
  if (!Array.isArray(proposal)) {
    throw new Error("EDITS is not a list of projects");
  }
  const digests = parseDigests(env.LOCKFILE_SHA256);
  const reportedFixed = new Set(
    (Array.isArray(results.alerts) ? results.alerts : [])
      .filter((alert) => alert?.status === "fixed" && Number.isSafeInteger(alert.number))
      .map((alert) => alert.number),
  );

  const tree = (await github.request<{ tree: TreeEntry[]; truncated: boolean }>(
    "GET",
    `/git/trees/${env.BASE_SHA}?recursive=1`,
  )) as { tree: TreeEntry[]; truncated: boolean };
  if (tree.truncated) {
    throw new Error("The base tree is too large to read in one request");
  }
  const blobs = new Map(tree.tree.filter((entry) => entry.type === "blob").map((entry) => [entry.path, entry.sha]));
  const readBlob = async (path: string): Promise<string | null> => {
    const sha = blobs.get(path);
    if (!sha) {
      return null;
    }
    const blob = (await github.request<{ content: string }>("GET", `/git/blobs/${sha}`)) as { content: string };
    return Buffer.from(blob.content, "base64").toString("utf8");
  };

  const expected = new Map<string, string | null>();
  const fixed: ContextAlert[] = [];
  const published: Edit[] = [];
  const seen = new Set<string>();
  for (const entry of proposal) {
    const scope = context.projects.find((candidate) => candidate.lockfile === entry?.lockfile);
    if (!scope || seen.has(scope.lockfile)) {
      throw new Error("The edits name a project outside the escalated set, or one project twice");
    }
    seen.add(scope.lockfile);
    const project: Project = { dir: scope.dir, manager: scope.manager, lockfile: scope.lockfile };
    const at = (file: string) => (project.dir ? `${project.dir}/${file}` : file);
    const manifests: Record<string, string> = {};
    for (const path of blobs.keys()) {
      const inside = project.dir ? path.startsWith(`${project.dir}/`) : true;
      if (inside && path.split("/").at(-1) === "package.json" && !path.includes("node_modules/")) {
        manifests[path] = (await readBlob(path)) as string;
      }
    }
    const workspace = await readBlob(at("pnpm-workspace.yaml"));
    const lock = (await readBlob(project.lockfile)) ?? "";
    const view = viewFromContext(contextProject(project, manifests, workspace, lock, scope.alerts));
    // Validated whether or not the project is published: the proposal is
    // checked whole, as agent-propose checked it.
    const edits = validateEdits(entry.edits, view);
    const graph = dependencyGraph(project.manager, lock);
    const claimed = scope.alerts.filter((alert) => {
      const reaching = reachingPackages(graph, [alert.package]);
      return (
        reportedFixed.has(alert.number) &&
        edits.some((edit) => editTarget(edit) === alert.package || reaching.has(edit.key))
      );
    });
    if (claimed.length === 0) {
      continue;
    }
    if (!digests.has(project.lockfile)) {
      throw new Error(`${project.lockfile} has no digest from before the package scripts ran`);
    }
    fixed.push(...claimed);
    published.push(...edits);
    const rebuilt = applyEdits(view, { ...manifests, [at("pnpm-workspace.yaml")]: workspace }, edits);
    for (const [path, content] of Object.entries(rebuilt)) {
      expected.set(path, content);
    }
    expected.set(project.lockfile, null);
  }

  if (fixed.length === 0) {
    dependencies.log("::notice::No fixed alert is claimable by the validated edits; nothing to publish.");
    return "";
  }
  const files = [...results.files].sort();
  if (
    files.some((path) => !safePath(path)) ||
    files.length !== expected.size ||
    files.some((path) => !expected.has(path))
  ) {
    throw new Error("The changed files are not exactly the edited files and lockfiles of the published projects");
  }
  for (const [path, content] of expected) {
    const uploaded = await dependencies.readFile(join(env.FIX_DIRECTORY, "files", path));
    if (content === null ? sha256(uploaded) !== digests.get(path) : decode(uploaded) !== content) {
      throw new Error(`${path} differs from the validated edits`);
    }
  }

  const open = await fetchOpenPullRequests(
    { GH_TOKEN: env.GH_TOKEN, REPO: env.REPO, GITHUB_API_URL: env.GITHUB_API_URL, MIN_AGE_HOURS: "0" },
    { fetch: dependencies.fetch, now: () => new Date(), log: dependencies.log },
  );
  const covered = fixPullRequests(open, env.REPO).filter((pull) => pull.agent);
  if (fixed.some((alert) => covered.some((pull) => pull.covers({ number: alert.number } as never)))) {
    dependencies.log("::notice::An open model-proposed pull request already covers some of these alerts; not publishing.");
    return "";
  }

  const repository = await github.request<{ default_branch: string }>("GET", "");
  const base = (await github.request<CommitObject>("GET", `/git/commits/${env.BASE_SHA}`)) as CommitObject;
  const entries = [];
  for (const path of files) {
    const content = await dependencies.readFile(join(env.FIX_DIRECTORY, "files", path));
    const blob = await github.request<{ sha: string }>("POST", "/git/blobs", {
      content: Buffer.from(content).toString("base64"),
      encoding: "base64",
    });
    entries.push({ path, mode: "100644", type: "blob", sha: blob?.sha });
  }
  const newTree = (await github.request<{ sha: string }>("POST", "/git/trees", {
    base_tree: base.tree.sha,
    tree: entries,
  })) as { sha: string };
  const body = composeAgentBody(env.REPO, env.MODEL, fixed, published);
  const commit = (await github.request<{ sha: string }>("POST", "/git/commits", {
    message: `${AGENT_TITLE}\n\n${body}`,
    tree: newTree.sha,
    parents: [base.sha],
  })) as { sha: string };

  const orphan = new OrphanBranch(`https://github.com/${env.REPO}/tree/${branch}`);
  const owner = env.REPO.split("/")[0];
  const readRef = async (): Promise<string | null> => {
    const ref = await github.request<{ object: { sha: string } }>("GET", `/git/ref/heads/${branch}`, undefined, true);
    return ref?.object?.sha ?? null;
  };
  const pullOn = async (sha: string): Promise<string | null> => {
    const listed = await github.send("GET", `/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}`);
    if (!listed.ok) {
      throw new Error(`Listing the pull requests of ${branch} failed with HTTP ${listed.status}`);
    }
    const pulls = (await listed.json()) as Array<PullRequest & { head?: { sha?: string } }>;
    return pulls.find((pull) => pull.head?.sha === sha)?.html_url ?? null;
  };

  let created: Response | null = null;
  try {
    created = await github.send("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: commit.sha });
  } catch (error) {
    dependencies.log(`::warning::Creating ${branch} failed in transport: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (created?.status === 422) {
    // The branch exists: this alert set had its attempt. A branch with no
    // pull request on its head is an orphan, whichever run created it.
    const head = await readRef();
    if (head === null) {
      throw new Error(`GitHub POST /git/refs failed with HTTP 422 and ${branch} does not exist`);
    }
    // Only a list that succeeded and shows no pull request on the head
    // makes an orphan; a failed list fails red without the orphan report.
    if ((await pullOn(head)) === null) {
      throw orphan;
    }
    dependencies.log(`::notice::${branch} already exists; this alert set had its attempt, nothing written.`);
    return "";
  }
  if (!created?.ok) {
    // The ref may exist although the call failed.
    if ((await readRef()) !== commit.sha) {
      throw new Error(`GitHub POST /git/refs failed with ${created ? `HTTP ${created.status}` : "a transport error"}`);
    }
  }
  dependencies.log(`Created ${branch} at ${commit.sha}.`);

  // From here the branch exists: every failure ends as a pull request found
  // on the commit, or as an orphan report. Nothing deletes the branch.
  try {
    const opened = await github.send("POST", "/pulls", {
      title: AGENT_TITLE,
      head: branch,
      base: repository?.default_branch,
      body,
    });
    if (opened.ok) {
      const pull = (await opened.json()) as PullRequest;
      if (typeof pull?.html_url === "string" && pull.html_url) {
        dependencies.log(`Opened ${pull.html_url}`);
        return pull.html_url;
      }
    }
  } catch (error) {
    dependencies.log(`::warning::Opening the pull request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  // A pull request may exist although the call failed: one already open on
  // the branch (422), or one created before the response was lost.
  let match: string | null;
  try {
    match = await pullOn(commit.sha);
  } catch (error) {
    throw new Error(
      `Could not confirm a pull request for ${branch}; check the branch page (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (match) {
    dependencies.log(`Found ${match}`);
    return match;
  }
  throw orphan;
}

if (import.meta.main) {
  try {
    const required = (name: string) => {
      const value = process.env[name];
      if (!value) {
        throw new Error(`Missing required environment variable ${name}`);
      }
      return value;
    };
    const common = {
      GH_TOKEN: required("GH_TOKEN"),
      REPO: required("REPO"),
      FIX_DIRECTORY: required("FIX_DIRECTORY"),
      GITHUB_API_URL: process.env.GITHUB_API_URL,
    };
    const dependencies = { fetch, readFile: (path: string) => Bun.file(path).bytes(), log: console.log };
    let url: string;
    if (process.env.KIND === "agent") {
      try {
        url = await publishAgent(
          {
            ...common,
            AGENT_KEY: required("AGENT_KEY"),
            BASE_SHA: required("BASE_SHA"),
            EDITS: required("EDITS"),
            MODEL: required("MODEL"),
            CONTEXT_FILE: required("CONTEXT_FILE"),
            CONTEXT_SHA256: required("CONTEXT_SHA256"),
            LOCKFILE_SHA256: required("LOCKFILE_SHA256"),
          },
          dependencies,
        );
      } catch (error) {
        if (error instanceof OrphanBranch && process.env.GITHUB_OUTPUT) {
          writeFileSync(process.env.GITHUB_OUTPUT, `orphan-url=${error.url}\n`, { flag: "a" });
        }
        throw error;
      }
    } else {
      url = await publish(common, dependencies);
    }
    if (process.env.GITHUB_OUTPUT) {
      writeFileSync(process.env.GITHUB_OUTPUT, `pull-request-url=${url}\n`, { flag: "a" });
    }
    if (url && process.env.GITHUB_STEP_SUMMARY) {
      writeFileSync(process.env.GITHUB_STEP_SUMMARY, `Fix pull request: ${url}\n`, { flag: "a" });
    }
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
