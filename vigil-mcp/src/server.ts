import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { VigilApiError, VigilClient, type ImportantNotificationsResponse, type SenderStats } from "./vigilClient.js";

export const SERVER_NAME = "vigil-mcp";
export const SERVER_VERSION = "0.1.0";

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

function ok(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function fail(err: unknown): CallToolResult {
  const message = err instanceof VigilApiError || err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: "text", text: `Vigil API error: ${message}` }] };
}

// Everything a tool returns is read by the client's AI model, so results are kept short.
const DEFAULT_SENDERS = 25;
const DEFAULT_NOTIFICATIONS = 10;
const MAX_SUBJECT_LENGTH = 120;

function shorten(text: string | null): string | null {
  const chars = [...(text ?? "").replace(/\s+/g, " ").trim()];
  return chars.length > MAX_SUBJECT_LENGTH ? chars.slice(0, MAX_SUBJECT_LENGTH - 1).join("") + "…" : chars.join("") || null;
}

function summarizeNotifications(result: ImportantNotificationsResponse | null) {
  if (!result) throw new VigilApiError("Vigil could not load the notifications");
  return { notifications: (result.notifications ?? []).map((n) => ({ ...n, subject: shorten(n.subject) })) };
}

/** Sorted, with totals, so the model does not have to read and sort the whole list itself. */
function summarizeSenders(all: SenderStats[] | null, limit: number) {
  if (!all) throw new VigilApiError("Vigil could not load the senders");
  const senders = [...all].sort(
    (a, b) =>
      (b.emailCount ?? 0) - (a.emailCount ?? 0) || (a.senderEmail ?? "").localeCompare(b.senderEmail ?? ""),
  );
  return {
    totalSenders: senders.length,
    totalEmails: senders.reduce((sum, s) => sum + (s.emailCount ?? 0), 0),
    senders: senders.slice(0, limit),
  };
}

const NO_TOKEN_MESSAGE =
  "Not signed in to Vigil. Reconnect this MCP server and sign in with Google " +
  "(or, in stdio mode, set VIGIL_USER_TOKEN).";

/**
 * Builds an MCP server whose tools act as the user owning `token` (a Vigil JWT).
 * A new server is created per HTTP request, so one user's token never
 * serves another user's call.
 */
export function createVigilMcpServer(opts: {
  graphqlUrl: string;
  token?: string;
  /** The signed-in mailbox, shown by get_connected_mailbox. */
  email?: string;
  timeoutMs?: number;
}) {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    "get_connected_mailbox",
    {
      title: "Get connected mailbox",
      description: "Show which Gmail account this connection reads.",
      inputSchema: {},
      annotations: { title: "Get connected mailbox", ...READ_ONLY, openWorldHint: false },
    },
    async () =>
      opts.token
        ? ok({ email: opts.email ?? null })
        : { isError: true, content: [{ type: "text", text: NO_TOKEN_MESSAGE }] },
  );

  const withClient = async (fn: (client: VigilClient) => Promise<unknown>): Promise<CallToolResult> => {
    if (!opts.token) return { isError: true, content: [{ type: "text", text: NO_TOKEN_MESSAGE }] };
    try {
      return ok(await fn(new VigilClient(opts.graphqlUrl, opts.token, opts.timeoutMs)));
    } catch (err) {
      return fail(err);
    }
  };

  server.registerTool(
    "get_important_notifications",
    {
      title: "Get important notifications",
      description:
        "List the signed-in user's unread emails, highest priority first, with senderEmail, senderName, subject and priorityScore.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).default(DEFAULT_NOTIFICATIONS)
          .describe("How many to return."),
        minPriority: z.number().int().min(0).optional()
          .describe("Lowest priorityScore to include."),
      },
      annotations: { title: "Get important notifications", ...READ_ONLY },
    },
    async ({ limit, minPriority }) =>
      withClient(async (c) => summarizeNotifications(await c.getImportantNotifications({ limit, minPriority }))),
  );

  server.registerTool(
    "get_unique_senders",
    {
      title: "Get unique senders",
      description:
        "List who emails the signed-in user, most emails first, with senderEmail, senderName and emailCount. " +
        "totalSenders and totalEmails cover the whole mailbox, not only the senders returned.",
      inputSchema: {
        limit: z.number().int().min(1).max(1000).default(DEFAULT_SENDERS)
          .describe("How many to return. Raise it only if the user wants more."),
      },
      annotations: { title: "Get unique senders", ...READ_ONLY },
    },
    async ({ limit }) =>
      withClient(async (c) => summarizeSenders(await c.getUniqueSenders({ isEmail: true }), limit)),
  );

  server.registerTool(
    "ask_assistant",
    {
      title: "Ask the Vigil assistant",
      description:
        "Ask Vigil's AI assistant a question about the signed-in user's inbox that the other tools cannot answer, " +
        "e.g. 'Anything urgent from my bank?'.",
      inputSchema: {
        question: z.string().trim().min(1).max(2000).describe("The question to ask."),
      },
      annotations: { title: "Ask the Vigil assistant", ...READ_ONLY, idempotentHint: false },
    },
    async ({ question }) => withClient((c) => c.askAssistant({ question })),
  );

  return server;
}
