/**
 * Stateless, tamper-proof, encrypted blobs (AES-256-GCM).
 *
 * vigil-mcp keeps no database: OAuth client ids, the pending Google sign-in,
 * authorization codes and access tokens are all sealed JSON. That way a restart
 * (e.g. Render free tier waking up) does not log anybody out, and the Vigil JWT
 * inside a token is never readable by the client that holds it.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export type SealKind = "client" | "pending" | "code" | "access";

export class Sealer {
  private readonly key: Buffer;

  constructor(secret: string) {
    if (!secret || secret.length < 32) {
      throw new Error("MCP_AUTH_SECRET must be at least 32 characters");
    }
    this.key = createHash("sha256").update(secret).digest();
  }

  seal(kind: SealKind, data: object, ttlSeconds?: number): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(kind));
    const exp = ttlSeconds ? Math.floor(Date.now() / 1000) + ttlSeconds : undefined;
    const plain = Buffer.from(JSON.stringify({ ...data, exp }));
    const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString("base64url");
  }

  /** Returns the payload, or undefined if forged, of another kind, or expired. */
  unseal<T extends object>(kind: SealKind, token: string | undefined): (T & { exp?: number }) | undefined {
    if (!token) return undefined;
    try {
      const buf = Buffer.from(token, "base64url");
      if (buf.length < 29) return undefined;
      const decipher = createDecipheriv("aes-256-gcm", this.key, buf.subarray(0, 12));
      decipher.setAAD(Buffer.from(kind));
      decipher.setAuthTag(buf.subarray(12, 28));
      const plain = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]);
      const data = JSON.parse(plain.toString("utf8"));
      if (typeof data.exp === "number" && data.exp < Date.now() / 1000) return undefined;
      return data;
    } catch {
      return undefined;
    }
  }
}

export const shortHash = (value: string) => createHash("sha256").update(value).digest("base64url").slice(0, 22);
