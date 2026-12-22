import assert from "node:assert/strict";

/** Separate a command attempt from an HTTP reply and a simulated loss after acceptance. */
export type CommandTraffic = {
  /** Count matching POSTs before the network can reject them. */
  attempts: number;
  /** Include rejected HTTP statuses, but not network failures. */
  responses: number;
  /** Count only successfully consumed acknowledgements intentionally withheld from the client. */
  lost: number;
};

/**
 * Verify that recovery did not dispatch another command, even one that never received a reply.
 * @param observed - Traffic across all clients attached to the same service.
 * @param expected - Independent counts for POST attempts, responses and simulated losses.
 * @returns Nothing on an exact match; throws on a missing or additional event.
 */
export function expectCommandTraffic(observed: CommandTraffic, expected: CommandTraffic) {
  assert.deepEqual(observed, expected);
}

/** Start a separate ledger for each kind of command. */
function emptyTraffic(): CommandTraffic {
  return {
    attempts: 0,
    responses: 0,
    lost: 0,
  };
}

/** Resolve the effective fetch method without reading or cloning the request body. */
function requestMethod(input: Parameters<typeof fetch>[0], init?: RequestInit) {
  return init?.method ?? (input instanceof Request ? input.method : "GET");
}

/** Select the path independently of query parameters and the eventual response URL. */
function requestPath(input: Parameters<typeof fetch>[0]) {
  return new URL(input instanceof Request ? input.url : input).pathname;
}

/**
 * Bind normal and reply-dropping clients to the same per-service command counters.
 * @param send - Original transport, including the caller's timeout and cancellation policy.
 * @returns Fetch implementations and snapshots for prompt and permission reply commands.
 */
export function commandTransport(send: typeof fetch) {
  const prompt = emptyTraffic();

  const permission = emptyTraffic();

  /** Match only the SDK's prompt and permission reply POSTs, never readiness or history requests. */
  function command(input: Parameters<typeof fetch>[0], init?: RequestInit) {
    if (requestMethod(input, init).toUpperCase() !== "POST") {
      return undefined;
    }

    const path = requestPath(input);

    if (/^\/api\/session\/[^/]+\/prompt$/u.test(path)) {
      return prompt;
    }

    if (/^\/api\/session\/[^/]+\/permission\/[^/]+\/reply$/u.test(path)) {
      return permission;
    }

    return undefined;
  }

  /** Count dispatch before I/O, so a failed second POST cannot look like successful deduplication. */
  async function transport(...args: Parameters<typeof fetch>) {
    const traffic = command(...args);

    if (traffic) {
      traffic.attempts++;
    }

    const response = await send(...args);

    if (traffic) {
      traffic.responses++;
    }

    return response;
  }

  /** Withhold a specific command's reply only after OpenCode acknowledged it successfully. */
  function dropAcknowledgement(target: CommandTraffic, message: string): typeof fetch {
    /** Consume the accepted reply before simulating a transport failure. */
    async function loseAcceptedReply(...args: Parameters<typeof fetch>) {
      const current = command(...args);

      const response = await transport(...args);

      /** A denied command is a real response, not an accepted command with a lost reply. */
      function accepted() {
        return current === target && response.ok;
      }

      if (!accepted()) {
        return response;
      }

      await response.arrayBuffer();

      target.lost++;

      throw Error(message);
    }

    return loseAcceptedReply;
  }

  /** Retain the completed-response count used by the existing workflow scenarios. */
  function prompts() {
    return prompt.responses;
  }

  /** Report whether OpenCode acknowledged a prompt whose reply was withheld. */
  function dropped() {
    return prompt.lost > 0;
  }

  /** Snapshot dispatch and recovery across every prompt client. */
  function promptTraffic() {
    return {
      ...prompt,
    };
  }

  /** Snapshot permission replies, including attempts after reconnecting. */
  function grantTraffic() {
    return {
      ...permission,
    };
  }

  return {
    transport,
    lossy: dropAcknowledgement(prompt, "lost reply"),
    loseGrant: dropAcknowledgement(permission, "lost permission reply"),
    prompts,
    dropped,
    promptTraffic,
    grantTraffic,
  };
}
