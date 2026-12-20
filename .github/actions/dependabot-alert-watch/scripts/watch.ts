import { appendFile } from "node:fs/promises";

import { RULES, type Rule } from "./edits.ts";

export interface AlertNode {
  number: number;
  createdAt: string;
  vulnerableManifestPath: string;
  securityAdvisory: { ghsaId: string; severity: string } | null;
  securityVulnerability: {
    package: { name: string; ecosystem: string };
    vulnerableVersionRange: string;
    firstPatchedVersion: { identifier: string } | null;
  } | null;
  dependabotUpdate: {
    error: { errorType: string; title: string } | null;
  } | null;
}

interface AlertsResponse {
  data?: {
    repository: {
      vulnerabilityAlerts: {
        nodes: AlertNode[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    } | null;
  };
  errors?: Array<{ message: string }>;
}

export interface PullRequest {
  title: string;
  body: string | null;
  user: { login: string } | null;
  head: { ref: string; sha?: string; repo?: { full_name: string } | null };
  html_url?: string;
  created_at?: string;
}

// The branch of the one pull request per repository the fixer maintains.
export const BRANCH = "security/dependabot-alert-fix";
// Each model-proposed fix has its own branch, this prefix and the key of the
// alert set it was proposed for.
export const AGENT_BRANCH_PREFIX = "security/dependabot-alert-agent-";
// The login of the app that publishes both kinds of fix pull request. Any
// other app, or a workflow token, can open a pull request on these branch
// names, so the login and the head repository decide whether one counts.
export const FIX_AUTHOR = "atlas-cloud-agent[bot]";

export function fixerAuthored(pull: PullRequest, repo: string, author = FIX_AUTHOR): boolean {
  return pull.user?.login === author && pull.head.repo?.full_name === repo;
}

interface SlackResponse {
  ok: boolean;
  error?: string;
  ts?: string;
}

export interface WatchEnvironment {
  GH_TOKEN: string;
  REPO: string;
  MIN_AGE_HOURS: string;
  DRY_RUN?: string;
  SLACK_BOT_TOKEN?: string;
  SLACK_CHANNEL_ID?: string;
  GITHUB_GRAPHQL_URL?: string;
  GITHUB_API_URL?: string;
  FIX_RESULTS_FILE?: string;
  FIX_PULL_REQUEST_URL?: string;
  AGENT_RESULTS_FILE?: string;
  AGENT_PULL_REQUEST_URL?: string;
  AGENT_REASON?: string;
  AGENT_URL?: string;
  AGENT_RULE?: string;
  AGENT_REPEATED?: string;
  AGENT_ORPHAN_URL?: string;
  AGENT_RUN_URL?: string;
  // Why the publish job left this run's fix pull request without
  // auto-merge, when it did.
  AUTO_MERGE_NOTE?: string;
  GITHUB_OUTPUT?: string;
  GITHUB_STEP_SUMMARY?: string;
}

// What the fixer (fix.ts) did with one alert. "fixed" means the change is in
// the fix pull request when one was published; any other alert carries the
// reason it was left for a person.
export interface FixOutcome {
  number: number;
  ghsaId: string;
  packageName: string;
  manifestPath: string;
  status: "fixed" | "unfixed";
  detail: string;
  // The deterministic steps left it unfixed for a reason a model-proposed
  // edit set may resolve.
  escalate?: boolean;
  // The model whose validated edits fixed it, for a model-proposed fix.
  model?: string;
  // Held back only until an added package version is old enough; a later
  // run retries it, so it is not reported.
  waiting?: boolean;
  // The advisory's exact fixing version, name@version, that skips the
  // release age in this fix.
  releaseAgeExempt?: string;
}

export interface FixResults {
  baseSha: string;
  alerts: FixOutcome[];
  files: string[];
  // Release age exclusions removed because their version is old enough.
  pruned?: string[];
}

export interface WatchDependencies {
  fetch: typeof fetch;
  now: () => Date;
  log: (message: string) => void;
}

const defaultDependencies: WatchDependencies = {
  fetch,
  now: () => new Date(),
  log: console.log,
};

const ALERTS_QUERY = `
query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    vulnerabilityAlerts(first: 100, states: OPEN, after: $cursor) {
      nodes {
        number
        createdAt
        vulnerableManifestPath
        securityAdvisory { ghsaId severity }
        securityVulnerability {
          package { name ecosystem }
          vulnerableVersionRange
          firstPatchedVersion { identifier }
        }
        dependabotUpdate {
          error { errorType title }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

// Whether an open Dependabot pull request updates the package, read from the
// forms Dependabot writes: "bump <name> from" in a single-package title,
// "[<name>](" or "`<name>`" in the body and its grouped-update table, and
// "<name>-<version>" as the last segment of a single-package branch name
// (Dependabot drops a scope's "@"). The alert's own
// dependabotUpdate.pullRequest link is not used: the workflow token reads it
// as null, and it can point at a pull request that does not update the
// alert's package.
export function pullRequestUpdates(pull: PullRequest, packageName: string): boolean {
  const name = packageName.toLowerCase();
  const text = `${pull.title}\n${pull.body ?? ""}`.toLowerCase();
  return (
    text.includes(`bump ${name} from`) ||
    text.includes(`[${name}](`) ||
    text.includes(`\`${name}\``) ||
    branchUpdates(pull.head.ref.toLowerCase(), name.replace(/^@/, ""))
  );
}

// An alert with an open Dependabot pull request is already on a path to a
// fix: auto-merge lands it when CI is green, and the failure notifier reports
// it when CI is red. What neither covers is an alert with no open pull
// request, which Dependabot reports only on the alert page.
export function unattendedAlerts(
  alerts: AlertNode[],
  pulls: PullRequest[],
  now: Date,
  minAgeHours: number,
): AlertNode[] {
  const cutoff = now.getTime() - minAgeHours * 60 * 60 * 1000;
  const dependabotPulls = pulls.filter(
    (pull) => pull.user?.login === "dependabot[bot]",
  );
  return alerts
    .filter((alert) => Date.parse(alert.createdAt) <= cutoff)
    .filter((alert) => {
      const name = alert.securityVulnerability?.package.name;
      return !(name && dependabotPulls.some((pull) => pullRequestUpdates(pull, name)));
    })
    .sort((a, b) => a.number - b.number);
}

export interface CoveringPullRequest {
  url: string;
  agent: boolean;
  createdAt: string;
  covers: (alert: AlertNode) => boolean;
}

// Whether a branch name ends in "<name>-<major>.<minor>...", the name starting
// the branch or following a "/": compared as text, so the package name is
// never read as a pattern.
export function branchUpdates(ref: string, name: string): boolean {
  const prefix = `${name}-`;
  for (let at = ref.indexOf(prefix); at >= 0; at = ref.indexOf(prefix, at + 1)) {
    if (at > 0 && ref[at - 1] !== "/") continue;
    if (/^\d+\.\d+[^/]*$/.test(ref.slice(at + prefix.length))) return true;
  }
  return false;
}

// The open pull requests the fixer wrote and the alerts each one fixes. The
// deterministic one names its advisories by GHSA id. A model-proposed one
// fixes only the alerts it links, so it covers them by alert number: another
// alert of the same advisory, in a project it left alone, stays uncovered.
export function fixPullRequests(pulls: PullRequest[], repo: string): CoveringPullRequest[] {
  // Every Dependabot alert link, its repository compared as text afterwards.
  const link = /https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/security\/dependabot\/(\d+)\b/g;
  return pulls
    .filter((pull) => fixerAuthored(pull, repo))
    .flatMap((pull): CoveringPullRequest[] => {
      const base = { url: pull.html_url ?? "", createdAt: pull.created_at ?? "" };
      if (pull.head.ref === BRANCH) {
        const ghsaIds = new Set((pull.body ?? "").match(/GHSA(?:-[0-9a-z]{4}){3}/g) ?? []);
        return [{ ...base, agent: false, covers: (alert) => ghsaIds.has(alert.securityAdvisory?.ghsaId ?? "") }];
      }
      if (pull.head.ref.startsWith(AGENT_BRANCH_PREFIX)) {
        const numbers = new Set([...(pull.body ?? "").matchAll(link)].filter((match) => match[1] === repo).map((match) => Number(match[2])));
        return [{ ...base, agent: true, covers: (alert) => numbers.has(alert.number) }];
      }
      return [];
    });
}

// Unattended alerts no open fix pull request already fixes.
export function uncoveredAlerts(unattended: AlertNode[], pulls: PullRequest[], repo: string): AlertNode[] {
  const covering = fixPullRequests(pulls, repo);
  return unattended.filter((alert) => !covering.some((pull) => pull.covers(alert)));
}

// Slack's three control characters as its entities, in one pass.
const SLACK_ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
export function escapeSlack(value: string): string {
  return value.replace(/[&<>]/g, (character) => SLACK_ENTITIES[character]);
}

function describeOutcome(alert: AlertNode, fix: FixOutcome | undefined): string {
  const error = alert.dependabotUpdate?.error;
  const dependabot = error
    ? `Dependabot error: ${escapeSlack(error.title)} (${escapeSlack(error.errorType)})`
    : "no open Dependabot pull request updates it";
  if (!fix) {
    return dependabot;
  }
  const reason =
    fix.status === "fixed"
      ? "the fixer updated it, but no fix pull request was published"
      : fix.detail;
  return `${dependabot}; not fixed automatically: ${escapeSlack(reason)}`;
}

function plural(count: number): string {
  return count === 1 ? "1 alert" : `${count} alerts`;
}

// A fix pull request and the alert numbers it covers. The deterministic one
// covers the alerts whose advisories its body names; a model-proposed one
// covers the alerts it links.
export interface PullRequestGroup {
  url: string;
  kind: "deterministic" | "agent";
  alerts: number[];
  ageDays?: number;
  // What keeps a deterministic pull request from merging by itself; one
  // without it is on its way to auto-merge and is not reported.
  attention?: string;
}

// The state of a deterministic fix pull request, from a read the workflow
// token's pull-requests and contents read permissions allow. Check runs need
// checks read, which callers do not grant, so a failed required check shows
// as a merge state of BLOCKED that outlasts FIX_PULL_REQUEST_BLOCKED_HOURS.
export interface PullRequestHealth {
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  mergeable: string;
  mergeStateStatus: string;
  autoMergeEnabled: boolean;
  unresolvedThreads: number;
  // More than one page of review threads: the count above is incomplete.
  threadsTruncated?: boolean;
  // The stale limit counts from the opening, so updates cannot defer it.
  createdAt: string;
  // The blocked limit counts from the head commit, so an update restarts
  // the checks' clock.
  headCommittedAt: string;
}

// CI and the review take minutes; a pull request with auto-merge enabled
// that is still blocked after this long has a failed or missing required
// check.
export const FIX_PULL_REQUEST_BLOCKED_HOURS = 12;
// Auto-merge lands a healthy pull request within the hour, so one still
// open after this long is stuck whatever its merge state says.
export const FIX_PULL_REQUEST_STALE_DAYS = 2;

// Why a deterministic fix pull request needs a person, or null when it is
// merged, closed, or on its way to auto-merge.
export function fixPullRequestAttention(
  health: PullRequestHealth,
  now: Date,
  autoMergeNote = "",
): string | null {
  if (health.state !== "OPEN") {
    return null;
  }
  const problems: string[] = [];
  if (health.isDraft) {
    problems.push("it is a draft");
  }
  if (health.mergeable === "CONFLICTING" || health.mergeStateStatus === "DIRTY") {
    problems.push("it has merge conflicts");
  }
  if (health.threadsTruncated) {
    problems.push("it has more than 100 review threads, too many to check");
  } else if (health.unresolvedThreads > 0) {
    problems.push(
      health.unresolvedThreads === 1
        ? "it has 1 unresolved review thread"
        : `it has ${health.unresolvedThreads} unresolved review threads`,
    );
  }
  if (health.mergeStateStatus === "UNSTABLE") {
    problems.push("a check failed");
  }
  if (!health.autoMergeEnabled) {
    problems.push(autoMergeNote ? `auto-merge is not enabled (${autoMergeNote})` : "auto-merge is not enabled");
  }
  const openHours = (now.getTime() - Date.parse(health.createdAt)) / 3_600_000;
  const headHours = (now.getTime() - Date.parse(health.headCommittedAt)) / 3_600_000;
  if (problems.length === 0) {
    if (openHours >= FIX_PULL_REQUEST_STALE_DAYS * 24) {
      problems.push(`it has been open for ${Math.floor(openHours / 24)} days without merging`);
    } else if (health.mergeStateStatus === "BLOCKED" && headHours >= FIX_PULL_REQUEST_BLOCKED_HOURS) {
      problems.push(`it has been blocked from merging for ${Math.floor(headHours)} hours, so a required check failed or never reported`);
    }
  }
  return problems.length > 0 ? problems.join("; ") : null;
}

// Why the model escalation of this run's escalated alerts gave no pull
// request (agent-propose's reason output), for the alerts it concerns.
export interface AgentNote {
  reason: string;
  url?: string;
  rule?: string;
  repeated?: boolean;
  alerts: number[];
  // The workflow run, linked from every failure sentence.
  runUrl?: string;
}

export const AGENT_PULL_REQUEST_STALE_DAYS = 7;

function pullNumber(url: string): string {
  return url.split("/").at(-1) ?? "";
}

const FAILURE_REASONS = new Set(["lookup-failed", "http-error", "timeout", "no-valid-json", "rule-rejected", "publish-failed"]);

// The one sentence for each reason, with a link to the run for a failure;
// null for a reason that needs no line.
export function agentNoteText(note: AgentNote): string | null {
  const text = agentNoteSentence(note);
  const runUrl = note.runUrl && /^https:\/\/[^\s<>|]+$/.test(note.runUrl) ? note.runUrl : "";
  return text && runUrl && FAILURE_REASONS.has(note.reason) ? `${text} See the <${runUrl}|run log>.` : text;
}

function agentNoteSentence(note: AgentNote): string | null {
  const link = note.url ? `<${note.url}|${note.reason === "orphan" ? "model-proposed fix branch" : `#${pullNumber(note.url)}`}>` : "";
  switch (note.reason) {
    case "rejected":
      return `A model-proposed fix for these alerts was closed without merging: ${link}. Delete its branch on the pull request page to allow one new attempt.`;
    case "orphan":
      return `The ${link} for these alerts has no pull request. Delete it to allow a new attempt.`;
    case "lookup-failed":
      return "The fixer could not read the state of its model-proposed fix branch, so it made no model call. The next attempt is on a later day.";
    case "http-error":
    case "timeout": {
      const failure = note.reason === "timeout" ? "timeout" : "HTTP error";
      const repeated = note.repeated ? " The model calls for these alerts have failed on two days in a row." : "";
      return `The model call for these alerts failed (${failure}). Check the OpenRouter API key in the organisation secrets and the provider status. The next attempt is on a later day.${repeated}`;
    }
    case "no-valid-json":
      return "The model gave no usable answer for these alerts. The next attempt is on a later day.";
    case "publish-failed":
      return "The model-proposed fix for these alerts passed its checks but could not be published. The next attempt is on a later day.";
    case "rule-rejected": {
      const rule = note.rule && Object.hasOwn(RULES, note.rule) ? RULES[note.rule as Rule] : "a fixed rule";
      return `The fixer rejected the model's proposed edits (${rule}). The next attempt is on a later day.`;
    }
    default:
      return null;
  }
}

function groupLine(repo: string, group: PullRequestGroup, count: number): string | null {
  const link = `<${group.url}|#${pullNumber(group.url)}>`;
  if (group.kind === "deterministic") {
    if (!group.attention) {
      return null;
    }
    return `Fix pull request ${link} for ${plural(count)} in ${repo} needs a person: ${escapeSlack(group.attention)}.`;
  }
  const lead = `Fix pull request for ${plural(count)} in ${repo}, with dependency edits proposed by a language model`;
  if ((group.ageDays ?? 0) > AGENT_PULL_REQUEST_STALE_DAYS) {
    return `${lead}, open for ${group.ageDays} days. Resolve its conflicts or close it: ${link}`;
  }
  return `${lead}: ${link}`;
}

// Each alert is listed once: under the first pull request that covers it
// (the deterministic one, then model-proposed ones by number), else in the
// list of alerts that need a person.
export function partitionAlerts(
  alerts: AlertNode[],
  groups: PullRequestGroup[],
): { byGroup: Array<{ group: PullRequestGroup; alerts: AlertNode[] }>; remaining: AlertNode[] } {
  const ordered = [...groups].sort(
    (a, b) =>
      Number(a.kind === "agent") - Number(b.kind === "agent") ||
      Number(pullNumber(a.url)) - Number(pullNumber(b.url)),
  );
  const byGroup = ordered.map((group) => ({ group, alerts: [] as AlertNode[] }));
  const remaining: AlertNode[] = [];
  for (const alert of alerts) {
    const slot = byGroup.find((entry) => entry.group.alerts.includes(alert.number));
    if (slot) {
      slot.alerts.push(alert);
    } else {
      remaining.push(alert);
    }
  }
  return { byGroup: byGroup.filter((entry) => entry.alerts.length > 0), remaining };
}

// Alerts a fix pull request covers are left out of the list. A deterministic
// pull request gets a line only when something keeps it from auto-merging; a
// model-proposed one always needs a person's review. An alert held back only
// for its package age is left out too. An empty message means nothing needs
// a person.
export function composeMessage(
  repo: string,
  alerts: AlertNode[],
  minAgeHours: number,
  fixes: FixOutcome[] = [],
  groups: PullRequestGroup[] = [],
  note?: AgentNote,
): string {
  const fixByNumber = new Map(fixes.map((fix) => [fix.number, fix]));
  const partitioned = partitionAlerts(alerts, groups);
  const byGroup = partitioned.byGroup;
  const remaining = partitioned.remaining.filter((alert) => !fixByNumber.get(alert.number)?.waiting);
  const lines = remaining.map((alert) => {
    const url = `https://github.com/${repo}/security/dependabot/${alert.number}`;
    const severity = (alert.securityAdvisory?.severity ?? "unknown").toLowerCase();
    const name = alert.securityVulnerability?.package.name ?? "unknown package";
    const advisory = alert.securityAdvisory?.ghsaId ?? "";
    return `• <${url}|#${alert.number}> ${severity} ${escapeSlack(name)} ${escapeSlack(advisory)} in ${escapeSlack(alert.vulnerableManifestPath)}: ${describeOutcome(alert, fixByNumber.get(alert.number))}`;
  });
  const message: string[] = [];
  if (remaining.length > 0) {
    message.push(
      `Dependabot alerts in ${repo} with no open pull request after ${minAgeHours} hours (${plural(remaining.length)}). Update the dependency by hand or retry from the alert page.`,
      ...lines,
    );
    const noted = note ? remaining.filter((alert) => note.alerts.includes(alert.number)) : [];
    const text = note && noted.length > 0 ? agentNoteText(note) : null;
    if (text) {
      message.push(`${noted.map((alert) => `#${alert.number}`).join(", ")}: ${text}`);
    }
  }
  for (const { group, alerts: covered } of byGroup) {
    const line = groupLine(repo, group, covered.length);
    if (line) {
      message.push(line);
    }
  }
  return message.join("\n");
}

function requireValue(
  env: Partial<WatchEnvironment>,
  key: keyof WatchEnvironment,
): string {
  const value = env[key];
  if (!value) {
    throw new Error(`Missing required environment variable ${key}`);
  }
  return value;
}

export async function fetchOpenAlerts(
  env: WatchEnvironment,
  dependencies: WatchDependencies,
): Promise<AlertNode[]> {
  const [owner, name] = env.REPO.split("/", 2);
  const url = env.GITHUB_GRAPHQL_URL ?? "https://api.github.com/graphql";
  const alerts: AlertNode[] = [];
  let cursor: string | null = null;
  do {
    const response = await dependencies.fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GH_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: ALERTS_QUERY,
        variables: { owner, name, cursor },
      }),
    });
    if (!response.ok) {
      throw new Error(`GitHub GraphQL request failed with HTTP ${response.status}`);
    }
    const result = (await response.json()) as AlertsResponse;
    // A token without Dependabot alerts read gets an error here, not an empty
    // list; failing the run keeps a lost permission from reading as "no alerts".
    if (result.errors?.length) {
      throw new Error(
        `GitHub GraphQL errors: ${result.errors.map((error) => error.message).join("; ")}`,
      );
    }
    const connection = result.data?.repository?.vulnerabilityAlerts;
    if (!connection) {
      throw new Error(`Repository ${env.REPO} returned no vulnerability alerts field`);
    }
    alerts.push(...connection.nodes);
    cursor = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
  } while (cursor);
  return alerts;
}

export async function fetchOpenPullRequests(
  env: WatchEnvironment,
  dependencies: WatchDependencies,
): Promise<PullRequest[]> {
  const baseUrl = env.GITHUB_API_URL ?? "https://api.github.com";
  const pulls: PullRequest[] = [];
  for (let page = 1; ; page++) {
    const response = await dependencies.fetch(
      `${baseUrl}/repos/${env.REPO}/pulls?state=open&per_page=100&page=${page}`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${env.GH_TOKEN}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
      },
    );
    if (!response.ok) {
      throw new Error(`Listing open pull requests failed with HTTP ${response.status}`);
    }
    const batch = (await response.json()) as PullRequest[];
    pulls.push(...batch);
    if (batch.length < 100) {
      return pulls;
    }
  }
}

const PULL_REQUEST_HEALTH_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state
      isDraft
      mergeable
      mergeStateStatus
      createdAt
      autoMergeRequest { enabledAt }
      commits(last: 1) { nodes { commit { committedDate } } }
      reviewThreads(first: 100) { pageInfo { hasNextPage } nodes { isResolved } }
    }
  }
}`;

interface PullRequestHealthResponse {
  data?: {
    repository: {
      pullRequest: {
        state: PullRequestHealth["state"];
        isDraft: boolean;
        mergeable: string;
        mergeStateStatus: string;
        createdAt: string;
        autoMergeRequest: { enabledAt: string } | null;
        commits: { nodes: Array<{ commit: { committedDate: string } }> };
        reviewThreads: { pageInfo: { hasNextPage: boolean }; nodes: Array<{ isResolved: boolean }> };
      } | null;
    } | null;
  };
  errors?: Array<{ message: string }>;
}

export async function fetchPullRequestHealth(
  url: string,
  env: WatchEnvironment,
  dependencies: WatchDependencies,
): Promise<PullRequestHealth> {
  const [owner, name] = env.REPO.split("/", 2);
  const response = await dependencies.fetch(env.GITHUB_GRAPHQL_URL ?? "https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GH_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: PULL_REQUEST_HEALTH_QUERY,
      variables: { owner, name, number: Number(pullNumber(url)) },
    }),
  });
  if (!response.ok) {
    throw new Error(`Reading ${url} failed with HTTP ${response.status}`);
  }
  const result = (await response.json()) as PullRequestHealthResponse;
  if (result.errors?.length) {
    throw new Error(`GitHub GraphQL errors: ${result.errors.map((error) => error.message).join("; ")}`);
  }
  const pull = result.data?.repository?.pullRequest;
  if (!pull) {
    throw new Error(`${url} returned no pull request`);
  }
  return {
    state: pull.state,
    isDraft: pull.isDraft,
    mergeable: pull.mergeable,
    mergeStateStatus: pull.mergeStateStatus,
    autoMergeEnabled: pull.autoMergeRequest !== null,
    unresolvedThreads: pull.reviewThreads.nodes.filter((thread) => !thread.isResolved).length,
    ...(pull.reviewThreads.pageInfo?.hasNextPage ? { threadsTruncated: true } : {}),
    createdAt: pull.createdAt,
    headCommittedAt: pull.commits.nodes[0]?.commit.committedDate ?? "",
  };
}

async function callSlack(
  method: string,
  body: Record<string, unknown>,
  env: WatchEnvironment,
  dependencies: WatchDependencies,
): Promise<SlackResponse> {
  const response = await dependencies.fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${requireValue(env, "SLACK_BOT_TOKEN")}`,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`Slack ${method} failed with HTTP ${response.status}`);
  }
  return (await response.json()) as SlackResponse;
}

// The bot joins the public channel on first use (channels:join), so moving
// SLACK_CHANNEL_ID needs no manual invite.
async function postToSlack(
  text: string,
  env: WatchEnvironment,
  dependencies: WatchDependencies,
): Promise<void> {
  const channel = requireValue(env, "SLACK_CHANNEL_ID");
  const message = { channel, text, unfurl_links: false, unfurl_media: false };
  let result = await callSlack("chat.postMessage", message, env, dependencies);
  if (result.ok !== true && result.error === "not_in_channel") {
    const joined = await callSlack("conversations.join", { channel }, env, dependencies);
    if (joined.ok !== true) {
      throw new Error(
        `Slack conversations.join failed: ${joined.error ?? "unknown error"}`,
      );
    }
    result = await callSlack("chat.postMessage", message, env, dependencies);
  }
  if (result.ok !== true) {
    throw new Error(
      `Slack chat.postMessage failed: ${result.error ?? "unknown error"}`,
    );
  }
  dependencies.log(`Posted to ${channel} ts=${result.ts ?? ""}`);
}

// This run's published pull requests carry the alerts it fixed; open fix
// pull requests from earlier runs carry the alerts they cover. This run's
// deterministic pull request replaces the open one, which is the same
// pull request updated.
export function pullRequestGroups(
  env: Pick<WatchEnvironment, "REPO" | "FIX_PULL_REQUEST_URL" | "AGENT_PULL_REQUEST_URL">,
  pulls: PullRequest[],
  unattended: AlertNode[],
  fixes: FixOutcome[],
  agentFixes: FixOutcome[],
  now: Date,
): PullRequestGroup[] {
  const fixedNumbers = (outcomes: FixOutcome[]) =>
    outcomes.filter((fix) => fix.status === "fixed").map((fix) => fix.number);
  const groups: PullRequestGroup[] = [];
  const deterministicUrl = env.FIX_PULL_REQUEST_URL ?? "";
  const agentUrl = env.AGENT_PULL_REQUEST_URL ?? "";
  if (deterministicUrl) {
    groups.push({ url: deterministicUrl, kind: "deterministic", alerts: fixedNumbers(fixes) });
  }
  if (agentUrl) {
    groups.push({ url: agentUrl, kind: "agent", alerts: fixedNumbers(agentFixes), ageDays: 0 });
  }
  for (const pull of fixPullRequests(pulls, env.REPO)) {
    if (pull.url === agentUrl || (!pull.agent && deterministicUrl)) {
      continue;
    }
    const ageDays = Math.floor((now.getTime() - Date.parse(pull.createdAt)) / 86_400_000);
    groups.push({
      url: pull.url,
      kind: pull.agent ? "agent" : "deterministic",
      alerts: unattended.filter((alert) => pull.covers(alert)).map((alert) => alert.number),
      ...(pull.agent && Number.isFinite(ageDays) ? { ageDays } : {}),
    });
  }
  return groups;
}

export async function runWatch(
  sourceEnv: Partial<WatchEnvironment>,
  dependencies: WatchDependencies = defaultDependencies,
): Promise<AlertNode[]> {
  const minAgeHours = Number(requireValue(sourceEnv, "MIN_AGE_HOURS"));
  if (!Number.isFinite(minAgeHours) || minAgeHours < 0) {
    throw new Error(`MIN_AGE_HOURS must be a non-negative number`);
  }
  const env: WatchEnvironment = {
    ...sourceEnv,
    GH_TOKEN: requireValue(sourceEnv, "GH_TOKEN"),
    REPO: requireValue(sourceEnv, "REPO"),
    MIN_AGE_HOURS: String(minAgeHours),
  };

  const alerts = await fetchOpenAlerts(env, dependencies);
  const pulls = alerts.length > 0 ? await fetchOpenPullRequests(env, dependencies) : [];
  const unattended = unattendedAlerts(
    alerts,
    pulls,
    dependencies.now(),
    minAgeHours,
  );
  dependencies.log(
    `${alerts.length} open alert(s), ${unattended.length} without an open pull request after ${minAgeHours} hours.`,
  );
  if (unattended.length === 0) {
    return unattended;
  }

  const fixes = env.FIX_RESULTS_FILE
    ? ((await Bun.file(env.FIX_RESULTS_FILE).json()) as FixResults).alerts
    : [];
  const agentFixes = env.AGENT_RESULTS_FILE
    ? ((await Bun.file(env.AGENT_RESULTS_FILE).json()) as FixResults).alerts
    : [];
  const groups = pullRequestGroups(env, pulls, unattended, fixes, agentFixes, dependencies.now());
  for (const group of groups) {
    if (group.kind !== "deterministic") {
      continue;
    }
    const health = await fetchPullRequestHealth(group.url, env, dependencies);
    const autoMergeNote = group.url === env.FIX_PULL_REQUEST_URL ? env.AUTO_MERGE_NOTE : "";
    group.attention = fixPullRequestAttention(health, dependencies.now(), autoMergeNote) ?? undefined;
  }
  const escalated = fixes.filter((fix) => fix.escalate).map((fix) => fix.number);
  // A branch this run created but could not open a pull request for is
  // reported by this run; a later run reports it through agent-propose.
  const note: AgentNote | undefined = env.AGENT_ORPHAN_URL
    ? { reason: "orphan", url: env.AGENT_ORPHAN_URL, alerts: escalated, runUrl: env.AGENT_RUN_URL }
    : env.AGENT_REASON
      ? {
          reason: env.AGENT_REASON,
          url: env.AGENT_URL,
          rule: env.AGENT_RULE,
          repeated: env.AGENT_REPEATED === "true",
          alerts: escalated,
          runUrl: env.AGENT_RUN_URL,
        }
      : undefined;
  const text = composeMessage(env.REPO, unattended, minAgeHours, fixes, groups, note);
  if (!text) {
    dependencies.log("Every unattended alert is waiting on its package age or in a fix pull request on its way to auto-merge; nothing to post.");
    return unattended;
  }
  if (env.DRY_RUN === "true") {
    // This repository's run logs are public and its alerts are not, so a dry
    // run logs the count instead of the message.
    dependencies.log(`Dry run; would post a message on ${unattended.length} alert(s) without an open pull request.`);
    return unattended;
  }
  // A caller without the Slack secret still runs the fixer; the report is
  // skipped rather than failing the job. The summary carries the count only,
  // because a public repository's run summary is public and the alerts are not.
  if (!env.SLACK_BOT_TOKEN) {
    const skipped = `Slack report skipped: SLACK_BOT_TOKEN is not set. ${unattended.length} alert(s) without an open pull request after ${minAgeHours} hours; see this repository's Dependabot alerts.`;
    dependencies.log(`::notice::${skipped}`);
    if (env.GITHUB_STEP_SUMMARY) {
      await appendFile(env.GITHUB_STEP_SUMMARY, `${skipped}\n`);
    }
    return unattended;
  }
  await postToSlack(text, env, dependencies);
  // A run that posted nothing records no report, so a later run the same day
  // still reports a pull request that has since stopped on its way to merge.
  if (env.GITHUB_OUTPUT) {
    await appendFile(env.GITHUB_OUTPUT, "posted=true\n");
  }
  return unattended;
}

if (import.meta.main) {
  try {
    await runWatch(process.env);
  } catch (error) {
    console.error(
      `::error::${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
