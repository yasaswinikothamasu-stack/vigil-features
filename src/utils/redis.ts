import { Redis } from "ioredis";

if (!process.env.REDIS_HOST || !process.env.REDIS_PORT) {
  throw new Error("Missing Redis environment variables.");
}

const host = process.env.REDIS_HOST.replace(/^https?:\/\//, "").replace(
  /\/$/,
  ""
);
const port = Number(process.env.REDIS_PORT) || 6379;
const password = process.env.REDIS_PASSWORD || undefined;
const username = process.env.REDIS_USERNAME || undefined;

// Upstash (and many cloud Redis) require TLS
const useTls =
  process.env.REDIS_TLS === "true" ||
  host.includes("upstash.io") ||
  Boolean(password && host !== "127.0.0.1" && host !== "localhost");

export const redisConnection = new Redis({
  host,
  port,
  username,
  password,
  maxRetriesPerRequest: null,
  connectTimeout: 15000,
  ...(useTls
    ? {
        tls: {
          // Required for Upstash / cloud Redis TLS
          rejectUnauthorized: true,
          servername: host,
        },
      }
    : {}),
});

redisConnection.on("connect", () => {
  console.log("✅ Connected to Redis");
});

redisConnection.on("error", (err) => {
  console.error("❌ Redis connection error:", err);
});
