import { Worker, Queue } from "bullmq";
import mercury from "@mercury-js/core";
import { google } from "googleapis";
import { redisConnection } from "../utils/redis";
import { hasGoogleTokens, loadGoogleTokens } from "../helpers/gmailTokens";
import { deleteEmail, mailCutoff } from "../helpers/gmailData";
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
      // Leaves out the snippet, a preview of the body that Gmail otherwise adds: Vigil never reads content.
      fields: "id,threadId,labelIds,internalDate,payload/headers",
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
  return { fromHeader, subject, sentAt, isRead };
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
type ContactInfo = { _id: unknown; relationship?: string };

const loadContacts = async (ownerUserId: string): Promise<Map<string, ContactInfo>> => {
  const contacts = await mercury.db.Contact.mongoModel
    .find({ ownerUserId }, { primaryEmail: 1, relationship: 1 })
    .lean();
  return new Map(contacts.map((c: any) => [c.primaryEmail, c]));
};

/**
 * Makes the stored email match Gmail: stores a new one with its score, updates read or unread,
 * and removes one that was deleted. msgData is null when Gmail no longer has it.
 */
async function saveMessage(ownerUserId: string, msgId: string, msgData: any, contacts: Map<string, ContactInfo>) {
  // Deleting in Gmail moves mail to the trash first.
  if (!msgData || msgData.labelIds?.some((label: string) => label === "TRASH" || label === "SPAM")) {
    await deleteEmail(ownerUserId, msgId);
    return;
  }
  const { fromHeader, subject, sentAt, isRead } = parseMessageHeaders(msgData);
  if (!fromHeader || sentAt < mailCutoff()) return;

  const { senderEmail, senderName } = parseFrom(fromHeader);
  const contact = contacts.get(senderEmail);
  const contactId = contact ? { contactId: contact._id } : {};

  const existingMessage = await mercury.db.Message.mongoModel.findOneAndUpdate(
    { ownerUserId, channel: "EMAIL", messageId: msgId },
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
        priorityScore: emailcalculatePriorityScore(contact?.relationship ?? "STRANGER", subject, "", senderEmail),
        ...contactId,
      },
    },
    { upsert: true, new: false }
  );
  const sender = { ownerUserId, senderEmail };
  if (existingMessage) {
    // Matching the old status counts a change once, even if two syncs see it.
    const { modifiedCount } = await mercury.db.Message.mongoModel.updateOne(
      { ownerUserId, channel: "EMAIL", messageId: msgId, isRead: !isRead },
      { $set: { isRead } }
    );
    if (modifiedCount) {
      await mercury.db.SenderStats.mongoModel.updateOne(sender, { $inc: { unreadCount: isRead ? -1 : 1 } });
    }
    return;
  }

  await mercury.db.SenderStats.mongoModel.updateOne(
    sender,
    {
      $set: { senderName, ...contactId },
      // Mail is not always saved oldest first: a backfill starts with the newest.
      $min: { firstReceivedAt: sentAt },
      $max: { lastReceivedAt: sentAt },
      $inc: { emailCount: 1, unreadCount: isRead ? 0 : 1 },
    },
    { upsert: true }
  );
  await mercury.db.SenderStats.mongoModel.updateOne(
    { ...sender, lastReceivedAt: sentAt },
    { $set: { lastSubject: subject, senderCategory: detectCategory(senderEmail, subject, "") } }
  );
}

/** Rechecks stored unread emails, for changes Gmail can no longer list. `seen` were just checked. */
async function recheckUnread(gmail: any, ownerUserId: string, contacts: Map<string, ContactInfo>, seen: Set<string>) {
  const unread = await mercury.db.Message.mongoModel
    .find({ ownerUserId, channel: "EMAIL", isRead: false }, { messageId: 1 })
    .lean();
  const ids = unread.map((m: any) => m.messageId).filter((id: string) => id && !seen.has(id));
  const { results } = await mapInChunks(ids, GMAIL_FETCH_CONCURRENCY, (id: string) => fetchMessageMetadata(gmail, id));
  for (let i = 0; i < ids.length; i++) await saveMessage(ownerUserId, ids[i], results[i], contacts);
}

async function fullBackfill({
  gmail,
  ownerUserId,
  cutoff,              // ⏱ how far back to read
  maxMessages = 5000,  // 🛑 hard safety cap
}: {
  gmail: any;
  ownerUserId: string;
  cutoff: Date;
  maxMessages?: number;
}) {
  console.log("🔁 Starting Gmail backfill (limited, parallel metadata)");

  console.log(`📅 Backfill cutoff: ${cutoff.toISOString().split("T")[0]}`);

  const contacts = await loadContacts(ownerUserId);
  const seen = new Set<string>();
  const backfillStarted = Date.now();
  let pageToken: string | undefined;
  let reachedCutoff = false;
  let processed = 0;
  let metadataMs = 0;
  let mongoMs = 0;
  let listMs = 0;

  do {
    if (processed >= maxMessages) {
      console.log("🛑 Backfill stopped: maxMessages reached");
      break;
    }
    if (!(await hasGoogleTokens(ownerUserId))) {
      throw new Error("Gmail was disconnected");
    }

    const listStarted = Date.now();
    const listRes = await gmail.users.messages.list({
      userId: "me",
      maxResults: 100,
      pageToken,
      // No `q` here: Google refuses searches with the gmail.metadata scope.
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

    // Gmail lists the newest mail first. Only a page with nothing recent ends the backfill,
    // because imported mail can be slightly out of order.
    const found = msgDatas.filter(Boolean);
    reachedCutoff =
      found.length > 0 && found.every((m: any) => Number(m.internalDate) < cutoff.getTime());

    const mongoStarted = Date.now();
    for (let i = 0; i < msgDatas.length; i++) {
      const msgData = msgDatas[i];
      processed++;
      seen.add(ids[i]);
      await saveMessage(ownerUserId, ids[i], msgData, contacts);
    }
    mongoMs += Date.now() - mongoStarted;
  } while (pageToken && !reachedCutoff);
  await recheckUnread(gmail, ownerUserId, contacts, seen);

  const totalMs = Date.now() - backfillStarted;
  const avgMetadataMs =
    processed > 0 ? (metadataMs / processed).toFixed(1) : "0";
  console.log(`✅ Backfill completed (${processed} messages checked)`);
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
    const startedAt = new Date();

    /* 1️⃣ Load OAuth tokens */
    const tokens = await loadGoogleTokens(ownerUserId);
    if (!tokens) {
      throw new Error("No Google OAuth tokens found");
    }

    /* 2️⃣ Gmail client */
    const auth = new google.auth.OAuth2(
      process.env.CLIENT_ID,
      process.env.CLIENT_SECRET,
      process.env.REDIRECT_URI
    );

    auth.setCredentials({
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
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
    // Read before the backfill, so mail that arrives during it is picked up by the next sync.
    const profile = await gmail.users.getProfile({ userId: "me" });
    await fullBackfill({ gmail, ownerUserId, cutoff: mailCutoff() });
    await mercury.db.EmailSyncState.mongoModel.updateOne(
      { ownerUserId },
      {
        $set: {
          backfillCompleted: true,
          lastHistoryId: profile.data.historyId,
          lastSyncedAt: startedAt,
          readStatusChecked: true,
        },
      }
    );
    console.log("🟢 Backfill done → switching to incremental sync");
    return;
  }
    /* 5️⃣ Incremental sync using historyId */
    const history: any[] = [];
    let newestHistoryId = syncState.lastHistoryId;
    try {
      let pageToken: string | undefined;
      do {
        const historyRes: any = await gmail.users.history.list({
          userId: "me",
          startHistoryId: syncState.lastHistoryId,
          historyTypes: ["messageAdded", "messageDeleted", "labelAdded", "labelRemoved"],
          pageToken,
        });
        // Of the first page: a change made while reading the others is then listed again next time.
        if (!pageToken && historyRes.data.historyId) newestHistoryId = historyRes.data.historyId;
        history.push(...(historyRes.data.history || []));
        pageToken = historyRes.data.nextPageToken || undefined;
      } while (pageToken);
    } catch (err: any) {
      // Gmail keeps its change list for a limited time. After a longer break, read the mail itself
      // back to the last finished sync, so nothing that arrived in between is lost.
      if (Number(err?.code ?? err?.response?.status) === 404) {
        const profile = await gmail.users.getProfile({ userId: "me" });
        const DAY_MS = 24 * 60 * 60 * 1000; // overlap: mail is not always listed in order
        const since = syncState.lastSyncedAt ? syncState.lastSyncedAt.getTime() - DAY_MS : 0;
        await fullBackfill({
          gmail,
          ownerUserId,
          cutoff: new Date(Math.max(since, mailCutoff().getTime())),
        });
        await mercury.db.EmailSyncState.mongoModel.updateOne(
          { ownerUserId },
          { $set: { lastHistoryId: profile.data.historyId, lastSyncedAt: startedAt, readStatusChecked: true } }
        );
        console.log("🟢 Gmail change list had expired → missed mail recovered");
        return;
      }
      throw err;
    }
    // Which emails changed, not how: their current state is fetched below.
    const changedIds = new Set<string>();
    const affectsStored = (label: string) => ["UNREAD", "TRASH", "SPAM"].includes(label);
    for (const h of history) {
      for (const { message } of [...(h.messagesAdded || []), ...(h.messagesDeleted || [])]) {
        if (message?.id) changedIds.add(message.id);
      }
      for (const { message, labelIds } of [...(h.labelsAdded || []), ...(h.labelsRemoved || [])]) {
        if (message?.id && labelIds?.some(affectsStored)) changedIds.add(message.id);
      }
    }
    const uniqueIds = [...changedIds];
    const incrementalStarted = Date.now();
    const { results: msgDatas, elapsedMs: metadataMs } = await mapInChunks(
      uniqueIds,
      GMAIL_FETCH_CONCURRENCY,
      (id) => fetchMessageMetadata(gmail, id)
    );

    const contacts = await loadContacts(ownerUserId);
    for (let i = 0; i < msgDatas.length; i++) {
      await saveMessage(ownerUserId, uniqueIds[i], msgDatas[i], contacts);
    }
    if (!syncState.readStatusChecked) {
      await recheckUnread(gmail, ownerUserId, contacts, changedIds);
    }

    /* 6️⃣ Persist new historyId */
    await mercury.db.EmailSyncState.mongoModel.updateOne(
      { ownerUserId },
      {
        $set: { lastHistoryId: newestHistoryId, lastSyncedAt: startedAt, readStatusChecked: true },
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
