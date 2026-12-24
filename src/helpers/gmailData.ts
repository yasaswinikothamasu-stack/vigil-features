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
