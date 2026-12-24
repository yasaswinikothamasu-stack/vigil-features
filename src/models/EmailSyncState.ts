import mercury from "@mercury-js/core";
export const EmailSyncState = mercury.createModel("EmailSyncState", {
  ownerUserId: {
    type: "relationship",
    ref: "User",
    required: true,
  },
  lastHistoryId: {
    type: "string",
  },
  // Start of the last sync that finished: everything before it is stored.
  lastSyncedAt: {
    type: "date",
  },
  // False for mail stored before read, unread and deleted changes were followed.
  readStatusChecked: {
    type: "boolean",
    default: false,
  },
  backfillCompleted: {
    type: "boolean",
    default: false,
  },
});
