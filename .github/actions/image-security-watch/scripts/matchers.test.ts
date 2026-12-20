import { expect, test } from "bun:test";
import { allowedBy, escapeSlack, excludedBy, globMatcher } from "./lib.ts";
import { packageNamesProject } from "./scan.ts";

// What the earlier converter's RegExp matched for these globs and paths,
// recorded once from it.
const PATHS = ["versions.yml", "versionsXyml", "a.yml", "dir/a.yml", "k8s/a.yaml", "k8s/x/y/a.yaml", "k8s/a.yml", "values.yaml", "x/values.yaml", "x/y/values.yaml", "docs", "docs/", "docs/a/b", "abc", "a/c", "abbc", "manifests/a/kustomization.yaml", "manifests/a/b/kustomization.yaml", "x.y+z", "xxy+z", "lab/(x)/main.tf", "a/b", "ab", "aXYb", "a/x/b", ""];
const MATCHED: Record<string, string[]> = {"versions.yml": ["versions.yml"], "*.yml": ["versions.yml", "a.yml"], "k8s/**/*.yaml": ["k8s/a.yaml", "k8s/x/y/a.yaml"], "**/values.yaml": ["values.yaml", "x/values.yaml", "x/y/values.yaml"], "docs/**": ["docs/", "docs/a/b"], "a?c": ["abc"], "manifests/*/kustomization.yaml": ["manifests/a/kustomization.yaml"], "x.y+z": ["x.y+z"], "**": ["versions.yml", "versionsXyml", "a.yml", "dir/a.yml", "k8s/a.yaml", "k8s/x/y/a.yaml", "k8s/a.yml", "values.yaml", "x/values.yaml", "x/y/values.yaml", "docs", "docs/", "docs/a/b", "abc", "a/c", "abbc", "manifests/a/kustomization.yaml", "manifests/a/b/kustomization.yaml", "x.y+z", "xxy+z", "lab/(x)/main.tf", "a/b", "ab", "aXYb", "a/x/b", ""], "*": ["versions.yml", "versionsXyml", "a.yml", "values.yaml", "docs", "abc", "abbc", "x.y+z", "xxy+z", "ab", "aXYb", ""], "lab/(x)/*.tf": ["lab/(x)/main.tf"], "a**b": ["a/b", "ab", "aXYb", "a/x/b"]};

test("a glob matches exactly the paths the earlier converter's pattern matched", () => {
  for (const [glob, matched] of Object.entries(MATCHED)) for (const path of PATHS) expect({ glob, path, match: globMatcher(glob).test(path) }).toEqual({ glob, path, match: matched.includes(path) });
});

test("exclusion and allowed paths keep their rules", () => {
  expect(excludedBy(["lab/**"])("lab/x.yaml")).toBe(true);
  expect(excludedBy(["lab/**"])(".github/workflows/x.yml")).toBe(true);
  expect(excludedBy(["lab/**"])("k8s/x.yaml")).toBe(false);
  expect(allowedBy(["versions.yml"])("versions.yml")).toBe(true);
  expect(allowedBy(["*.yml"])(".github/x.yml")).toBe(false);
  expect(allowedBy(["**"])("../x")).toBe(false);
});

test("a package names its project, as the module path or a major version of it, as text", () => {
  expect(packageNamesProject("github.com/traefik/traefik", "traefik/traefik")).toBe(true);
  expect(packageNamesProject("github.com/Traefik/Traefik/v3", "traefik/traefik")).toBe(true);
  expect(packageNamesProject("github.com/traefik/traefik/v3x", "traefik/traefik")).toBe(false);
  expect(packageNamesProject("github.com/traefik/traefik/v", "traefik/traefik")).toBe(false);
  expect(packageNamesProject("github.com/a.b/c/v2", "aXb/c")).toBe(false);
  expect(packageNamesProject("traefik", "traefik/traefik")).toBe(true);
});

test("Slack text is escaped once per character", () => {
  expect(escapeSlack("a & b < c > d &amp;")).toBe("a &amp; b &lt; c &gt; d &amp;amp;");
});
