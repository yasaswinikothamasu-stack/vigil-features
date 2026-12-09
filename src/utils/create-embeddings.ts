import { MongoClient } from "mongodb";
import { getEmbedding } from "./embeddings";
import dotenv from "dotenv";

dotenv.config();

const BATCH_SIZE = Number(process.env.EMBED_BATCH_SIZE || 8);
const DELAY_MS = Number(process.env.EMBED_DELAY_MS || 800); // stay under ~100 RPM free tier
const MAX_RETRIES = 5;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function embedWithRetry(text: string): Promise<number[]> {
  let lastError: any;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await getEmbedding(text);
    } catch (err: any) {
      lastError = err;
      const msg = String(err?.message || err);
      const is429 = msg.includes("429") || /quota|rate|Too Many Requests/i.test(msg);
      if (!is429 || attempt === MAX_RETRIES) throw err;

      const retryMatch = msg.match(/retry in ([\d.]+)s/i);
      const waitMs = retryMatch
        ? Math.ceil(Number(retryMatch[1]) * 1000) + 250
        : attempt * 2000;
      console.log(`Rate limited — retry ${attempt}/${MAX_RETRIES} in ${waitMs}ms`);
      await sleep(waitMs);
    }
  }
  throw lastError;
}

export const run = async function run() {
  let client: MongoClient | undefined;
  try {
    if (!process.env.DB_URL) {
      throw new Error("DB_URL is missing");
    }

    client = new MongoClient(process.env.DB_URL);
    await client.connect();

    const dbName = process.env.DB_NAME || "statAlert";
    const collectionName = process.env.SENDER_STATS_COLLECTION || "senderstats";
    const db = client.db(dbName);
    const collection = db.collection(collectionName);

    // Only embed docs that still need it (safe to re-run after a 429)
    const documents = await collection
      .find({
        $or: [
          { embedding: { $exists: false } },
          { embedding: null },
          { embedding: { $size: 0 } },
        ],
      })
      .limit(Number(process.env.EMBED_LIMIT || 500))
      .toArray();

    console.log(
      `Fetched ${documents.length} documents needing embeddings from ${dbName}.${collectionName}`
    );
    console.log(
      `Throttling: batch=${BATCH_SIZE}, delay=${DELAY_MS}ms (Gemini free tier ~100 embed RPM)`
    );

    if (documents.length === 0) {
      console.log("Nothing to embed — all documents already have embeddings.");
      return;
    }

    let updated = 0;

    for (let i = 0; i < documents.length; i += BATCH_SIZE) {
      const batch = documents.slice(i, i + BATCH_SIZE);

      const ops = await Promise.all(
        batch.map(async (doc) => {
          const textForEmbedding = `
            Sender: ${doc.senderName || ""}
            Email: ${doc.senderEmail || ""}
            Category: ${doc.senderCategory || ""}
            Subject: ${doc.lastSubject || doc.subject || ""}
            `.trim();

          const embedding = await embedWithRetry(textForEmbedding);
          return {
            updateOne: {
              filter: { _id: doc._id },
              update: { $set: { embedding } },
            },
          };
        })
      );

      const result = await collection.bulkWrite(ops, { ordered: false });
      updated += result.modifiedCount + result.upsertedCount;
      console.log(
        `Progress ${Math.min(i + BATCH_SIZE, documents.length)}/${documents.length} (modified this batch: ${result.modifiedCount})`
      );

      if (i + BATCH_SIZE < documents.length) {
        await sleep(DELAY_MS);
      }
    }

    console.log(`Done. Documents updated: ${updated}`);
  } catch (err: any) {
    console.error(err?.stack || err);
    process.exitCode = 1;
  } finally {
    await client?.close();
  }
};

run().catch(console.dir);
