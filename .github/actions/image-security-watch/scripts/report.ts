import { appendFile } from "node:fs/promises";

import { APP_LOGIN, BRANCH_PREFIX, escapeSlack, requireEnv, setHash } from "./lib.ts";
import type { PublishItem, PublishResult } from "./publish.ts";
import type { Plan, StandingClass } from "./scan.ts";

export interface ReportState {
  announced: number[];
  stale: number[];
  sets: Record<string, string>;
  daily: Record<string, string>;
  // Images not examined in the previous run; an image is reported only when
  // two runs in a row could not examine it.
  lastNotExamined: string[];
  // Item keys per standing class, so items of an image a run could not
  // examine are carried forward instead of read as resolved.
  items: Record<string, string[]>;
  // scannedAt of the newest plan applied; an older plan is ignored.
  lastPlanAt: string;
}

export interface OpenPullRequest {
  number: number;
  url: string;
  title: string;
  createdAt: string;
  unmergeable: boolean;
}

export interface ReportInput {
  repository: string;
  runUrl: string;
  plan: Plan | null;
  publish: PublishResult | null;
  scanResult: string;
  // The regenerate job's result; empty or `skipped` when it did not run.
  regenerateResult?: string;
  publishResult: string;
  pulls: OpenPullRequest[];
  // Set when some pull request details could not be read in time.
  pullsIncomplete?: string;
  state: ReportState;
  now: Date;
  dryRun: boolean;
}

export interface ReportOutput {
  lines: string[];
  state: ReportState;
}

const STALE_MS = 2 * 86_400_000;
const PER_CLASS = 10;
const DETAIL_CONCURRENCY = 4;
const DETAIL_BUDGET_MS = 90_000;

// Standing classes whose cause does not depend on the pinned version; their
// keys leave the tag out so a routine version bump does not post them again.
const VERSION_FREE: ReadonlySet<StandingClass> = new Set(["no-label", "unconfirmed-source", "no-releases"]);

export function imageName(reference: string): string {
  const bare = reference.split("@")[0];
  const colon = bare.lastIndexOf(":");
  return colon > bare.lastIndexOf("/") ? bare.slice(0, colon) : bare;
}

export function standingKey(item: Plan["standing"][number]): string {
  if (item.class === "unreadable") {
    return `|${item.path ?? ""}|${item.detail}`;
  }
  if (VERSION_FREE.has(item.class)) {
    const image = item.image ?? "";
    const tag = image.split("@")[0].slice(imageName(image).length + 1);
    return `${imageName(image)}|${tag ? item.detail.split(tag).join("") : item.detail}`;
  }
  return `${item.image ?? ""}|${item.path ?? ""}|${item.line ?? ""}|${item.detail}`;
}

const STANDING_TEXT: Record<StandingClass, string> = {
  unreadable: "pin not readable; give the tag a repository beside it or pin the full reference",
  "no-label": "image has no GitHub source label; check its advisories by hand",
  "unconfirmed-source": "source not confirmed; add an image-sources entry to the caller once the image is verified as the project's",
  "no-releases": "source project publishes no releases; check its advisories by hand",
  "major-only": "fix only in a new major version; plan the upgrade",
  "missing-tag": "fix tag missing from the pinned registry repository; move the pin to a repository that publishes it",
  "target-source-mismatch": "fix tag's image names another source; check the registry repository before moving the pin",
  "procedure-bound": "procedure-bound image with a fix available; schedule its upgrade procedure",
  capped: "too many releases or advisories to read in one run; check this image by hand",
};

function emptyState(): ReportState {
  return { announced: [], stale: [], sets: {}, daily: {}, lastNotExamined: [], items: {}, lastPlanAt: "" };
}

export function normaliseState(value: unknown): ReportState {
  const state = emptyState();
  if (value && typeof value === "object") {
    const raw = value as Partial<ReportState>;
    state.announced = Array.isArray(raw.announced) ? raw.announced.filter(Number.isInteger) : [];
    state.stale = Array.isArray(raw.stale) ? raw.stale.filter(Number.isInteger) : [];
    state.sets = raw.sets && typeof raw.sets === "object" ? { ...raw.sets } : {};
    state.daily = raw.daily && typeof raw.daily === "object" ? { ...raw.daily } : {};
    state.lastNotExamined = Array.isArray(raw.lastNotExamined) ? raw.lastNotExamined.filter((item) => typeof item === "string") : [];
    state.items = {};
    if (raw.items && typeof raw.items === "object") {
      for (const [key, value] of Object.entries(raw.items)) {
        if (Array.isArray(value)) {
          state.items[key] = value.filter((item) => typeof item === "string");
        }
      }
    }
    state.lastPlanAt = typeof raw.lastPlanAt === "string" ? raw.lastPlanAt : "";
  }
  return state;
}

function link(url: string, text: string): string {
  return `<${url}|${escapeSlack(text)}>`;
}

function capped(lines: string[], runUrl: string): string[] {
  if (lines.length <= PER_CLASS) {
    return lines;
  }
  return [...lines.slice(0, PER_CLASS), `• ${link(runUrl, `${lines.length - PER_CLASS} more`)} in the run summary`];
}

// A class of lines is posted when its set differs from the last posted set;
// an empty set is recorded silently so that a recurrence posts again.
function onChange(state: ReportState, key: string, items: string[], render: () => string[], out: string[]): void {
  const hash = items.length > 0 ? setHash(items) : "";
  if (state.sets[key] !== hash && items.length > 0) {
    out.push(...render());
  }
  if (hash) {
    state.sets[key] = hash;
  } else {
    delete state.sets[key];
  }
}

function publishLine(item: PublishItem, repository: string, runUrl: string): string {
  const pull = item.pullRequest ? link(item.pullRequest.url, `#${item.pullRequest.number}`) : "";
  const branch = link(`https://github.com/${repository}/tree/${item.branch}`, item.branch);
  switch (item.kind) {
    case "mismatch":
      return `• ${pull} (${escapeSlack(item.image)} to ${escapeSlack(item.target)}): its head no longer holds the planned pins; check the branch or close the pull request`;
    case "superseded":
      return `• ${pull}: superseded by ${link(item.supersededBy?.url ?? runUrl, `#${item.supersededBy?.number ?? ""}`)}, its pins changed on the default branch; close it`;
    case "not-in-open-pr":
      return `• ${escapeSlack(item.image)} pins in ${escapeSlack((item.paths ?? []).join(", "))} are not in open ${pull}; merge or close it and the next run covers them`;
    case "conflicting-branch":
      return `• ${branch}: branch exists without a verifiable change; delete it and the next run recreates it`;
    case "reverted":
      return `• ${escapeSlack(item.image)}: the fix in ${pull} was reverted and the pins are affected again; open a new fix, or comment on ${pull} why the pins stay`;
    case "rejected":
      return `• ${escapeSlack(item.image)}: ${pull} was closed unmerged and the pins are still affected; reopen it, or comment on it why the pins stay`;
    case "head-moved":
      return `• ${escapeSlack(item.image)} to ${escapeSlack(item.target)}: the default branch moved twice while its pull request was being opened; the next run retries, check ${link(runUrl, "the run")} if this repeats`;
    case "regenerate-failed":
      return `• ${escapeSlack(item.image)} to ${escapeSlack(item.target)}: not opened, the caller's regenerate command could not produce its files (${escapeSlack(item.message ?? "unknown error")}); fix the command or its allowed-paths input`;
    case "error":
      return `• ${escapeSlack(item.image)} to ${escapeSlack(item.target)}: opening the pull request failed (${escapeSlack(item.message ?? "unknown error")}); the next run retries, check ${link(runUrl, "the run")} if this repeats`;
    default:
      return `• ${escapeSlack(item.image)}: ${item.kind}`;
  }
}

export function composeReport(input: ReportInput): ReportOutput {
  const state = normaliseState(input.state);
  const lines: string[] = [];
  const now = input.now;
  const date = now.toISOString().slice(0, 10);
  const open = new Set(input.pulls.map((pull) => pull.number));

  for (const pull of input.pulls) {
    if (!state.announced.includes(pull.number)) {
      lines.push(
        `• ${link(pull.url, `#${pull.number} ${pull.title}`)}: opened; the repository's reviewers review it and merge it once its required checks pass, then apply it through the normal path`,
      );
      state.announced.push(pull.number);
    }
  }
  for (const pull of input.pulls) {
    if (now.getTime() - Date.parse(pull.createdAt) > STALE_MS && !state.stale.includes(pull.number)) {
      lines.push(`• ${link(pull.url, `#${pull.number}`)}: open more than 2 days; merge or close it`);
      state.stale.push(pull.number);
    }
  }
  state.announced = state.announced.filter((number) => open.has(number));
  state.stale = state.stale.filter((number) => open.has(number));

  // An unmergeable pull request is the one line repeated once a UTC day.
  const unmergeable = input.pulls.filter((pull) => pull.unmergeable);
  if (unmergeable.length > 0) {
    const key = `${date}|${setHash(unmergeable.map((pull) => String(pull.number)))}`;
    if (state.daily.unmergeable !== key) {
      lines.push(
        ...unmergeable.map(
          (pull) =>
            `• ${link(pull.url, `#${pull.number}`)}: has merge conflicts; merge the default branch into its branch keeping the new pins. Closing it stops this fix until someone reopens it; the next run does not propose it again`,
        ),
      );
      state.daily.unmergeable = key;
    }
  }

  // A plan older than the newest one applied (a delayed or re-run job) and
  // its publish result are not observations of the current state.
  const plan = input.plan && !(input.plan.scannedAt && state.lastPlanAt && input.plan.scannedAt < state.lastPlanAt) ? input.plan : null;
  if (plan?.scannedAt) {
    state.lastPlanAt = plan.scannedAt;
  }
  const publish = plan ? input.publish : null;
  // State keys move only on a complete observation: a refused, failed or
  // missing publish leaves them as they were.
  const publishComplete = input.publishResult === "success" && publish !== null && !publish.refused && !publish.failed;
  const items = publish?.items ?? [];
  // A pin set the watch could not open stays actionable until it is
  // resolved, so it repeats once a UTC day per distinct set.
  const actionable = items.filter((item) => ["mismatch", "superseded", "not-in-open-pr", "conflicting-branch", "head-moved", "regenerate-failed", "error"].includes(item.kind));
  if (actionable.length > 0) {
    const key = `${date}|${setHash(actionable.map((item) => `${item.kind}|${item.branch}|${item.pullRequest?.number ?? ""}|${(item.paths ?? []).join(",")}`))}`;
    if (state.daily.publish !== key) {
      lines.push(...capped(actionable.map((item) => publishLine(item, input.repository, input.runUrl)), input.runUrl));
      state.daily.publish = key;
    }
  } else if (publishComplete) {
    delete state.daily.publish;
  }
  if (publishComplete) {
    for (const kind of ["reverted", "rejected"] as const) {
      const matching = items.filter((item) => item.kind === kind);
      onChange(
        state,
        kind,
        matching.map((item) => `${item.branch}|${item.pullRequest?.number ?? ""}`),
        () => capped(matching.map((item) => publishLine(item, input.repository, input.runUrl)), input.runUrl),
        lines,
      );
    }
  }

  if (plan) {
    const unexamined = new Set(plan.notExamined.flatMap((item) => [item.image, imageName(item.image)]));
    for (const kind of Object.keys(STANDING_TEXT) as StandingClass[]) {
      const matching = plan.standing.filter((item) => item.class === kind);
      const current = matching.map(standingKey);
      const carried = (state.items[kind] ?? []).filter((key) => unexamined.has(key.split("|")[0]) && !current.includes(key));
      const keys = [...current, ...carried].sort();
      if (keys.length > 0) {
        state.items[kind] = keys;
      } else {
        delete state.items[kind];
      }
      onChange(
        state,
        kind,
        keys,
        () =>
          capped(
            [
              ...matching.map((item) => {
                const subject = item.path
                  ? link(`https://github.com/${input.repository}/blob/${plan.baseSha}/${item.path}#L${item.line}`, `${item.path}:${item.line}`)
                  : link(input.runUrl, item.image ?? "");
                return `• ${subject}: ${escapeSlack(item.detail)}; ${STANDING_TEXT[kind]}`;
              }),
              // An item of an image this run could not examine is still open.
              ...carried.map((key) => {
                const parts = key.split("|");
                return `• ${link(input.runUrl, parts[0])}: ${escapeSlack(parts.at(-1) ?? "")}; ${STANDING_TEXT[kind]} (not examined this run)`;
              }),
            ],
            input.runUrl,
          ),
        lines,
      );
    }
    // An image no run could examine repeats once a UTC day until a scan
    // examines it.
    const current = plan.notExamined.map((item) => item.image);
    const persistent = plan.notExamined.filter((item) => state.lastNotExamined.includes(item.image));
    if (persistent.length > 0) {
      const key = `${date}|${setHash(persistent.map((item) => item.image))}`;
      if (state.daily["not-examined"] !== key) {
        lines.push(
          ...capped(
            persistent.map(
              (item) =>
                `• ${escapeSlack(item.image)}: not examined in two runs (${escapeSlack(item.reason)}); a fix for it can go unnoticed, check ${link(input.runUrl, "the run")}`,
            ),
            input.runUrl,
          ),
        );
        state.daily["not-examined"] = key;
      }
    } else {
      delete state.daily["not-examined"];
    }
    delete state.sets["not-examined"];
    state.lastNotExamined = [...new Set(current)].sort();
  }

  const failures: string[] = [];
  if (input.pullsIncomplete) {
    const key = `${date}|${setHash([input.pullsIncomplete])}`;
    if (state.daily["pulls-incomplete"] !== key) {
      lines.push(`• ${link(input.runUrl, "PR conflict check incomplete")} (scan ${escapeSlack(input.scanResult)}; publish ${escapeSlack(input.publishResult)}): ${escapeSlack(input.pullsIncomplete)}; see the report job`);
      state.daily["pulls-incomplete"] = key;
    }
  } else {
    delete state.daily["pulls-incomplete"];
  }
  const regenerateFailed = input.regenerateResult === "failure" || input.regenerateResult === "cancelled";
  if (regenerateFailed) {
    failures.push(`regeneration ${input.regenerateResult === "failure" ? "failed" : "was cancelled or timed out"}, so nothing was published`);
  }
  if (plan && plan.entries.length > 0 && !input.dryRun && !regenerateFailed && input.publishResult !== "failure" && input.publishResult !== "cancelled" && !input.publish) {
    failures.push(`${plan.entries.length} planned security pull request(s) not published; the app secrets may not be visible to this repository`);
  }
  if (input.publish?.failed) {
    failures.push(`publish stopped: ${input.publish.failed}`);
  }
  if (input.scanResult !== "success" || !input.plan) {
    failures.push(`scan ${input.scanResult === "success" ? "left no plan" : input.scanResult === "cancelled" ? "was cancelled or timed out" : "failed"}`);
  } else {
    if (input.plan.deadlineHit) {
      failures.push("scan reached its deadline with images unexamined");
    }
    if (input.plan.hostsStopped.length > 0) {
      failures.push(`scan stopped at a rate limit on ${input.plan.hostsStopped.join(", ")}`);
    }
  }
  if (input.publishResult === "failure" || input.publishResult === "cancelled") {
    failures.push(`publish ${input.publishResult === "failure" ? "failed" : "was cancelled or timed out"}`);
  }
  if (input.publish?.refused) {
    failures.push(`publish wrote nothing: ${input.publish.refused}`);
  }
  // Each distinct set of failures posts at once, and a repeat once a day.
  if (failures.length > 0) {
    const key = `${date}|${setHash(failures)}`;
    if (state.daily.failure !== key) {
      lines.push(`• ${link(input.runUrl, "this run")}: ${escapeSlack(failures.join("; "))}; check the run and rerun it`);
      state.daily.failure = key;
    }
  }
  return { lines, state };
}

export function composeMessage(repository: string, lines: string[]): string {
  return [`Image security watch in ${link(`https://github.com/${repository}`, repository)}:`, ...lines].join("\n");
}

interface ReportDependencies {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  log: (message: string) => void;
  now: () => Date;
}

async function github<T>(dependencies: ReportDependencies, apiUrl: string, token: string, path: string, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(20_000);
  const response = await dependencies.fetch(`${apiUrl}${path}`, {
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" },
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  if (!response.ok) {
    throw new Error(`GitHub ${path.split("?")[0]} failed with HTTP ${response.status}; the caller must grant pull-requests: read`);
  }
  return (await response.json()) as T;
}

// The list read must succeed; a detail read that fails or runs out of the
// shared budget leaves that pull request's conflict state unknown, and the
// count is returned for the report's failure line.
export async function openPullRequests(
  dependencies: ReportDependencies,
  apiUrl: string,
  token: string,
  repository: string,
  budgetMs = DETAIL_BUDGET_MS,
): Promise<{ pulls: OpenPullRequest[]; incomplete?: string }> {
  type Listed = { number: number; html_url: string; title: string; created_at: string; user: { login: string } | null; head: { ref: string; repo: { full_name: string } | null } };
  const listed: Listed[] = [];
  for (let page = 1; page <= 10; page++) {
    const body = await github<Listed[]>(dependencies, apiUrl, token, `/repos/${repository}/pulls?state=open&per_page=100&page=${page}`);
    listed.push(...body.filter((pull) => pull.user?.login === APP_LOGIN && pull.head.repo?.full_name === repository && pull.head.ref.startsWith(BRANCH_PREFIX)));
    if (body.length < 100) {
      break;
    }
  }
  const budget = AbortSignal.timeout(budgetMs);
  const pulls: OpenPullRequest[] = [];
  const unread: number[] = [];
  let next = 0;
  const worker = async () => {
    while (next < listed.length) {
      const pull = listed[next++];
      let unmergeable = false;
      try {
        if (budget.aborted) {
          throw new Error("budget spent");
        }
        const detail = await github<{ mergeable: boolean | null; mergeable_state: string }>(
          dependencies,
          apiUrl,
          token,
          `/repos/${repository}/pulls/${pull.number}`,
          budget,
        );
        // GitHub answers null while it is still computing mergeability.
        if (detail.mergeable === null && detail.mergeable_state !== "dirty") {
          throw new Error("mergeability not computed yet");
        }
        unmergeable = detail.mergeable === false || detail.mergeable_state === "dirty";
      } catch {
        unread.push(pull.number);
      }
      pulls.push({ number: pull.number, url: pull.html_url, title: pull.title, createdAt: pull.created_at, unmergeable });
    }
  };
  await Promise.all(Array.from({ length: Math.min(DETAIL_CONCURRENCY, listed.length) }, worker));
  return {
    pulls: pulls.sort((a, b) => a.number - b.number),
    ...(unread.length > 0 ? { incomplete: `${unread.length} security pull request detail read(s) failed, timed out or were still being computed, so their merge conflicts are unknown (${unread.sort((a, b) => a - b).map((number) => `#${number}`).join(", ")})` } : {}),
  };
}

async function postToSlack(dependencies: ReportDependencies, token: string, channel: string, text: string): Promise<void> {
  const call = async (method: string, body: Record<string, unknown>) => {
    const response = await dependencies.fetch(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      throw new Error(`Slack ${method} failed with HTTP ${response.status}`);
    }
    return (await response.json()) as { ok?: boolean; error?: string };
  };
  const message = { channel, text, unfurl_links: false, unfurl_media: false };
  let result = await call("chat.postMessage", message);
  if (result.ok !== true && result.error === "not_in_channel") {
    const joined = await call("conversations.join", { channel });
    if (joined.ok !== true) {
      throw new Error(`Slack conversations.join failed: ${joined.error ?? "unknown error"}`);
    }
    result = await call("chat.postMessage", message);
  }
  if (result.ok !== true) {
    throw new Error(`Slack chat.postMessage failed: ${result.error ?? "unknown error"}`);
  }
}

async function readJson<T>(path: string | undefined): Promise<T | null> {
  if (!path) {
    return null;
  }
  const file = Bun.file(path);
  return (await file.exists()) ? ((await file.json()) as T) : null;
}

// `save=true` lets the workflow save the state only when every line it
// records was delivered, or there was nothing to deliver.
export async function runReport(
  env: Record<string, string | undefined>,
  dependencies: ReportDependencies,
): Promise<{ posted: boolean; save: boolean; lines: string[] }> {
  const repository = requireEnv(env, "REPO");
  const apiUrl = env.GITHUB_API_URL ?? "https://api.github.com";
  const stateFile = requireEnv(env, "STATE_FILE");
  const { pulls, incomplete } = await openPullRequests(dependencies, apiUrl, requireEnv(env, "GH_TOKEN"), repository);
  const previous = normaliseState(await readJson(stateFile));
  const sourceRunUrl = requireEnv(env, "RUN_URL");
  const runUrl = env.GITHUB_RUN_ATTEMPT && !/\/attempts\/\d+$/.test(sourceRunUrl)
    ? `${sourceRunUrl}/attempts/${env.GITHUB_RUN_ATTEMPT}`
    : sourceRunUrl;
  const { lines, state } = composeReport({
    repository,
    runUrl,
    plan: await readJson<Plan>(env.PLAN_FILE),
    publish: await readJson<PublishResult>(env.PUBLISH_FILE),
    scanResult: env.SCAN_RESULT ?? "",
    regenerateResult: env.REGENERATE_RESULT ?? "",
    publishResult: env.PUBLISH_RESULT ?? "",
    pulls,
    ...(incomplete ? { pullsIncomplete: incomplete } : {}),
    state: previous,
    now: dependencies.now(),
    dryRun: env.DRY_RUN === "true",
  });
  const summary = env.GITHUB_STEP_SUMMARY;
  if (lines.length === 0) {
    dependencies.log("Nothing to report.");
    const changed = JSON.stringify(state) !== JSON.stringify(previous);
    if (changed && env.DRY_RUN !== "true") {
      await Bun.write(stateFile, `${JSON.stringify(state)}\n`);
    }
    return { posted: false, save: changed && env.DRY_RUN !== "true", lines };
  }
  const text = composeMessage(repository, lines);
  if (env.DRY_RUN === "true") {
    dependencies.log(`Dry run; would post:\n${text}`);
    return { posted: false, save: false, lines };
  }
  if (!env.SLACK_BOT_TOKEN) {
    const skipped = `Slack report skipped: SLACK_BOT_TOKEN is not set. ${lines.length} line(s) to report; see this run's job summaries.`;
    dependencies.log(`::notice::${skipped}`);
    if (summary) {
      await appendFile(summary, `${skipped}\n`);
    }
    return { posted: false, save: false, lines };
  }
  await postToSlack(dependencies, env.SLACK_BOT_TOKEN, requireEnv(env, "SLACK_CHANNEL_ID"), text);
  dependencies.log(`Posted ${lines.length} line(s).`);
  await Bun.write(stateFile, `${JSON.stringify(state)}\n`);
  return { posted: true, save: true, lines };
}

if (import.meta.main) {
  try {
    const result = await runReport(process.env, { fetch: (input, init) => fetch(input, init), log: console.log, now: () => new Date() });
    if (process.env.GITHUB_OUTPUT) {
      await appendFile(process.env.GITHUB_OUTPUT, `posted=${result.posted}\nsave=${result.save}\n`);
    }
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
