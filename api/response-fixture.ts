import type { Socket } from "node:net";

/** Keep what the client received apart from how its connection ended. */
export type Exchange = {
  /** Every byte that arrived before the connection closed, in order. */
  readonly bytes: Buffer;

  /** "complete" after a whole HTTP response, "end" after an early close, or the socket's error code. */
  readonly terminal: string;
};

/** Say how much of a response has arrived, judged only by its own HTTP framing. */
type Progress =
  /** The declared length or the final chunk has arrived. */
  | "complete"
  /** The response promised more bytes. */
  | "partial"
  /** The response declares no length, so only an orderly close can finish it. */
  | "until-close";

const lineBreak = "\r\n";

const blankLine = "\r\n\r\n";

/**
 * Separate the status line and headers from the body.
 * @param bytes Raw response, possibly still arriving.
 * @returns Header text and body bytes, or undefined until the blank line arrives.
 */
export function splitResponse(bytes: Buffer) {
  const end = bytes.indexOf(blankLine);

  if (end < 0) {
    return undefined;
  }

  return {
    head: bytes.toString("latin1", 0, end),
    body: bytes.subarray(end + blankLine.length),
  };
}

/** Follow the declared sizes, because chunk contents can imitate the final chunk. */
function hasFinalChunk(body: Buffer) {
  let start = 0;

  while (start < body.length) {
    const sizeEnd = body.indexOf(lineBreak, start);

    const size = Number.parseInt(body.toString("latin1", start, sizeEnd), 16);

    const next = sizeEnd + lineBreak.length + size + lineBreak.length;

    /** Wait for the rest of the size line, and never step through an unreadable one. */
    function lacksReadableSize() {
      return sizeEnd < 0 || Number.isNaN(size);
    }

    if (lacksReadableSize()) {
      return false;
    }

    if (size === 0) {
      return next <= body.length;
    }

    start = next;
  }

  return false;
}

/** Read the declared body length, if the response has one. */
function declaredLength(head: string) {
  const length = /^content-length: (\d+)$/imu.exec(head)?.[1];

  return length === undefined ? undefined : Number(length);
}

/** Translate a satisfied or outstanding framing promise. */
function finished(satisfied: boolean): Progress {
  return satisfied ? "complete" : "partial";
}

/** Judge the final response by its status, declared length or chunks. */
function progress(bytes: Buffer): Progress {
  const response = splitResponse(bytes);

  if (!response) {
    return "partial";
  }

  const { head, body } = response;

  if (head.startsWith("HTTP/1.1 204 ")) {
    return "complete";
  }

  const length = declaredLength(head);

  if (length !== undefined) {
    return finished(body.length >= length);
  }

  if (/^transfer-encoding: chunked$/imu.test(head)) {
    return finished(hasFinalChunk(body));
  }

  return "until-close";
}

/**
 * Read one HTTP response and record how its connection ended.
 *
 * The Windows relay disconnects its only pipe instance after every exchange, which a client sees as
 * EPIPE rather than an end of stream. HTTP framing therefore decides whether a response is whole.
 * A paused socket stays paused until its caller resumes it.
 * @param socket Connected socket that has already sent its request.
 * @returns The received bytes and terminal event, once the socket has closed.
 */
export function receive(socket: Socket) {
  const closed = Promise.withResolvers<Exchange>();

  let bytes: Buffer = Buffer.alloc(0);

  let terminal = "closed";

  /** Close first on a whole response, as HTTP clients do. Any later disconnect is irrelevant. */
  function append(chunk: Buffer) {
    bytes = Buffer.concat([bytes, chunk]);

    if (progress(bytes) === "complete") {
      terminal = "complete";

      socket.destroy();
    }
  }

  /** Accept an orderly close only from a response that relies on it. */
  function recordEnd() {
    terminal = progress(bytes) === "until-close" ? "complete" : "end";
  }

  /** Keep the system error name, or the message of an error raised by the client itself. */
  function recordFailure(error: NodeJS.ErrnoException) {
    terminal = error.code ?? error.message;
  }

  /** Report only after the socket has released its handle. */
  function reportExchange() {
    closed.resolve({
      bytes,
      terminal,
    });
  }

  socket.on("data", append);

  socket.once("end", recordEnd);

  socket.once("error", recordFailure);

  socket.once("close", reportExchange);

  return closed.promise;
}
