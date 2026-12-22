import { Schema as S } from "effect";
import type { Options } from "./opencode.ts";
import { Target } from "./runtime.ts";

/** Require a valid target before consulting the current access policy. */
const isTarget = S.is(Target);

/** Reject extra coordinates even when the schema could otherwise decode the target. */
function declaredCoordinate(key: string) {
  return Object.hasOwn(Target.fields, key);
}

/** Require both a valid identity and an exact set of coordinates. */
function valid(target: Target) {
  return isTarget(target) && Object.keys(target).every(declaredCoordinate);
}

/** Bind workspace ownership once; grants are live for each page and operation. */
export function createAccessPolicy(workspace: string, allow: Options["allow"]) {
  /** Never forward a malformed or cross-workspace target to the grant resolver. */
  function isGranted(target: Target, action: string) {
    return valid(target) && target.workspace === workspace && allow(target, action) === true;
  }

  /** Treat a failing policy as a refusal. Its error can hold private details, so it goes no further. */
  function canAccess(target: Target, action: string) {
    try {
      return isGranted(target, action);
    } catch {
      return false;
    }
  }

  return {
    canAccess,
  };
}
