import type { Options } from "./opencode.ts";

/** Answer one request of the adapter in the way of a test. `send` sends that request on. */
type Interception = (request: Request, send: () => Promise<Response>) => Promise<Response>;

/**
 * Hand each request of the adapter to a handler, whose result is the reply.
 * @param options Adapter options, whose own transport stays behind the handler.
 * @param handle Handler that can send the request on, change its reply or answer by itself.
 * @returns The same options with the intercepting transport.
 */
export function interceptedOptions(options: Options, handle: Interception): Options {
  const send = options.fetch ?? fetch;

  /** Give the handler the request and a way to send it on. */
  async function transport(...args: Parameters<typeof fetch>) {
    const request = new Request(...args);

    /** Send the same request to the service. */
    function sendOn() {
      return send(request);
    }

    return handle(request, sendOn);
  }

  return {
    ...options,
    fetch: transport,
  };
}

/**
 * Build a handler that rewrites the JSON of some replies and leaves every other reply untouched.
 * @param matches Accepts a request whose reply is rewritten. It can keep state between requests.
 * @param revive Replaces each value of the reply, like the second argument of `JSON.parse`.
 * @returns A handler for `interceptedOptions`.
 */
export function rewritingReplies(
  matches: (request: Request) => boolean,
  revive: (key: string, value: unknown) => unknown,
): Interception {
  /** Rewrite the reply to an accepted request. */
  async function rewriteReply(request: Request, send: () => Promise<Response>) {
    // A matcher can remember that rewriting has started, so ask it once and before the request.
    const rewrites = matches(request);

    const reply = await send();

    if (!rewrites) {
      return reply;
    }

    return Response.json(JSON.parse(await reply.text(), revive));
  }

  return rewriteReply;
}

/** The request reads a path of this form. */
function readsPath({ method, url }: Request, form: RegExp) {
  return method === "GET" && form.test(new URL(url).pathname);
}

/**
 * Recognize a read of one session.
 * @param request Request of the adapter.
 * @returns True only for the session itself, not for what lies below it.
 */
export function readsSession(request: Request) {
  return readsPath(request, /^\/api\/session\/[^/]+$/u);
}

/**
 * Recognize a read of the messages of a session.
 * @param request Request of the adapter.
 * @returns True for each page of the list, but not for a single message.
 */
export function listsMessages(request: Request) {
  return readsPath(request, /^\/api\/session\/[^/]+\/message$/u);
}

/**
 * Recognize a read of the service information.
 * @param request Request of the adapter.
 * @returns True with and without credentials.
 */
export function readsServiceInfo(request: Request) {
  return readsPath(request, /^\/api\/info$/u);
}
