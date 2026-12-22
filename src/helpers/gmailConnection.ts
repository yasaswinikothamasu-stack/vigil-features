import { google } from "googleapis";
import mercury from "@mercury-js/core";

const GMAIL_READ_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.modify",
];

/**
 * Saves the Gmail access a user granted while connecting vigil-mcp.
 * The refresh token comes from a public mutation, so Google is asked whose it is
 * and what it allows before anything is stored.
 */
export const connectGmail = async (
  user: { id: string; email: string },
  refreshToken: string
) => {
  const client = new google.auth.OAuth2(
    process.env.CLIENT_ID,
    process.env.CLIENT_SECRET
  );
  client.setCredentials({ refresh_token: refreshToken });

  let accessToken: string | null | undefined;
  let info: { email?: string; scopes: string[]; expiry_date: number };
  try {
    accessToken = (await client.getAccessToken()).token;
    info = await client.getTokenInfo(accessToken as string);
  } catch {
    throw new Error("Google did not accept the Gmail permission. Please connect again.");
  }
  if (info.email?.toLowerCase() !== user.email.toLowerCase()) {
    throw new Error("The Gmail permission belongs to a different Google account.");
  }
  if (!info.scopes.some((scope) => GMAIL_READ_SCOPES.includes(scope))) {
    throw new Error("Gmail access was not granted.");
  }

  const tokens = {
    accessToken,
    refreshToken,
    scope: info.scopes.join(" "),
    expiryDate: new Date(info.expiry_date),
  };
  const owner = { ownerUserId: user.id, provider: "google" };
  if (await mercury.db.UserOAuthTokens.mongoModel.findOne(owner)) {
    await mercury.db.UserOAuthTokens.mongoModel.updateOne(owner, { $set: tokens });
  } else {
    await mercury.db.UserOAuthTokens.create(
      { ...owner, ...tokens },
      { id: "system", profile: "SUPER_ADMIN" }
    );
  }
  await mercury.db.User.mongoModel.updateOne(
    { _id: user.id },
    { $set: { isEmailConsent: true } }
  );
};

/** Queues a mail sync. A finished job keeps its id, which would make BullMQ ignore a new one. */
export const startGmailSync = async (queue: any, userId: string) => {
  const jobId = `gmail-sync-${userId}`;
  const previous = await queue.getJob(jobId);
  if (previous && ["completed", "failed"].includes(await previous.getState())) {
    await previous.remove();
  }
  await queue.add("email-ingestion", { ownerUserId: userId }, { jobId, removeOnComplete: false });
};
