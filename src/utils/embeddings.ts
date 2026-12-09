import dotenv from "dotenv";
import { getGeminiEmbedding } from "./gemini.js";

dotenv.config();

export async function getEmbedding(text: string) {
  return getGeminiEmbedding(text);
}
