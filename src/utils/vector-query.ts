import { MongoClient, ObjectId } from "mongodb";
import { getEmbedding } from "../utils/embeddings";
import { askGemini } from "./gemini.js";

export async function searchSimilarMessagesInternal(
  query: string,
  ownerUserId: string,
  limit = 5
) {
  const client = new MongoClient(process.env.DB_URL!);

  try {
    await client.connect();

    const db = client.db("statAlert");
    const collection = db.collection("senderstats");

    // Generate embedding for user query
    const queryEmbedding = await getEmbedding(query);

    const results = await collection
      .aggregate([
        {
          $vectorSearch: {
            index: "vector_index",
            path: "embedding",
            queryVector: queryEmbedding,
            numCandidates: 100,
            limit,
          },
        },
        {
          $match: {
            ownerUserId: new ObjectId(ownerUserId),
          },
        },
        {
          $project: {
            senderName: 1,
            senderEmail: 1,
            senderCategory: 1,
            lastSubject: 1,
            emailCount: 1,
            unreadCount: 1,
            score: {
              $meta: "vectorSearchScore",
            },
          },
        },
      ])
      .toArray();

    return results;
  } finally {
    await client.close();
  }
}

/** @deprecated use askGemini — kept name for older imports */
export async function askOllama(prompt: string) {
  return askGemini(prompt);
}