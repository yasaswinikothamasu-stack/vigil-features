import mercury from "@mercury-js/core";
import { setMailDataHidden } from "./gmailData";
import { ENCRYPTED, decryptToken, encryptToken } from "./tokenCrypto";

/** The only place that reads or writes Google tokens, so they are always encrypted in the database. */
interface GoogleTokens {
  accessToken?: string | null;
  /** Google sends this only when the user consents; without it the saved one is kept. */
  refreshToken?: string | null;
  scope?: string;
  expiryDate?: Date;
}

const ownerOf = (userId: string) => ({ ownerUserId: userId, provider: "google" });

export async function saveGoogleTokens(userId: string, tokens: GoogleTokens): Promise<void> {
  const id = String(userId);
  const fields: Record<string, unknown> = { scope: tokens.scope, expiryDate: tokens.expiryDate };
  if (tokens.accessToken) fields.accessToken = encryptToken(tokens.accessToken, id);
  if (tokens.refreshToken) fields.refreshToken = encryptToken(tokens.refreshToken, id);

  if (await mercury.db.UserOAuthTokens.mongoModel.findOne(ownerOf(id))) {
    await mercury.db.UserOAuthTokens.mongoModel.updateOne(ownerOf(id), { $set: fields });
    return;
  }
  if (!tokens.refreshToken) {
    throw new Error("First-time Google login must return refresh_token");
  }
  // Connecting again brings back the mail that disconnecting hid.
  await setMailDataHidden(id, false);
  await mercury.db.UserOAuthTokens.create(
    { ...ownerOf(id), ...fields },
    { id: "system", profile: "SUPER_ADMIN" }
  );
}

export async function loadGoogleTokens(
  userId: string
): Promise<{ accessToken?: string; refreshToken: string } | null> {
  const id = String(userId);
  const record = await mercury.db.UserOAuthTokens.mongoModel.findOne(ownerOf(id)).lean();
  if (!record?.refreshToken) return null;
  return {
    accessToken: record.accessToken ? decryptToken(record.accessToken, id) : undefined,
    refreshToken: decryptToken(record.refreshToken, id),
  };
}

export const hasGoogleTokens = async (userId: string): Promise<boolean> =>
  Boolean(await mercury.db.UserOAuthTokens.mongoModel.exists(ownerOf(String(userId))));

export async function deleteGoogleTokens(userId: string): Promise<void> {
  await mercury.db.UserOAuthTokens.mongoModel.deleteOne(ownerOf(String(userId)));
}

/** Encrypts tokens saved by older versions. Does nothing once they are all encrypted. */
export async function encryptStoredTokens(): Promise<number> {
  const model = mercury.db.UserOAuthTokens.mongoModel;
  let changed = 0;
  for (const field of ["accessToken", "refreshToken"]) {
    const plain = await model.find({ [field]: { $type: "string", $not: ENCRYPTED } }).lean();
    for (const record of plain) {
      // Matching the old value keeps a token that was renewed in the meantime.
      const result = await model.updateOne(
        { _id: record._id, [field]: record[field] },
        { $set: { [field]: encryptToken(record[field], String(record.ownerUserId)) } }
      );
      changed += result.modifiedCount;
    }
  }
  return changed;
}
