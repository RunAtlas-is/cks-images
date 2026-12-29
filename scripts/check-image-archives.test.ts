import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "check-image-archives.sh");
const NAME = "registry.example.com/pause:1";

let root: string;
let whole: string;

const sha = (content: string) => createHash("sha256").update(content).digest("hex");

/** Writes an OCI archive of a two-platform image that carries only amd64, as `ctr image pull` leaves it. */
function archive(file: string, options: { layer?: string; dropLayer?: boolean } = {}): string {
  const dir = mkdtempSync(join(root, "image-"));
  const blobs = join(dir, "blobs/sha256");
  mkdirSync(blobs, { recursive: true });
  const put = (content: string, stored = content) => {
    writeFileSync(join(blobs, sha(content)), stored);
    return { digest: `sha256:${sha(content)}`, size: content.length };
  };
  const layer = "layer ".repeat(5000);
  const config = put('{"os":"linux"}');
  const layerBlob = put(layer, options.layer);
  if (options.dropLayer) rmSync(join(blobs, sha(layer)));
  const manifest = put(JSON.stringify({ config, layers: [layerBlob] }));
  const index = JSON.stringify({
    manifests: [
      { digest: `sha256:${"0".repeat(64)}`, platform: { os: "linux", architecture: "arm64" } },
      { ...manifest, platform: { os: "linux", architecture: "amd64" } },
    ],
  });
  const image = put(index);
  writeFileSync(join(root, "served"), index);
  writeFileSync(
    join(dir, "index.json"),
    JSON.stringify({ manifests: [{ ...image, annotations: { "io.containerd.image.name": NAME } }] }),
  );
  const made = Bun.spawnSync(["tar", "-cf", file, "-C", dir, "blobs", "index.json"]);
  expect(made.exitCode).toBe(0);
  return file;
}

function run(prepare: (dir: string) => void, arch = "amd64", served = join(root, "served")) {
  const dir = mkdtempSync(join(root, "case-"));
  prepare(dir);
  const result = Bun.spawnSync([SCRIPT, dir, arch], {
    env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, SERVED: served },
  });
  return { code: result.exitCode, text: `${result.stdout}${result.stderr}` };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "image-archives-"));
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin/skopeo"), '#!/bin/sh\nexec cat "$SERVED"\n');
  chmodSync(join(root, "bin/skopeo"), 0o755);
  whole = archive(join(root, "whole.tar"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("check-image-archives", () => {
  test("passes a whole archive", () => {
    expect(run((dir) => copyFileSync(whole, join(dir, "pause:1.tar"))).code).toBe(0);
  });

  test("refuses an archive cut short, beside a whole one", () => {
    const { code, text } = run((dir) => {
      copyFileSync(whole, join(dir, "good.tar"));
      const cut = join(dir, "pause:1.tar");
      copyFileSync(whole, cut);
      truncateSync(cut, statSync(cut).size - 20_000);
    });
    expect(code).toBe(1);
    expect(text).toContain("ok   good.tar");
    expect(text).toContain("BAD  pause:1.tar");
  });

  test("refuses an archive without one of its layers", () => {
    const { code, text } = run((dir) => archive(join(dir, "pause:1.tar"), { dropLayer: true }));
    expect(code).toBe(1);
    expect(text).toContain("is missing");
  });

  test("refuses a layer whose content differs from its digest", () => {
    const { code, text } = run((dir) => archive(join(dir, "pause:1.tar"), { layer: "other" }));
    expect(code).toBe(1);
    expect(text).toContain("does not match its digest");
  });

  test("refuses an image other than the one the registry serves", () => {
    const other = join(root, "other");
    writeFileSync(other, "{}");
    const { code, text } = run((dir) => copyFileSync(whole, join(dir, "pause:1.tar")), "amd64", other);
    expect(code).toBe(1);
    expect(text).toContain("in the registry");
  });

  test("refuses an archive without the platform", () => {
    expect(run((dir) => copyFileSync(whole, join(dir, "pause:1.tar")), "s390x").text).toContain("no linux/s390x image");
  });

  test("refuses an empty directory", () => {
    expect(run(() => {}).code).toBe(1);
  });
});
