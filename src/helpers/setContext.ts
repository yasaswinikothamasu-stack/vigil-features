import { baseApis } from "./baseApi";
import { Base, Connect } from "../connect";
import { GraphQLError } from "graphql";
import { parse } from "graphql";

export const setContext = async (req: any) => {
  const base = new Base();
  const requestedApi: string = getRequestedApi(req.body.query);
  if (!requestedApi || requestedApi === "introspectionquery") {
    return { ...req, user: { profile: "Anonymous" } };
  }
  // Apollo landing-page smoke query uses __typename; keep schema probes public
  if (
    !requestedApi ||
    requestedApi === "__schema" ||
    requestedApi === "__type" ||
    requestedApi === "__typename" ||
    requestedApi === "hello"
  ) {
    return {
      ...req,
      user: { profile: "Anonymous" },
      base,
    };
  }
  try {
    if (baseApis.includes(requestedApi)) {
      return { ...req, user: { profile: "Anonymous" }, base };
    } else {
      if (!req.headers.authorization) {
        throw new GraphQLError("Authorization is required");
      }
      const session: string = req.headers.authorization;
      const connect = new Connect(session);
      try {
        connect.validateSession(session);
        if (!connect.user?.id) throw new Error("Invalid session");
        return { ...req, user: { ...connect.user, profile: connect.user?.role }, connect, base };
      } catch (error: any) {
        throw new GraphQLError("Invalid Session!!", {
          extensions: {
            i18Key: "InvalidSession",
            http: { status: 401 },
          },
        });
      }
    }
  } catch (error: any) {
    throw new GraphQLError(error);
  }
};
// const getRequestedApi = (query: string) => {
//   const req = query?.split("(")[0]?.trim().split(" ")[1].toLowerCase();
//   return req;
// };

const getRequestedApi = (query: string): string | null => {
  if (!query) return null;

  try {
    const ast = parse(query);

    const operation = ast.definitions.find(
      (def: any) => def.kind === "OperationDefinition"
    ) as any;

    if (!operation) return null;

    const selection = operation.selectionSet.selections[0];

    return selection?.name?.value?.toLowerCase() || null;
  } catch (e) {
    return null;
  }
};


