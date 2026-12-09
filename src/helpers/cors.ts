import type { CorsOptions } from "cors";

/**
 * Comma-separated frontend origins from CORS_ORIGINS.
 * Default: Vite local + Apollo Studio (for Sandbox).
 */
export function getAllowedOrigins(): string[] {
  const defaults = [
    "http://localhost:5173",
    "https://studio.apollographql.com",
    "https://explorer.apollographql.com",
  ];
  const raw = process.env.CORS_ORIGINS?.trim();
  if (!raw || raw === "*") {
    return defaults;
  }
  return [
    ...new Set([
      ...raw
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean),
      ...defaults,
    ]),
  ];
}

export function getCorsOptions(): CorsOptions {
  const allowed = getAllowedOrigins();

  return {
    origin(origin, callback) {
      // Non-browser clients (curl, server-to-server) send no Origin
      if (!origin) {
        callback(null, true);
        return;
      }
      if (allowed.includes(origin) || allowed.includes("*")) {
        callback(null, true);
        return;
      }
      // Allow this app's own Render URL / Apollo embedded sandbox on same host
      if (
        origin.endsWith(".onrender.com") ||
        origin.includes("apollographql.com")
      ) {
        callback(null, true);
        return;
      }
      callback(new Error(`CORS blocked for origin: ${origin}`));
    },
    credentials: true,
  };
}
