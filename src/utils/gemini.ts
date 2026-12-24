import { GoogleGenerativeAI } from "@google/generative-ai";

/** AI is off by default, so no mail data reaches Gemini. AI_ENABLED=true turns it on. */
export const aiEnabled = () => process.env.AI_ENABLED === "true";

function getGeminiClient() {
  if (!aiEnabled()) {
    throw new Error("AI is turned off (AI_ENABLED is not true)");
  }
  const apiKey =
    process.env.GEMINIAI_API_KEY || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "Missing GEMINIAI_API_KEY (or GEMINI_API_KEY) in environment"
    );
  }
  return new GoogleGenerativeAI(apiKey);
}

/** Chat completion for askAssistant and similar prompts. */
export async function askGemini(
  prompt: string,
  modelName = process.env.GEMINI_CHAT_MODEL || "gemini-flash-latest"
): Promise<string> {
  const genAI = getGeminiClient();
  const model = genAI.getGenerativeModel({ model: modelName });
  const result = await model.generateContent(prompt);
  const text = result.response.text();
  if (!text) {
    throw new Error("Gemini returned an empty response");
  }
  return text;
}

/**
 * Embeddings for vector search.
 * text-embedding-004 was shut down; use gemini-embedding-001.
 * outputDimensionality 768 keeps Atlas indexes compatible with prior nomic/004 size.
 */
export async function getGeminiEmbedding(text: string): Promise<number[]> {
  const genAI = getGeminiClient();
  const modelName =
    process.env.GEMINI_EMBED_MODEL || "gemini-embedding-001";
  const dimensions = Number(process.env.GEMINI_EMBED_DIMS || 768);
  const model = genAI.getGenerativeModel({ model: modelName });

  const result = await model.embedContent({
    content: { role: "user", parts: [{ text }] },
    outputDimensionality: dimensions,
  } as any);

  const values = result.embedding?.values;
  if (!values?.length) {
    throw new Error("Gemini embedding returned no values");
  }
  return values;
}
