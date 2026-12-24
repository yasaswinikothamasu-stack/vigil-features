import { google } from "googleapis";
import { GraphQLError } from "graphql";
import mercury from "@mercury-js/core";
import { deleteMailDataForever, setMailDataHidden } from "./gmailData";
import { deleteGoogleTokens, hasGoogleTokens, loadGoogleTokens, saveGoogleTokens } from "./gmailTokens";

/** gmail.metadata is what Vigil asks for. gmail.readonly also covers it: vigil-mcp asked for that before. */
const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.metadata",
  "https://www.googleapis.com/auth/gmail.readonly",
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
  if (!info.scopes.some((scope) => GMAIL_SCOPES.includes(scope))) {
    throw new Error("Gmail access was not granted.");
  }

  await saveGoogleTokens(user.id, {
    accessToken,
    refreshToken,
    scope: info.scopes.join(" "),
    expiryDate: new Date(info.expiry_date),
  });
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

const FRESH_FOR_MS = 2 * 60 * 1000;
const REFRESH_WAIT_MS = 5_000;
const refreshing = new Map<string, Promise<void>>();

const syncAndWait = async (queue: any, userId: string) => {
  const state = await mercury.db.EmailSyncState.mongoModel.findOne({ ownerUserId: userId }).lean();
  if (state?.lastSyncedAt && Date.now() - state.lastSyncedAt.getTime() < FRESH_FOR_MS) return;
  if (!(await hasGoogleTokens(userId))) return;

  await startGmailSync(queue, userId);
  const deadline = Date.now() + REFRESH_WAIT_MS;
  while (Date.now() < deadline) {
    const job = await queue.getJob(`gmail-sync-${userId}`);
    const jobState = await job?.getState();
    if (!job || jobState === "completed") return;
    if (jobState === "failed") throw new Error(job.failedReason);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
};

/**
 * Called before answering a question: brings the mail up to date, unless that just happened.
 * Waits a few seconds at most, then the sync finishes in the background and the stored mail is used.
 */
export const refreshGmail = async (queue: any, userId: string): Promise<void> => {
  let refresh = refreshing.get(userId);
  if (!refresh) {
    // The timeout also covers Redis: its client waits forever while disconnected.
    refresh = Promise.race([
      syncAndWait(queue, userId),
      new Promise<void>((resolve) => setTimeout(resolve, REFRESH_WAIT_MS + 1_000)),
    ]).finally(() => refreshing.delete(userId));
    refreshing.set(userId, refresh);
  }
  try {
    await refresh;
  } catch (err: any) {
    // Google's answer when the user removed the access or it expired.
    if (err.message?.includes("invalid_grant")) {
      throw new GraphQLError("Vigil no longer has access to this Gmail account. Please connect Gmail again.");
    }
    console.error("Could not refresh Gmail before answering:", err.message);
  }
};

const SYNC_STOP_TIMEOUT_MS = 20_000;

/** Removes the user's sync job. A running one stops by itself once the tokens are gone. */
const stopGmailSync = async (queue: any, userId: string) => {
  const deadline = Date.now() + SYNC_STOP_TIMEOUT_MS;
  for (;;) {
    const job = await queue.getJob(`gmail-sync-${userId}`);
    if (!job) return;
    if ((await job.getState()) !== "active") {
      try {
        await job.remove();
        return;
      } catch {
        // It started between the two calls: wait for it like any running job.
      }
    }
    if (Date.now() > deadline) {
      throw new Error("Gmail access was removed, but a mail sync is still stopping. Please try again in a minute.");
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
};

/**
 * Ends Vigil's access at Google, forgets the tokens and hides the mail data (soft delete).
 * deleteGmailData removes that data for good. Safe to repeat: finished steps are skipped.
 */
export const disconnectGmail = async (queue: any, userId: string) => {
  let refreshToken: string | undefined;
  try {
    refreshToken = (await loadGoogleTokens(userId))?.refreshToken;
  } catch (err: any) {
    // Unreadable, so it cannot be revoked, but the user must still be able to remove it.
    console.error("Could not read the Gmail token to revoke it:", err.message);
  }
  if (refreshToken) {
    try {
      await new google.auth.OAuth2(process.env.CLIENT_ID, process.env.CLIENT_SECRET).revokeToken(refreshToken);
    } catch (err: any) {
      // invalid_token: the user already removed access in their Google Account.
      if (err?.response?.data?.error !== "invalid_token") {
        console.error("Google did not revoke the Gmail token:", err.message);
        throw new Error("Could not reach Google to remove the Gmail access. Please try again.");
      }
    }
  }
  await deleteGoogleTokens(userId);
  await mercury.db.User.mongoModel.updateOne({ _id: userId }, { $set: { isEmailConsent: false } });
  await stopGmailSync(queue, userId);
  // Without its sync state, connecting again reads the mail that arrived in between.
  await mercury.db.EmailSyncState.mongoModel.deleteMany({ ownerUserId: userId });
  await setMailDataHidden(userId, true);
};

/** The second, confirmed step after disconnecting. While Gmail is connected, a sync would bring the mail back. */
export const deleteGmailData = async (queue: any, userId: string) => {
  if (await hasGoogleTokens(userId)) {
    throw new Error("Disconnect Gmail before deleting its data permanently.");
  }
  await stopGmailSync(queue, userId);
  await deleteMailDataForever(userId);
};
