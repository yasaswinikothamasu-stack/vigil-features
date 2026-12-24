import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * Encrypts the Google tokens kept in UserOAuthTokens (AES-256-GCM).
 * Each value is tied to its owner, so a token copied to another user's record does not decrypt.
 */
const PREFIX = "enc:v1:";
export const ENCRYPTED = /^enc:v1:/;

function key(): Buffer {
  const secret = process.env.TOKEN_ENCRYPTION_KEY?.trim();
  if (!secret || secret.length < 32) {
    throw new Error("TOKEN_ENCRYPTION_KEY must be set to at least 32 random characters");
  }
  return createHash("sha256").update(secret).digest();
}

/** Throws when the key is missing, so the server stops at startup and not at the first sign-in. */
export const assertTokenKey = (): void => void key();

export function encryptToken(token: string, ownerUserId: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(Buffer.from(ownerUserId));
  const data = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}

export function decryptToken(stored: string, ownerUserId: string): string {
  if (!ENCRYPTED.test(stored)) return stored; // saved before tokens were encrypted
  try {
    const raw = Buffer.from(stored.slice(PREFIX.length), "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key(), raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(ownerUserId));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("The saved Gmail token cannot be decrypted. Check TOKEN_ENCRYPTION_KEY, or connect Gmail again.");
  }
}
