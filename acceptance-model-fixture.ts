/** Read the requests that OpenCode sends to the scripted model of a test. */
import { Schema as S } from "effect";

/** Recognize the offer of a function among tools of any shape. */
const isFunctionOffer = S.is(
  S.Struct({
    /** Receive the description of the offered function. */
    function: S.Struct({
      /** Receive the name that a call repeats. */
      name: S.String,
    }),
  }),
);

/** Describe one message of a conversation with the model. */
const Message = S.Struct({
  /** A tool result has the role `tool`. */
  role: S.String,

  /** Receive what the author said. */
  content: S.optional(S.Unknown),
});

/** Describe what a test reads of one model request. Every other property is ignored. */
const ModelRequest = S.Struct({
  /** Receive the conversation so far. */
  messages: S.Array(Message),

  /** Receive the offered tools. A title request has none. */
  tools: S.optional(S.Array(S.Unknown)),
});

const decodeModelRequest = S.decodeUnknownSync(S.fromJsonString(ModelRequest));

/** Recognize the result of an earlier tool call. */
function isToolResult({ role }: typeof Message.Type) {
  return role === "tool";
}

/** Take what the author of a message said. */
function contentOf({ content }: typeof Message.Type) {
  return content;
}

/**
 * List what OpenCode answered to the tool calls of a session.
 * @param body Model request as JSON text.
 * @returns The results in the order of the calls, or nothing before the first result.
 */
export function toolResults(body: string) {
  return decodeModelRequest(body).messages.filter(isToolResult).map(contentOf);
}

/**
 * Tell whether the model can call a tool now and has not called any in this session.
 * @param body Model request as JSON text.
 * @param name Tool that the scripted model wants to call.
 * @returns Whether it should make this call now.
 */
export function owesCall(body: string, name: string) {
  const { tools = [] } = decodeModelRequest(body);

  /** OpenCode offers the wanted tool. */
  function isWanted(tool: unknown) {
    return isFunctionOffer(tool) && tool.function.name === name;
  }

  const isOffered = tools.some(isWanted);

  const hasCalledTool = toolResults(body).length > 0;

  return isOffered && !hasCalledTool;
}
