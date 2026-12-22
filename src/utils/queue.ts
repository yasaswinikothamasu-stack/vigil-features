import { Worker, Queue } from "bullmq";
import mercury from "@mercury-js/core";
import { google } from "googleapis";
import { redisConnection } from "../utils/redis";
import {calculatePriorityScore,detectCategory,emailcalculatePriorityScore} from "../functions/calcPriorityScore"
import { Body } from "twilio/lib/twiml/MessagingResponse";
/* ─────────────────────────────────────
   Helper: parse "Name <email@x.com>"
───────────────────────────────────── */
function parseFrom(fromHeader: string): {
  senderEmail: string;
  senderName: string;
} {
  const emailMatch =
    fromHeader.match(/<([^>]+)>/) ||
    fromHeader.match(/([^\s]+@[^\s]+)/);

  const senderEmail = emailMatch
    ? emailMatch[1].toLowerCase().trim()
    : fromHeader.toLowerCase().trim();

  const nameMatch = fromHeader.match(/^([^<]+)/);
  const senderName = nameMatch
    ? nameMatch[1].trim().replace(/"/g, "")
    : "";

  return { senderEmail, senderName };
}
function getEmailBody(payload: any): string {
  let body = "";

  if (payload.parts) {
    for (const part of payload.parts) {
      if (part.mimeType === "text/plain" && part.body?.data) {
        body += Buffer.from(
          part.body.data,
          "base64"
        ).toString("utf-8");
      }

      if (part.parts) {
        body += getEmailBody(part);
      }
    }
  } else if (payload.body?.data) {
    body += Buffer.from(
      payload.body.data,
      "base64"
    ).toString("utf-8");
  }

  return body;
}

/** How many Gmail messages.get calls to run at once (quota-safe). */
const GMAIL_FETCH_CONCURRENCY = 20;

/** Returns null for a message deleted since it was listed, so one 404 does not stop the sync. */
async function fetchMessageMetadata(gmail: any, messageId: string) {
  try {
    const msgRes = await gmail.users.messages.get({
      userId: "me",
      id: messageId,
      format: "metadata",
      metadataHeaders: ["From", "Subject"],
    });
    return msgRes.data;
  } catch (err: any) {
    if (Number(err?.code ?? err?.response?.status) === 404) return null;
    throw err;
  }
}

/** Run async work in parallel chunks instead of one-by-one. */
async function mapInChunks<T, R>(
  items: T[],
  chunkSize: number,
  fn: (item: T) => Promise<R>
): Promise<{ results: R[]; elapsedMs: number }> {
  const started = Date.now();
  const results: R[] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize);
    const chunkStarted = Date.now();
    const chunkResults = await Promise.all(chunk.map(fn));
    results.push(...chunkResults);
    console.log(
      `⏱️  Gmail metadata chunk: ${chunk.length} msgs in ${Date.now() - chunkStarted}ms (concurrency=${chunkSize})`
    );
  }
  return { results, elapsedMs: Date.now() - started };
}

function parseMessageHeaders(msgData: any) {
  const headers = msgData.payload?.headers || [];
  const fromHeader = headers.find((h: any) => h.name === "From")?.value;
  const subject =
    headers.find((h: any) => h.name === "Subject")?.value || "";
  const sentAt = new Date(Number(msgData.internalDate));
  const isRead = !msgData.labelIds?.includes("UNREAD");
  const snippet = msgData.snippet || "";
  // metadata format usually has no body; keep helper for compatibility
  const body = getEmailBody(msgData.payload);
  return { fromHeader, subject, sentAt, isRead, snippet, body };
}

/* ─────────────────────────────────────
   ONE-TIME FULL BACKFILL
───────────────────────────────────── */
// async function fullBackfill({
//   gmail,
//   ownerUserId,
// }: {
//   gmail: any;
//   ownerUserId: string;
// }) {
//   console.log("🔁 Starting one-time Gmail backfill");

//   let pageToken: string | undefined;

//   do {
//     const listRes = await gmail.users.messages.list({
//       userId: "me",
//       maxResults: 100,
//       pageToken,
//     });

//     const messages = listRes.data.messages || [];
//     pageToken = listRes.data.nextPageToken || undefined;

//     for (const m of messages) {
//       const msgRes = await gmail.users.messages.get({
//         userId: "me",
//         id: m.id!,
//         format: "metadata",
//         metadataHeaders: ["From", "Subject"],
//       });

//       const headers = msgRes.data.payload?.headers || [];
//       const fromHeader =
//         headers.find((h) => h.name === "From")?.value;
//       if (!fromHeader) continue;

//       const subject =
//         headers.find((h) => h.name === "Subject")?.value || "";

//       const sentAt = new Date(Number(msgRes.data.internalDate));
//       const isRead =
//         !msgRes.data.labelIds?.includes("UNREAD");

//       const { senderEmail, senderName } = parseFrom(fromHeader);

//       const existingMessage =
//         await mercury.db.Message.mongoModel.findOneAndUpdate(
//           {
//             ownerUserId,
//             channel: "EMAIL",
//             messageId: m.id,
//           },
//           {
//             $setOnInsert: {
//               ownerUserId,
//               channel: "EMAIL",
//               messageId: m.id,
//               threadId: msgRes.data.threadId,
//               senderEmail,
//               senderName,
//               subject,
//               sent_at: sentAt,
//               isRead,
//             },
//           },
//           { upsert: true, new: false }
//         );
//       console.log(existingMessage,"existing")
//       // update SenderStats ONLY when message is new
//       if (!existingMessage) {
        
//         await mercury.db.SenderStats.mongoModel.findOneAndUpdate(
//           { ownerUserId, senderEmail },
//           {
//             $set: {
//               senderName,
//               lastReceivedAt: sentAt,
//               lastSubject: subject,
//             },
//             $setOnInsert: {
//               firstReceivedAt: sentAt,
//             },
//             $inc: {
//               emailCount: 1,
//               unreadCount: isRead ? 0 : 1,
//             },
//           },
//           { upsert: true }
//         );
//       }
//       //     if (!existingMessage) {
//   // // 1️⃣ Resolve Contact (relationship source)
//   // const contact = await mercury.db.Contact.mongoModel.findOne({
//   //   ownerUserId,
//   //   primaryEmail: senderEmail,
//   // }).lean();

//   // const relationship = contact?.relationship ?? "STRANGER";

//   // // 2️⃣ Calculate priority score
//   // const priorityScore = calculatePriorityScore(
//   //   relationship,
//   //   subject // or snippet/body
//   // );

//   // // 3️⃣ Update the JUST-INSERTED message
//   // await mercury.db.Message.mongoModel.updateOne(
//   //   {
//   //     ownerUserId,
//   //     channel: "EMAIL",
//   //     messageId: m.id,
//   //   },
//   //   {
//   //     $set: {
//   //       contactId: contact?._id,
//   //       priorityScore,
//   //     },
//   //   }
//   // );

//   // // 4️⃣ Update SenderStats (count only once)
//   // await mercury.db.SenderStats.mongoModel.findOneAndUpdate(
//   //   { ownerUserId, senderEmail },
//   //   {
//   //     $set: {
//   //       senderName,
//   //       lastReceivedAt: sentAt,
//   //       lastSubject: subject,
//   //       contactId: contact?._id,
//   //     },
//   //     $setOnInsert: {
//   //       firstReceivedAt: sentAt,
//   //     },
//   //     $inc: {
//   //       emailCount: 1,
//   //       unreadCount: isRead ? 0 : 1,
//   //     },
//   //   },
//   //   { upsert: true }
//   // );
//       //     }
//     }
//   } while (pageToken);

//   console.log("✅ One-time backfill completed");
// }
async function fullBackfill({
  gmail,
  ownerUserId,
  months = 6,          // ⏱ default: last 6 months
  maxMessages = 5000,  // 🛑 hard safety cap
}: {
  gmail: any;
  ownerUserId: string;
  months?: number;
  maxMessages?: number;
}) {
  console.log("🔁 Starting one-time Gmail backfill (limited, parallel metadata)");

  // 1️⃣ Compute cutoff date (YYYY-MM-DD)
  const afterDate = (() => {
    const d = new Date();
    d.setMonth(d.getMonth() - months);
    return d.toISOString().split("T")[0];
  })();

  console.log(`📅 Backfill cutoff: after:${afterDate}`);

  const backfillStarted = Date.now();
  let pageToken: string | undefined;
  let processed = 0;
  let metadataMs = 0;
  let mongoMs = 0;
  let listMs = 0;

  do {
    if (processed >= maxMessages) {
      console.log("🛑 Backfill stopped: maxMessages reached");
      break;
    }

    const listStarted = Date.now();
    const listRes = await gmail.users.messages.list({
      userId: "me",
      maxResults: 100,
      pageToken,
      q: `after:${afterDate}`,
    });
    listMs += Date.now() - listStarted;

    const messages = listRes.data.messages || [];
    pageToken = listRes.data.nextPageToken || undefined;

    const remaining = maxMessages - processed;
    const ids = messages
      .map((m: { id?: string | null }) => m.id)
      .filter((id: string | null | undefined): id is string => Boolean(id))
      .slice(0, remaining);

    // 2️⃣ Fetch From/Subject for this page in parallel chunks (not one-by-one)
    const { results: msgDatas, elapsedMs: pageMetadataMs } = await mapInChunks(
      ids,
      GMAIL_FETCH_CONCURRENCY,
      (id) => fetchMessageMetadata(gmail, id)
    );
    metadataMs += pageMetadataMs;

    const mongoStarted = Date.now();
    for (let i = 0; i < msgDatas.length; i++) {
      const msgData = msgDatas[i];
      const msgId = ids[i];
      processed++;
      if (!msgData) continue;

      const { fromHeader, subject, sentAt, isRead, snippet, body } =
        parseMessageHeaders(msgData);
      if (!fromHeader) continue;

      const { senderEmail, senderName } = parseFrom(fromHeader);
      const category = detectCategory(
        senderEmail,
        subject,
        `${snippet} ${body}`
      );

      const existingMessage =
        await mercury.db.Message.mongoModel.findOneAndUpdate(
          {
            ownerUserId,
            channel: "EMAIL",
            messageId: msgId,
          },
          {
            $setOnInsert: {
              ownerUserId,
              channel: "EMAIL",
              messageId: msgId,
              threadId: msgData.threadId,
              senderEmail,
              senderName,
              subject,
              sent_at: sentAt,
              isRead,
            },
          },
          { upsert: true, new: false }
        );

      if (!existingMessage) {
        await mercury.db.SenderStats.mongoModel.findOneAndUpdate(
          { ownerUserId, senderEmail },
          {
            $set: {
              senderName,
              senderCategory: category,
              lastReceivedAt: sentAt,
              lastSubject: subject,
            },
            $setOnInsert: {
              firstReceivedAt: sentAt,
            },
            $inc: {
              emailCount: 1,
              unreadCount: isRead ? 0 : 1,
            },
          },
          { upsert: true }
        );
      }
    }
    mongoMs += Date.now() - mongoStarted;
  } while (pageToken);

  const totalMs = Date.now() - backfillStarted;
  const avgMetadataMs =
    processed > 0 ? (metadataMs / processed).toFixed(1) : "0";
  console.log(`✅ Backfill completed (${processed} messages, last ${months} months only)`);
  console.log(
    `⏱️  Backfill timing — total=${(totalMs / 1000).toFixed(1)}s | ` +
      `gmail.list=${(listMs / 1000).toFixed(1)}s | ` +
      `gmail.metadata=${(metadataMs / 1000).toFixed(1)}s | ` +
      `mongo.write=${(mongoMs / 1000).toFixed(1)}s | ` +
      `avg metadata/msg≈${avgMetadataMs}ms (parallel x${GMAIL_FETCH_CONCURRENCY}) | ` +
      `throughput≈${processed > 0 ? ((processed / totalMs) * 1000).toFixed(1) : 0} msg/s`
  );
}


/* ─────────────────────────────────────
   Queue
───────────────────────────────────── */
export const emailQueue = new Queue("email-ingestion", {
  connection: redisConnection,
});

/* ─────────────────────────────────────
   Worker
───────────────────────────────────── */
export const messageWorker = new Worker(
  "email-ingestion",
  async (job) => {
    const { ownerUserId } = job.data;

    /* 1️⃣ Load OAuth tokens */
    const tokenDoc =
      await mercury.db.UserOAuthTokens.mongoModel.findOne({
        ownerUserId,
        provider: "google",
      });

    if (!tokenDoc?.accessToken) {
      throw new Error("No Google OAuth tokens found");
    }

    /* 2️⃣ Gmail client */
    const auth = new google.auth.OAuth2(
      process.env.CLIENT_ID,
      process.env.CLIENT_SECRET,
      process.env.REDIRECT_URI
    );

    auth.setCredentials({
      access_token: tokenDoc.accessToken,
      refresh_token: tokenDoc.refreshToken,
    });
    const gmail = google.gmail({ version: "v1", auth });

    /* 3️⃣ Load or create EmailSyncState */
    let syncState =
      await mercury.db.EmailSyncState.mongoModel.findOne({
        ownerUserId,
      });

    if (!syncState) {
      syncState =
        await mercury.db.EmailSyncState.mongoModel.create({
          ownerUserId,
          backfillCompleted: false,
        });
    }

    /* 4️⃣ ONE-TIME BACKFILL */
    if (!syncState.backfillCompleted) {
    const backfillMonths = 6;
    await fullBackfill({
      gmail,
      ownerUserId,
      months: backfillMonths,
      maxMessages: 5000,
    });
    const profile = await gmail.users.getProfile({ userId: "me" });
    console.log("getProfile success",profile);
    await mercury.db.EmailSyncState.mongoModel.updateOne(
      { ownerUserId },
      {
        $set: {
          backfillCompleted: true,
          lastHistoryId: profile.data.historyId,
          backfillMonths,
          backfillCompletedAt: new Date(),
        },
      }
    );
    console.log("🟢 Backfill done → switching to incremental sync");
    return;
  }
    /* 5️⃣ Incremental sync using historyId */
    const history: any[] = [];
    try {
      let pageToken: string | undefined;
      do {
        const historyRes: any = await gmail.users.history.list({
          userId: "me",
          startHistoryId: syncState.lastHistoryId,
          historyTypes: ["messageAdded"],
          pageToken,
        });
        history.push(...(historyRes.data.history || []));
        pageToken = historyRes.data.nextPageToken || undefined;
      } while (pageToken);
    } catch (err: any) {
      // history expired → re-initialize
      if (err.code === 404) {
        const profile = await gmail.users.getProfile({
          userId: "me",
        });
        console.log(profile,"profile");

        await mercury.db.EmailSyncState.mongoModel.updateOne(
          { ownerUserId },
          {
            $set: { lastHistoryId: profile.data.historyId },
          }
        );
        return;
      }
      throw err;
    }
    let newestHistoryId = syncState.lastHistoryId;

    const addedIds: string[] = [];
    for (const h of history) {
      if (h.id) newestHistoryId = h.id;
      if (!h.messagesAdded) continue;
      for (const { message } of h.messagesAdded) {
        if (message.id) addedIds.push(message.id);
      }
    }

    // Dedupe IDs, then fetch metadata in parallel chunks
    const uniqueIds = [...new Set(addedIds)];
    const incrementalStarted = Date.now();
    const { results: msgDatas, elapsedMs: metadataMs } = await mapInChunks(
      uniqueIds,
      GMAIL_FETCH_CONCURRENCY,
      (id) => fetchMessageMetadata(gmail, id)
    );

    for (let i = 0; i < msgDatas.length; i++) {
      const msgData = msgDatas[i];
      const msgId = uniqueIds[i];
      if (!msgData) continue;

      const { fromHeader, subject, sentAt, isRead, snippet, body } =
        parseMessageHeaders(msgData);
      if (!fromHeader) continue;

      const { senderEmail, senderName } = parseFrom(fromHeader);

      const existingMessage =
        await mercury.db.Message.mongoModel.findOneAndUpdate(
          {
            ownerUserId,
            channel: "EMAIL",
            messageId: msgId,
          },
          {
            $setOnInsert: {
              ownerUserId,
              channel: "EMAIL",
              messageId: msgId,
              threadId: msgData.threadId,
              senderEmail,
              senderName,
              subject,
              sent_at: sentAt,
              isRead,
            },
          },
          { upsert: true, new: false }
        );

      if (!existingMessage) {
        const contact = await mercury.db.Contact.mongoModel
          .findOne({
            ownerUserId,
            primaryEmail: senderEmail,
          })
          .lean();
        const relationship = contact?.relationship ?? "STRANGER";
        const priorityScore = emailcalculatePriorityScore(
          relationship,
          subject,
          body,
          senderEmail
        );

        await mercury.db.Message.mongoModel.updateOne(
          {
            ownerUserId,
            channel: "EMAIL",
            messageId: msgId,
          },
          {
            $set: {
              contactId: contact?._id,
              priorityScore,
            },
          }
        );

        const category = detectCategory(
          senderEmail,
          subject,
          `${snippet} ${body}`
        );

        await mercury.db.SenderStats.mongoModel.findOneAndUpdate(
          { ownerUserId, senderEmail },
          {
            $set: {
              senderName,
              lastReceivedAt: sentAt,
              senderCategory: category,
              lastSubject: subject,
              contactId: contact?._id,
            },
            $setOnInsert: {
              firstReceivedAt: sentAt,
            },
            $inc: {
              emailCount: 1,
              unreadCount: isRead ? 0 : 1,
            },
          },
          { upsert: true }
        );
      }
    }

    /* 6️⃣ Persist new historyId */
    await mercury.db.EmailSyncState.mongoModel.updateOne(
      { ownerUserId },
      {
        $set: { lastHistoryId: newestHistoryId },
      }
    );
    const totalMs = Date.now() - incrementalStarted;
    console.log(
      `✅ Incremental sync complete for user ${ownerUserId} (${uniqueIds.length} messages)`
    );
    console.log(
      `⏱️  Incremental timing — total=${totalMs}ms | ` +
        `gmail.metadata=${metadataMs}ms | ` +
        `avg metadata/msg≈${
          uniqueIds.length > 0 ? (metadataMs / uniqueIds.length).toFixed(1) : 0
        }ms`
    );
  },
{
  connection: redisConnection,
  concurrency: 3,
});

/* ─────────────────────────────────────
   Worker lifecycle logs
───────────────────────────────────── */
messageWorker.on("ready", () => {
  console.log("✅ Email worker ready");
});

messageWorker.on("active", (job) => {
  console.log(`🔄 Sync started for ${job.data.ownerUserId}`);
});

messageWorker.on("completed", (job) => {
  console.log(`✅ Sync finished for ${job.data.ownerUserId}`);
});

messageWorker.on("failed", (job, err) => {
  console.error(
    `❌ Sync failed for ${job?.data?.ownerUserId}`,
    err.message
  );
});
