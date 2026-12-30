import { Schema as S } from "effect";

/**
 * Tell whether PostgreSQL can store a text unchanged. No `text` and no `jsonb` column takes U+0000,
 * but a `bytea` column does. A lone surrogate is refused by `jsonb`, and a `text` column would
 * receive another character in its place.
 * @param text Untrusted text of a client or of a model.
 * @returns `true` if a `text` or a `jsonb` column returns exactly this text.
 */
export function isStorable(text: string) {
  return text.isWellFormed() && !text.includes("\u0000");
}

/** Supply any text that can be stored, also a blank or an empty one. `judgeReply` names those. */
const storableText = S.String.check(S.makeFilter(isStorable));

/** One value that a question asks for. Its texts come from a model and are untrusted. */
export const Field = S.Struct({
  /** Name the field in an answer. No other field of the question has this key. */
  key: storableText,

  /** Supply the text that a client shows beside the field. */
  label: storableText,

  /** List the offered values in the order of the native request. */
  choices: S.Array(storableText),

  /** Take a text outside the choices as well. */
  freeText: S.Boolean,

  /** Take a list of different values. Otherwise the field takes exactly one text. */
  many: S.Boolean,
});

/** Receive one value that a question asks for. */
export type Field = typeof Field.Type;

/** Read the key that names a field in an answer. */
function fieldKey({ key }: Field) {
  return key;
}

/** No text appears twice in the list. */
function areDistinct(texts: readonly string[]) {
  return new Set(texts).size === texts.length;
}

/** Every field has a key of its own, because an answer holds only one value under each key. */
function hasDistinctKeys(fields: readonly Field[]) {
  return areDistinct(fields.map(fieldKey));
}

/** A question that a native tool holds open. */
const question = S.Struct({
  /** Mark a request that takes an answer or a dismissal. */
  kind: S.Literal("question"),

  /** Supply the question itself. It is untrusted text of a model. */
  title: storableText,

  /** List what to answer. The first problem in this order names the reason of a refusal. */
  fields: S.NonEmptyArray(Field).check(S.makeFilter(hasDistinctKeys)),
});

/** A tool call that waits for a permission. */
const permissionRequest = S.Struct({
  /** Mark a request that takes only a permission decision. */
  kind: S.Literal("permission"),

  /** Name the action as the native side does. */
  action: storableText,

  /** List what the action touches, as the native side names it. */
  resources: S.Array(storableText),

  /** Supply the input of the tool call as canonical JSON. */
  input: storableText,
});

/** What a client sees of a pending decision. */
export const Shown = S.Union([
  /** A question with at least one field. */
  question,
  /** A permission request for one tool call. */
  permissionRequest,
]);

/** Receive what a client sees of a pending decision. */
export type Shown = typeof Shown.Type;

/** Supply one request that a native tool holds open. */
export type NativeRequest = {
  /** Name the tool that holds the request. */
  readonly source:
    /** OpenCode holds the request. */
    | "opencode"
    /** Orca holds the request. */
    | "orca";

  /** Identify the running instance of the tool. The wait lives only there. */
  readonly instance: string;

  /** Identify the native session of the request. */
  readonly session: string;

  /** Identify the request within its session. */
  readonly request: string;

  /** Supply what a client sees. It holds untrusted text of a model. */
  readonly shown: Shown;
};

/** The value of one field. Whether the field takes it is a question for `judgeReply`. */
const fieldValue = S.Union([
  /** The value of a field that takes one. */
  storableText,
  /** The values of a field that takes several. */
  S.Array(storableText),
]);

/** Receive the value of one field. */
type FieldValue = typeof fieldValue.Type;

/** Every key of an answer can be stored. */
function hasStorableKeys(values: object) {
  return Object.keys(values).every(isStorable);
}

/** An answer to a question. */
const answer = S.Struct({
  /** Mark an answer, which can never decide a permission. */
  kind: S.Literal("answer"),

  /**
   * Supply a value under the key of every field. The check covers the whole record, because a
   * checked key schema would drop a refused key instead of refusing the answer.
   */
  values: S.Record(S.String, fieldValue).check(S.makeFilter(hasStorableKeys)),
});

/** Receive the values of an answer by the key of their field. */
type Values = (typeof answer.Type)["values"];

/** A decision about one tool call. A permanent permission has no form here on purpose. */
const permissionReply = S.Struct({
  /** Mark a permission decision, which can never answer a question. */
  kind: S.Literal("permission"),

  /** Decide about this one tool call. */
  decision: S.Literals([
    /** Let the tool run this one time. */
    "once",
    /** Keep the tool from running. */
    "reject",
  ]),
});

/** A dismissal of a question. It carries no value, so nothing can pass for a default answer. */
const dismissal = S.Struct({
  /** Mark a dismissal, which only a question takes. */
  kind: S.Literal("dismiss"),
});

/** What a client can send for a pending decision. */
export const Reply = S.Union([
  /** The values for the fields of a question. */
  answer,
  /** The decision about a permission request. */
  permissionReply,
  /** The end of a question without an answer. */
  dismissal,
]);

/** Receive what a client can send for a pending decision. */
export type Reply = typeof Reply.Type;

/** Where a decision stands. Only `pending`, `intended` and `uncertain` can still change. */
export const DecisionState = S.Literals([
  /** No reply is claimed and no native outcome is known. */
  "pending",
  /** The intent of one reply is saved. Whether it reached the native side is not proven yet. */
  "intended",
  /** The native side proved the outcome that the saved reply asked for. */
  "applied",
  /** The native side proved an outcome that no reply through Tessera caused. */
  "superseded",
  /** The native side closed the request without an answer. */
  "cancelled",
  /** The native wait ended before anybody claimed a reply. */
  "lost",
  /** The deadline passed before a claim. Tessera sends nothing, and the native wait stays. */
  "expired",
  /** The saved reply may have taken effect, but nothing proves or excludes it. */
  "uncertain",
]);

/** Receive where a decision stands. */
export type DecisionState = typeof DecisionState.Type;

/** What the native side reports about a request. */
export const Found = S.Literals([
  /** The request still waits for a reply. */
  "open",
  /** The request has the outcome that the saved reply asks for. */
  "same",
  /** The request has another outcome. */
  "other",
  /** The request was closed without an answer. */
  "cancelled",
  /** The native side does not hold the request any more and names no outcome. */
  "gone",
  /** The native side cannot tell what happened. */
  "unknown",
]);

/** Receive what the native side reports about a request. */
export type Found = typeof Found.Type;

/** The judgement of one reply. */
type Verdict =
  /** The request takes the reply. */
  | "ok"
  /** The reply belongs to another kind of request. */
  | "kindMismatch"
  /** A field of the request has no value. */
  | "missingField"
  /** The reply has a key that the request does not have. */
  | "unknownField"
  /** The field does not take this value or this form of a value. */
  | "notAChoice"
  /** The value is blank, an empty list or a list with a blank text. */
  | "empty";

/** Read the texts of a value, whether it is one text or a list. */
function textsOf(value: FieldValue): readonly string[] {
  return typeof value === "string" ? [value] : value;
}

/** The text is empty or holds only white space. */
function isBlank(text: string) {
  return text.trim() === "";
}

/** The value says nothing, or one of its texts says nothing. */
function isEmpty(value: FieldValue) {
  const texts = textsOf(value);

  return texts.length === 0 || texts.some(isBlank);
}

/** The value is a list exactly where the field takes several values. */
function hasFormOf({ many }: Field, value: FieldValue) {
  const isList = typeof value !== "string";

  return isList === many;
}

/** Every text is one of the choices, unless the field takes free text. */
function offersEvery({ choices, freeText }: Field, texts: readonly string[]) {
  /** The field takes this text. The comparison is exact, because the text is sent as it is. */
  function isTaken(text: string) {
    return freeText || choices.includes(text);
  }

  return texts.every(isTaken);
}

/** The field takes this value, which is known not to be empty. */
function takesValue(field: Field, value: FieldValue) {
  const texts = textsOf(value);

  return hasFormOf(field, value) && areDistinct(texts) && offersEvery(field, texts);
}

/** Read the value under a key, or nothing when the answer has no such key. */
function readValue(values: Values, key: string) {
  // A model names the keys. Without this check `constructor` would find an inherited member.
  return Object.hasOwn(values, key) ? values[key] : undefined;
}

/** Judge what an answer holds for one field. */
function judgeField(field: Field, values: Values): Verdict {
  const value = readValue(values, field.key);

  if (value === undefined) {
    return "missingField";
  }

  // An empty value is named as such, also where it is no choice or has the wrong form.
  if (isEmpty(value)) {
    return "empty";
  }

  return takesValue(field, value) ? "ok" : "notAChoice";
}

/** The answer has a key that no field of the request has. */
function hasUnknownKey(fields: readonly Field[], values: Values) {
  const known = new Set(fields.map(fieldKey));

  /** No field of the request has this key. */
  function isUnknown(key: string) {
    return !known.has(key);
  }

  return Object.keys(values).some(isUnknown);
}

/** Judge every field in the order of the request, and only then the keys that it does not have. */
function judgeValues(fields: readonly Field[], values: Values): Verdict {
  for (const field of fields) {
    const verdict = judgeField(field, values);

    if (verdict !== "ok") {
      return verdict;
    }
  }

  return hasUnknownKey(fields, values) ? "unknownField" : "ok";
}

/** A question takes an answer to all of its fields or a dismissal. */
function judgeQuestionReply(fields: readonly Field[], reply: Reply): Verdict {
  switch (reply.kind) {
    case "answer":
      return judgeValues(fields, reply.values);
    case "dismiss":
      return "ok";
    case "permission":
      return "kindMismatch";
  }
}

/** A permission request takes only a permission decision, so no text can pass for one. */
function judgePermissionReply(reply: Reply): Verdict {
  return reply.kind === "permission" ? "ok" : "kindMismatch";
}

/**
 * Judge whether a request takes a reply. The kind comes first, then the fields in their order.
 * @param shown The request as the client saw it.
 * @param reply The decoded reply of the client.
 * @returns `ok`, or the reason of the first problem.
 */
export function judgeReply(shown: Shown, reply: Reply): Verdict {
  if (shown.kind === "question") {
    return judgeQuestionReply(shown.fields, reply);
  }

  return judgePermissionReply(reply);
}

/** One thing that happened to a decision. */
type DecisionEvent =
  /** A client saved the intent of its reply. */
  | {
      /** Mark a claim. */
      readonly _tag: "claimed";
    }
  /** The deadline passed by the clock of the caller. */
  | {
      /** Mark the end of the time to reply. */
      readonly _tag: "expired";
    }
  /** The call that claimed the reply proved that it sent nothing. */
  | {
      /** Mark the withdrawal of a claim. */
      readonly _tag: "withdrawn";
    }
  /** The native side was asked about the request. */
  | {
      /** Mark a native report. */
      readonly _tag: "found";

      /** Supply what the native side reported. */
      readonly found: Found;

      /** The report comes from the native instance that opened the request. */
      readonly sameInstance: boolean;
    };

/** The result of one event. */
type Transition =
  /** The next state, which can be the present one. */
  | DecisionState
  /** The event does not apply to the state and changes nothing. */
  | "refused";

/** Without a claim, every native outcome came from somebody who answered natively. */
function fromPending(event: DecisionEvent): Transition {
  if (event._tag === "claimed") {
    return "intended";
  }

  if (event._tag === "expired") {
    return "expired";
  }

  if (event._tag === "withdrawn") {
    return "refused";
  }

  switch (event.found) {
    case "same":
    case "other":
      return "superseded";
    case "cancelled":
      return "cancelled";
    case "gone":
      return "lost";
    case "open":
    case "unknown":
      // The wait lives in one instance. Another instance cannot hold the original request.
      return event.sameInstance ? "refused" : "lost";
  }
}

/** After a claim, a missing proof is never a failure: the reply may have taken effect. */
function fromIntended(event: DecisionEvent): Transition {
  // The caller knows that nothing was sent, so the request waits as if nobody had claimed it.
  if (event._tag === "withdrawn") {
    return "pending";
  }

  if (event._tag !== "found") {
    return "refused";
  }

  switch (event.found) {
    case "same":
      return "applied";
    case "other":
      return "superseded";
    case "cancelled":
      return "cancelled";
    case "open":
      // Only the original instance proves that the reply had no effect and may be sent again.
      return event.sameInstance ? "intended" : "uncertain";
    case "gone":
    case "unknown":
      return "uncertain";
  }
}

/** Only a native proof of an outcome ends the uncertainty. An open request allows no retry. */
function fromUncertain(event: DecisionEvent): Transition {
  if (event._tag !== "found") {
    return "refused";
  }

  switch (event.found) {
    case "same":
      return "applied";
    case "other":
      return "superseded";
    case "cancelled":
      return "cancelled";
    case "open":
    case "gone":
    case "unknown":
      return "refused";
  }
}

/**
 * Decide where one event leads. A native proof of an outcome (`same`, `other`, `cancelled`) counts
 * on any instance. Only a withdrawal leads back to `pending`, and a final state never changes.
 * @param state The present state.
 * @param event What happened.
 * @returns The next state, or `refused` when the event changes nothing.
 */
export function transition(state: DecisionState, event: DecisionEvent): Transition {
  switch (state) {
    case "pending":
      return fromPending(event);
    case "intended":
      return fromIntended(event);
    case "uncertain":
      return fromUncertain(event);
    case "applied":
    case "superseded":
    case "cancelled":
    case "lost":
    case "expired":
      return "refused";
  }
}
