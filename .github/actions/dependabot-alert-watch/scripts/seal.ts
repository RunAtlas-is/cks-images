// Seals files into one encrypted file for an Actions artifact, and opens it
// again. This repository is public and any signed-in GitHub user can download
// its artifacts, so the alert data one job hands to the next travels sealed.
//
// Sealing takes only the public key committed beside the action
// (artifact-key.pub.pem), so the jobs that run the repository's install and
// test scripts seal without holding any secret. Opening takes the private key
// in the ALERT_WATCH_ARTIFACT_KEY secret (PKCS#8 DER in base64), given only to
// a step that runs before any repository script in its job. Each file has a
// fresh AES-256-GCM key, wrapped with RSA-OAEP (SHA-256), and the artifact's
// label is bound as associated data, so an artifact sealed under one label
// does not open under another. Anyone may seal with the public key; what
// opening proves is only that the data was sealed for that label.
//
// The archive holds regular files and directories only: sealing follows
// links, and opening refuses a link or any other kind of entry, so an
// archive cannot point a reader at a file of the job that opens it.
//
//   bun seal.ts seal <label> <directory> <file> [entry ...]
//   bun seal.ts open <label> <file> <directory>
//   bun seal.ts keygen <public key file>
//
// keygen writes a new public key to the file and the private key, base64, to
// stdout only, for piping straight into `gh secret set`.
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const MAGIC = "dependabot-alert-watch-seal-2\n";
const NONCE_BYTES = 12;
const RSA = { name: "RSA-OAEP", hash: "SHA-256" } as const;

export const PUBLIC_KEY_FILE = join(import.meta.dir, "..", "artifact-key.pub.pem");

function pemBody(pem: string): Uint8Array {
  const match = /^-----BEGIN PUBLIC KEY-----\s+([A-Za-z0-9+/=\s]+?)\s+-----END PUBLIC KEY-----\s*$/.exec(pem);
  if (!match) throw new Error("The artifact public key is not a PEM public key");
  return new Uint8Array(Buffer.from(match[1].replace(/\s+/g, ""), "base64"));
}

export function publicKey(pem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("spki", pemBody(pem), RSA, false, ["wrapKey"]);
}

export async function privateKey(encoded: string | undefined): Promise<CryptoKey> {
  const raw = Buffer.from(encoded ?? "", "base64");
  if (raw.length === 0) throw new Error("ALERT_WATCH_ARTIFACT_KEY is not set");
  try {
    return await crypto.subtle.importKey("pkcs8", new Uint8Array(raw), RSA, false, ["unwrapKey"]);
  } catch {
    throw new Error("ALERT_WATCH_ARTIFACT_KEY is not an RSA private key in base64 PKCS#8");
  }
}

function associated(label: string): Uint8Array {
  if (!/^[a-z0-9-]+$/.test(label)) throw new Error(`The seal label ${label} is not a plain name`);
  return new TextEncoder().encode(`${MAGIC}${label}`);
}

export async function sealBytes(key: CryptoKey, label: string, plain: Uint8Array): Promise<Uint8Array> {
  const content = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
  const wrapped = new Uint8Array(await crypto.subtle.wrapKey("raw", content, key, RSA));
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: associated(label) }, content, plain));
  const length = Buffer.alloc(2);
  length.writeUInt16BE(wrapped.length);
  return new Uint8Array(Buffer.concat([Buffer.from(MAGIC), length, wrapped, nonce, sealed]));
}

export async function openBytes(key: CryptoKey, label: string, data: Uint8Array): Promise<Uint8Array> {
  const head = Buffer.from(MAGIC);
  const bytes = Buffer.from(data);
  if (bytes.length < head.length + 2 || !bytes.subarray(0, head.length).equals(head)) {
    throw new Error("The artifact is not a sealed alert watch artifact");
  }
  const wrappedLength = bytes.readUInt16BE(head.length);
  const start = head.length + 2;
  if (bytes.length < start + wrappedLength + NONCE_BYTES) throw new Error("The sealed artifact is truncated");
  const wrapped = bytes.subarray(start, start + wrappedLength);
  const nonce = bytes.subarray(start + wrappedLength, start + wrappedLength + NONCE_BYTES);
  try {
    const content = await crypto.subtle.unwrapKey("raw", wrapped, key, RSA, { name: "AES-GCM" }, false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce, additionalData: associated(label) },
      content,
      bytes.subarray(start + wrappedLength + NONCE_BYTES),
    );
    return new Uint8Array(plain);
  } catch {
    throw new Error(`The sealed ${label} artifact does not open with this key and label`);
  }
}

export async function keygen(): Promise<{ publicPem: string; privateBase64: string }> {
  const pair = await crypto.subtle.generateKey({ ...RSA, modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["wrapKey", "unwrapKey"]);
  const spki = Buffer.from(await crypto.subtle.exportKey("spki", pair.publicKey)).toString("base64");
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
  const lines = spki.match(/.{1,64}/g) ?? [];
  return { publicPem: `-----BEGIN PUBLIC KEY-----\n${lines.join("\n")}\n-----END PUBLIC KEY-----\n`, privateBase64: pkcs8 };
}

async function seal(label: string, directory: string, file: string, entries: string[]): Promise<void> {
  const key = await publicKey(readFileSync(PUBLIC_KEY_FILE, "utf8"));
  const tar = Bun.spawnSync(
    ["tar", "-czf", "-", "--dereference", "--hard-dereference", "-C", directory, "--", ...(entries.length ? entries : ["."])],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (tar.exitCode !== 0) throw new Error(`tar of ${directory} failed: ${tar.stderr.toString().trim()}`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, await sealBytes(key, label, new Uint8Array(tar.stdout)));
}

// The first entry under root that is not a regular file or a directory.
export function irregularEntry(root: string): string | null {
  for (const name of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    const stat = lstatSync(join(root, name));
    if (!stat.isFile() && !stat.isDirectory()) return name;
  }
  return null;
}

async function open(label: string, file: string, directory: string): Promise<void> {
  const key = await privateKey(process.env.ARTIFACT_KEY);
  const plain = await openBytes(key, label, new Uint8Array(readFileSync(file)));
  if (existsSync(directory)) throw new Error(`${directory} already exists; the ${label} artifact opens only into a new directory`);
  // Unpacked beside the target and moved into place only once every entry
  // reads as a regular file or a directory.
  const staging = `${directory}.opening`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  try {
    const tar = Bun.spawnSync(["tar", "-xzf", "-", "-C", staging, "--no-same-owner", "--no-same-permissions"], { stdin: plain, stdout: "pipe", stderr: "pipe" });
    if (tar.exitCode !== 0) throw new Error(`Unpacking the ${label} artifact failed: ${tar.stderr.toString().trim()}`);
    const irregular = irregularEntry(staging);
    if (irregular !== null) throw new Error(`The ${label} artifact holds ${irregular}, which is not a regular file or a directory`);
    renameSync(staging, directory);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [command, label, from, to, ...entries] = process.argv.slice(2);
  try {
    if (command === "seal" && label && from && to) await seal(label, from, to, entries);
    else if (command === "open" && label && from && to && entries.length === 0) await open(label, from, to);
    else if (command === "keygen" && label && !from) {
      const pair = await keygen();
      writeFileSync(label, pair.publicPem);
      process.stdout.write(pair.privateBase64);
    } else throw new Error("Usage: seal.ts seal <label> <directory> <file> [entry ...] | open <label> <file> <directory> | keygen <public key file>");
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
