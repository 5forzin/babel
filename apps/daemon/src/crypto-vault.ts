import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Local-first AES-256-GCM vault for encrypting provider API keys, module secrets,
 * and paired remote node tokens at rest in SQLite.
 */
export class LocalSecretVault {
  private readonly key: Buffer;

  constructor(keyFilePath: string) {
    fs.mkdirSync(path.dirname(keyFilePath), { recursive: true });
    if (fs.existsSync(keyFilePath)) {
      const hex = fs.readFileSync(keyFilePath, "utf8").trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        this.key = Buffer.from(hex, "hex");
        return;
      }
    }
    this.key = crypto.randomBytes(32);
    fs.writeFileSync(keyFilePath, this.key.toString("hex"), { encoding: "utf8", mode: 0o600 });
  }

  encrypt(plaintext: string): string {
    if (!plaintext) return "";
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
  }

  decrypt(ciphertext: string | null | undefined): string {
    if (!ciphertext) return "";
    if (!ciphertext.startsWith("v1:")) return ciphertext;
    const parts = ciphertext.split(":");
    if (parts.length !== 4) return "";
    try {
      const iv = Buffer.from(parts[1], "base64");
      const tag = Buffer.from(parts[2], "base64");
      const data = Buffer.from(parts[3], "base64");
      const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    } catch {
      return "";
    }
  }

  hint(secret: string): string | null {
    const trimmed = secret.trim();
    if (!trimmed) return null;
    if (trimmed.length <= 8) return "••••";
    return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
  }
}
