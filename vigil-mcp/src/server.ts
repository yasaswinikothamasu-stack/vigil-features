import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { VigilApiError, VigilClient } from "./vigilClient.js";

export const SERVER_NAME = "vigil-mcp";
export const SERVER_VERSION = "0.1.0";

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

function ok(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown): CallToolResult {
  const message = err instanceof VigilApiError || err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: "text", text: `Vigil API error: ${message}` }] };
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
      description: "Show which Gmail/Vigil account this connection reads. All other tools return data for this mailbox only.",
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
        "List the signed-in user's unread, important email notifications from Vigil, " +
        "highest priority first. Each item has senderEmail, senderName, subject and priorityScore.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional()
          .describe("How many notifications to return (1-50). Vigil defaults to 2."),
        minPriority: z.number().int().min(0).optional()
          .describe("Only return notifications with priorityScore at or above this value. Defaults to 0."),
      },
      annotations: { title: "Get important notifications", ...READ_ONLY },
    },
    async ({ limit, minPriority }) =>
      withClient((c) => c.getImportantNotifications({ limit, minPriority })),
  );

  server.registerTool(
    "get_unique_senders",
    {
      title: "Get unique senders",
      description:
        "List the distinct people/companies who have emailed the signed-in user, " +
        "with senderEmail, senderName and emailCount.",
      inputSchema: {
        isEmail: z.boolean().default(true)
          .describe("Restrict to email senders. Defaults to true."),
      },
      annotations: { title: "Get unique senders", ...READ_ONLY },
    },
    async ({ isEmail }) => withClient((c) => c.getUniqueSenders({ isEmail: isEmail ?? true })),
  );

  server.registerTool(
    "ask_assistant",
    {
      title: "Ask the Vigil assistant",
      description:
        "Ask Vigil's AI assistant a natural-language question about the signed-in user's inbox " +
        "(e.g. 'Who emailed me most this week?', 'Anything urgent from my bank?'). Returns { message }.",
      inputSchema: {
        question: z.string().trim().min(1).max(2000).describe("The question to ask."),
      },
      annotations: { title: "Ask the Vigil assistant", ...READ_ONLY, idempotentHint: false },
    },
    async ({ question }) => withClient((c) => c.askAssistant({ question })),
  );

  return server;
}
