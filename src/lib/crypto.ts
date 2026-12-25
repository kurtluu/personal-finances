import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const prefix = "enc:v1:";

export function ensureEncryptionKey(dbPath: string) {
  const configured = process.env.APP_ENCRYPTION_KEY;
  if (configured) {
    if (/^[a-f0-9]{64}$/i.test(configured)) return Buffer.from(configured, "hex");
    const decoded = Buffer.from(configured, "base64");
    if (decoded.length === 32 && [decoded.toString("base64"), decoded.toString("base64").replace(/=$/, "")].includes(configured)) {
      return decoded;
    }
    return createHash("sha256").update(configured).digest();
  }

  const path = join(dirname(dbPath), ".encryption-key");
  let key: string;
  try {
    key = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const temporary = `${path}.${randomBytes(12).toString("hex")}`;
    writeFileSync(temporary, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
    try {
      linkSync(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      unlinkSync(temporary);
    }
    key = readFileSync(path, "utf8");
  }
  chmodSync(path, 0o600);
  if (!/^[a-f0-9]{64}$/i.test(key.trim())) throw new Error("Invalid encryption key file.");
  return Buffer.from(key.trim(), "hex");
}

export function isEncrypted(value: string) {
  return value.startsWith(prefix);
}

export function encryptSecret(value: string, dbPath: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", ensureEncryptionKey(dbPath), iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return prefix + [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString("base64")).join(":");
}

export function decryptSecret(value: string, dbPath: string) {
  const parts = value.slice(prefix.length).split(":");
  if (!isEncrypted(value) || parts.length !== 3) throw new Error("Invalid encrypted secret.");
  const [iv, tag, ciphertext] = parts.map(part => Buffer.from(part, "base64"));
  if (iv.length !== 12 || tag.length !== 16) throw new Error("Invalid encrypted secret.");
  const decipher = createDecipheriv("aes-256-gcm", ensureEncryptionKey(dbPath), iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}
