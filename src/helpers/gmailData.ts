import mercury from "@mercury-js/core";

/** What Vigil stored from a user's Gmail. Contacts are not included: users set those up themselves. */
const emailsOf = (userId: string) => ({ ownerUserId: userId, channel: "EMAIL" });
const sendersOf = (userId: string) => ({ ownerUserId: userId });

/** Soft delete (hidden: true): the data stays stored but no API returns it. hidden: false brings it back. */
export async function setMailDataHidden(userId: string, hidden: boolean): Promise<void> {
  await mercury.db.Message.mongoModel.updateMany(emailsOf(userId), { $set: { isDeleted: hidden } });
  await mercury.db.SenderStats.mongoModel.updateMany(sendersOf(userId), { $set: { isActive: !hidden } });
}

/** Cannot be undone. */
export async function deleteMailDataForever(userId: string): Promise<void> {
  await mercury.db.Message.mongoModel.deleteMany(emailsOf(userId));
  await mercury.db.SenderStats.mongoModel.deleteMany(sendersOf(userId));
}

/** How long mail data is kept. The consent pages promise this, here and in vigil-mcp. */
const RETENTION_MONTHS = 6;

export const mailCutoff = (): Date => {
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - RETENTION_MONTHS);
  return cutoff;
};

/** Keeps the sender counts in step after emails were deleted. A sender with none left is removed. */
async function takeOffSenderCounts(sender: { ownerUserId: unknown; senderEmail: string }, emails: number, unread: number) {
  const senderStats = mercury.db.SenderStats.mongoModel;
  await senderStats.updateOne(
    { ...sender, emailCount: { $type: "number" } },
    { $inc: { emailCount: -emails, unreadCount: -unread } }
  );
  await senderStats.deleteOne({ ...sender, emailCount: { $lte: 0 } });
}

/** Removes an email the user deleted in Gmail. */
export async function deleteEmail(userId: string, messageId: string): Promise<void> {
  const email = await mercury.db.Message.mongoModel.findOneAndDelete({ ...emailsOf(userId), messageId }).lean();
  if (!email) return;
  await takeOffSenderCounts({ ownerUserId: userId, senderEmail: email.senderEmail }, 1, email.isRead ? 0 : 1);
}

/** Deletes every user's emails past the limit, hidden ones too, and takes them off the sender counts. */
export async function deleteExpiredMail(): Promise<number> {
  const expired = { channel: "EMAIL", sent_at: { $lt: mailCutoff() } };
  const groups = await mercury.db.Message.mongoModel.aggregate([
    { $match: expired },
    { $group: { _id: { ownerUserId: "$ownerUserId", senderEmail: "$senderEmail", isRead: "$isRead" } } },
  ]);
  let total = 0;
  for (const { _id: { ownerUserId, senderEmail, isRead } } of groups) {
    // Counting what was really deleted keeps the totals right if two servers run this at once.
    const { deletedCount } = await mercury.db.Message.mongoModel.deleteMany({
      ...expired,
      ownerUserId,
      senderEmail,
      isRead,
    });
    if (!deletedCount) continue;
    total += deletedCount;
    await takeOffSenderCounts({ ownerUserId, senderEmail }, deletedCount, isRead ? 0 : deletedCount);
  }
  return total;
}

/** Runs at startup and then daily. At startup too, because a free Render service rarely stays up a whole day. */
export function startMailRetention(): void {
  const run = () =>
    deleteExpiredMail()
      .then((count) => count && console.log(`🧹 Deleted ${count} emails older than ${RETENTION_MONTHS} months`))
      .catch((err) => console.error("Could not delete old emails:", err.message));
  run();
  setInterval(run, 24 * 60 * 60 * 1000).unref();
}
