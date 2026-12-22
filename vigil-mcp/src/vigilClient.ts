/**
 * Thin GraphQL client for the Vigil API.
 *
 * Only the fixed operations below are ever sent (three read-only queries, plus
 * signInWithGoogle during sign-in): the model never supplies raw GraphQL. The Vigil API expects the user's JWT as the raw value
 * of the Authorization header (no "Bearer " prefix).
 */

export class VigilApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "VigilApiError";
  }
}

// A sleeping Render instance takes about 40 s to wake and may answer 502/503 meanwhile.
const DEFAULT_TIMEOUT_MS = 60_000;
const WAKE_WINDOW_MS = 75_000;
const RETRY_DELAY_MS = 2_000;
const GATEWAY_ERRORS = [502, 503, 504];

export interface Notification {
  senderEmail: string | null;
  senderName: string | null;
  subject: string | null;
  priorityScore: number | null;
}

export interface ImportantNotificationsResponse {
  count: number;
  notifications: Notification[] | null;
}

export interface SenderStats {
  senderEmail: string | null;
  senderName: string | null;
  emailCount: number | null;
}

export interface AssistantResponse {
  message: string;
}

const GET_IMPORTANT_NOTIFICATIONS = /* GraphQL */ `
  query GetImportantNotifications($input: notificationInput) {
    getImportantNotifications(input: $input) {
      count
      notifications { senderEmail senderName subject priorityScore }
    }
  }
`;

const GET_UNIQUE_GMAILS = /* GraphQL */ `
  query GetUniqueGmails($input: UniqueGmailInput!) {
    getUniquegmails(input: $input) { senderEmail senderName emailCount }
  }
`;

const ASK_ASSISTANT = /* GraphQL */ `
  query AskAssistant($input: AssistantInput!) {
    askAssistant(input: $input) { message }
  }
`;

const SIGN_IN_WITH_GOOGLE = /* GraphQL */ `
  mutation SignInWithGoogle($input: GoogleSignInInput!) {
    signInWithGoogle(input: $input) { token }
  }
`;

/** Accepts "Bearer <jwt>" or a bare JWT and returns the bare JWT. */
export function normalizeToken(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/^Bearer\s+/i, "").trim();
  return trimmed || undefined;
}

export class VigilClient {
  constructor(
    private readonly graphqlUrl: string,
    private readonly token: string,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {}

  /** Starts waking a sleeping API without waiting for it. */
  wake(): void {
    fetch(new URL("/health", this.graphqlUrl), { signal: AbortSignal.timeout(this.timeoutMs) })
      .then((res) => res.body?.cancel())
      .catch(() => {}); // the real request reports any problem
  }

  /**
   * Repeats a request while the host's gateway answers for an API that is still starting.
   * Every operation here is safe to repeat.
   */
  private async request<T>(query: string, variables: Record<string, unknown>, field: string): Promise<T> {
    const giveUpAt = Date.now() + WAKE_WINDOW_MS;
    for (;;) {
      try {
        return await this.send<T>(query, variables, field);
      } catch (err) {
        const starting = err instanceof VigilApiError && GATEWAY_ERRORS.includes(err.status ?? 0);
        if (!starting) throw err;
        if (Date.now() + RETRY_DELAY_MS > giveUpAt) {
          throw new VigilApiError("Vigil is not responding right now. Please try again in a minute.", err.status);
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      }
    }
  }

  private async send<T>(query: string, variables: Record<string, unknown>, field: string): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.graphqlUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          ...(this.token ? { authorization: this.token } : {}),
        },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const reason = err instanceof Error && err.name === "TimeoutError"
        ? `timed out after ${this.timeoutMs} ms`
        : (err as Error)?.message ?? String(err);
      throw new VigilApiError(`Could not reach the Vigil API: ${reason}`);
    }

    let body: any;
    try {
      body = await res.json();
    } catch {
      throw new VigilApiError(`Vigil API returned a non-JSON response (HTTP ${res.status})`, res.status);
    }

    if (Array.isArray(body?.errors) && body.errors.length > 0) {
      const messages = body.errors.map((e: any) => e?.message ?? "Unknown error").join("; ");
      throw new VigilApiError(messages, res.status);
    }
    if (!res.ok) {
      throw new VigilApiError(`Vigil API returned HTTP ${res.status}`, res.status);
    }
    return body?.data?.[field] as T;
  }

  getImportantNotifications(input: { limit?: number; minPriority?: number }) {
    return this.request<ImportantNotificationsResponse | null>(
      GET_IMPORTANT_NOTIFICATIONS,
      { input },
      "getImportantNotifications",
    );
  }

  getUniqueSenders(input: { isEmail: boolean }) {
    return this.request<SenderStats[] | null>(GET_UNIQUE_GMAILS, { input }, "getUniquegmails");
  }

  askAssistant(input: { question: string }) {
    return this.request<AssistantResponse | null>(ASK_ASSISTANT, { input }, "askAssistant");
  }

  /**
   * Public mutation: exchanges a Google ID token for the matching Vigil user's JWT.
   * The Gmail refresh token is stored by Vigil, which then syncs that mailbox.
   */
  async signInWithGoogle(idToken: string, gmailRefreshToken: string): Promise<string> {
    const res = await this.request<{ token: string } | null>(
      SIGN_IN_WITH_GOOGLE,
      { input: { idToken, gmailRefreshToken } },
      "signInWithGoogle",
    );
    if (!res?.token) throw new VigilApiError("Vigil did not return a session");
    return res.token;
  }
}
