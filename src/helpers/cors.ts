/**
 * Comma-separated frontend origins from CORS_ORIGINS.
 * Default: http://localhost:5173 (Vite). Never use "*" with credentials.
 */
export function getAllowedOrigins(): string[] {
  const raw = process.env.CORS_ORIGINS?.trim();
  if (!raw || raw === "*") {
    return ["http://localhost:5173"];
  }
  return raw
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export function getCorsOptions() {
  const origins = getAllowedOrigins();
  return {
    origin: origins.length === 1 ? origins[0] : origins,
    credentials: true,
  };
}
