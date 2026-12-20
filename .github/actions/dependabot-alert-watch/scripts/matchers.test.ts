import { expect, test } from "bun:test";
import { AGENT_BRANCH_PREFIX, branchUpdates, escapeSlack, FIX_AUTHOR, fixPullRequests } from "./watch.ts";

// What the earlier pattern, the name escaped into a RegExp, matched for these
// names and refs, recorded once from it.
const NAMES = ["lodash", "scope/pkg", "a.b", "c++", "x(y)", "dot.js"];
const REFS = ["dependabot/npm_and_yarn/lodash-4.17.21", "dependabot/npm_and_yarn/index/lodash-4.17.21", "lodash-4.17", "dependabot/npm_and_yarn/xlodash-4.17.21", "dependabot/npm_and_yarn/lodash-4", "dependabot/npm_and_yarn/lodash-4.17.21/extra", "dependabot/npm_and_yarn/scope/pkg-1.2.3", "dependabot/npm_and_yarn/a.b-1.0.0", "dependabot/npm_and_yarn/aXb-1.0.0", "dependabot/npm_and_yarn/c++-2.3", "dependabot/npm_and_yarn/x(y)-1.2", "lodash-4.17.21-lodash-4.18", "dependabot/dot.js-1.2-rc.1"];
const MATCHED = [["lodash", "dependabot/npm_and_yarn/lodash-4.17.21"], ["lodash", "dependabot/npm_and_yarn/index/lodash-4.17.21"], ["lodash", "lodash-4.17"], ["lodash", "lodash-4.17.21-lodash-4.18"], ["scope/pkg", "dependabot/npm_and_yarn/scope/pkg-1.2.3"], ["a.b", "dependabot/npm_and_yarn/a.b-1.0.0"], ["c++", "dependabot/npm_and_yarn/c++-2.3"], ["x(y)", "dependabot/npm_and_yarn/x(y)-1.2"], ["dot.js", "dependabot/dot.js-1.2-rc.1"]];

test("a branch name matches as the earlier pattern did, the package name taken as text", () => {
  const matched = new Set(MATCHED.map(([name, ref]) => `${name} ${ref}`));
  for (const name of NAMES) for (const ref of REFS) expect({ name, ref, match: branchUpdates(ref, name) }).toEqual({ name, ref, match: matched.has(`${name} ${ref}`) });
});

test("a model-proposed pull request covers only the alerts it links in this repository", () => {
  const pull = (body: string) => ({ user: { login: FIX_AUTHOR }, head: { ref: `${AGENT_BRANCH_PREFIX}0123456789abcdef`, repo: { full_name: "RunAtlas-is/cks-images" } }, body, html_url: "u", created_at: "t", title: "" });
  const body = "Fixes https://github.com/RunAtlas-is/cks-images/security/dependabot/7 and https://github.com/RunAtlas-is/other/security/dependabot/8 and https://github.com/RunAtlas-is/cks-images/security/dependabot/12.";
  const covering = fixPullRequests([pull(body) as never], "RunAtlas-is/cks-images");
  expect(covering).toHaveLength(1);
  expect([7, 8, 12, 1].map((number) => covering[0].covers({ number } as never))).toEqual([true, false, true, false]);
});

test("Slack text is escaped once per character", () => {
  expect(escapeSlack("a & b < c > d &amp;")).toBe("a &amp; b &lt; c &gt; d &amp;amp;");
});
