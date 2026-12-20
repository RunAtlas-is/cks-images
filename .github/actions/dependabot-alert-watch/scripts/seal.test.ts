import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PUBLIC_KEY_FILE, keygen, openBytes, privateKey, publicKey, sealBytes } from "./seal.ts";

const plain = new TextEncoder().encode('{"alerts":[1,2]}');
const pair = await keygen();
const other = await keygen();

test("a sealed file opens with the private key and label and carries no plaintext", async () => {
  const sealed = await sealBytes(await publicKey(pair.publicPem), "fix", plain);
  expect(Buffer.from(sealed).includes(Buffer.from("alerts"))).toBe(false);
  const opened = await openBytes(await privateKey(pair.privateBase64), "fix", sealed);
  expect(new TextDecoder().decode(opened)).toBe('{"alerts":[1,2]}');
});

test("two seals of the same data differ", async () => {
  const key = await publicKey(pair.publicPem);
  expect(Buffer.from(await sealBytes(key, "fix", plain)).equals(Buffer.from(await sealBytes(key, "fix", plain)))).toBe(false);
});

test("another key, another label, a changed byte or a plain file refuses", async () => {
  const sealed = await sealBytes(await publicKey(pair.publicPem), "fix", plain);
  const key = await privateKey(pair.privateBase64);
  await expect(openBytes(await privateKey(other.privateBase64), "fix", sealed)).rejects.toThrow("does not open");
  await expect(openBytes(key, "agent-fix", sealed)).rejects.toThrow("does not open");
  const changed = new Uint8Array(sealed);
  changed[changed.length - 1] ^= 1;
  await expect(openBytes(key, "fix", changed)).rejects.toThrow("does not open");
  await expect(openBytes(key, "fix", plain)).rejects.toThrow("not a sealed");
  await expect(openBytes(key, "fix", sealed.subarray(0, 40))).rejects.toThrow("truncated");
});

test("a missing or malformed private key refuses", async () => {
  await expect(privateKey(undefined)).rejects.toThrow("not set");
  await expect(privateKey(Buffer.from("not a key").toString("base64"))).rejects.toThrow("PKCS#8");
});

test("the committed public key imports", async () => {
  await publicKey(readFileSync(PUBLIC_KEY_FILE, "utf8"));
});

test("the command line seals a directory with the committed key and refuses to open without the private key", () => {
  const root = mkdtempSync(join(tmpdir(), "seal-test-"));
  try {
    mkdirSync(join(root, "in", "files", "index"), { recursive: true });
    writeFileSync(join(root, "in", "results.json"), '{"alerts":"secret detail"}');
    writeFileSync(join(root, "in", "files", "index", "bun.lock"), "lock");
    const script = join(import.meta.dir, "seal.ts");
    const env = { ...process.env, ARTIFACT_KEY: "" };
    const sealed = Bun.spawnSync(["bun", script, "seal", "fix", join(root, "in"), join(root, "fix.sealed")], { env });
    expect(sealed.exitCode).toBe(0);
    expect(readFileSync(join(root, "fix.sealed")).includes(Buffer.from("secret detail"))).toBe(false);
    const opened = Bun.spawnSync(["bun", script, "open", "fix", join(root, "fix.sealed"), join(root, "out")], { env });
    expect(opened.exitCode).toBe(1);
    expect(opened.stderr.toString()).toContain("ALERT_WATCH_ARTIFACT_KEY is not set");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
