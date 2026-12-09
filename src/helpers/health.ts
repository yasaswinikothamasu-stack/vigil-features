import mongoose from "mongoose";
import type { Request, Response } from "express";
import { redisConnection } from "../utils/redis.js";

async function checkMongo(): Promise<{ ok: boolean; detail: string }> {
  try {
    const state = mongoose.connection.readyState;
    // 0 = disconnected, 1 = connected, 2 = connecting, 3 = disconnecting
    if (state !== 1 || !mongoose.connection.db) {
      return { ok: false, detail: `not connected (readyState=${state})` };
    }
    await mongoose.connection.db.admin().command({ ping: 1 });
    return { ok: true, detail: "ok" };
  } catch (err: any) {
    return { ok: false, detail: err?.message || "mongo ping failed" };
  }
}

async function checkRedis(): Promise<{ ok: boolean; detail: string }> {
  try {
    const pong = await redisConnection.ping();
    if (pong !== "PONG") {
      return { ok: false, detail: `unexpected response: ${pong}` };
    }
    return { ok: true, detail: "ok" };
  } catch (err: any) {
    return { ok: false, detail: err?.message || "redis ping failed" };
  }
}

/** Liveness: process is up (no dependency checks). */
export function healthHandler(_req: Request, res: Response) {
  res.status(200).json({
    status: "ok",
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
}

/** Readiness: Mongo + Redis must respond. */
export async function readyHandler(_req: Request, res: Response) {
  const [mongo, redis] = await Promise.all([checkMongo(), checkRedis()]);
  const ready = mongo.ok && redis.ok;

  res.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "not_ready",
    checks: {
      mongo: mongo.detail,
      redis: redis.detail,
    },
    timestamp: new Date().toISOString(),
  });
}
