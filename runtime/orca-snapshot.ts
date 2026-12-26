import { Result, Schema as S } from "effect";
import type { Element } from "../core/browser.ts";

/** What Orca says about one element that it gave a handle. */
export type SnapshotRef = Pick<
  Element,
  /** Compare the role with the text of the snapshot. */
  | "role"
  /** Compare the accessible name with the text of the snapshot. */
  | "name"
>;

/** The handles that Orca lists beside the text. */
type SnapshotRefs = Readonly<Record<string, SnapshotRef>>;

/** One node of the text with everything below it. */
type SnapshotNode = {
  /** Supply the role as Orca prints it. */
  readonly role: string;

  /** Supply the accessible name, or an empty text without one. */
  readonly name: string;

  /** Supply the handle, or an empty text without one. */
  readonly ref: string;

  /** Hold the raw value. Lines that are no node extend it. */
  value: string;

  /** Hold the nodes one level below, in their order. */
  readonly children: SnapshotNode[];
};

/** A node with its place in the text. */
type NodeLine = {
  /** Count the levels above the node. */
  readonly level: number;

  /** Supply the node, still without children. */
  readonly node: SnapshotNode;
};

/** Orca prints this text for a frame without any node. */
const emptyPage = "(empty page)";

/** Match a node: its indentation, role, name as JSON text, attributes and raw value. */
const nodeForm = /^((?: {2})*)- ([\w-]+)(?: ("(?:[^"\\]|\\.)*"))?(?: \[([^\]]*)\])?(?:: (.*))?$/su;

/** Match the handle, which is always the last attribute. */
const handleForm = /(?:^|, )ref=([^, ]+)$/u;

/** List the roles that have a value in place of a text. */
const fieldRoles: ReadonlySet<string> = new Set(["textbox", "searchbox", "spinbutton", "combobox"]);

/** List the roles whose name is a piece of the rendered text. */
const textRoles: ReadonlySet<string> = new Set(["StaticText", "LineBreak"]);

/** Name the role of the sign before a list item. It is no part of any text. */
const markerRole = "ListMarker";

/** Read a name, and refuse one that is no JSON text. */
const decodeName = S.decodeUnknownResult(S.fromJsonString(S.String));

/** Read one line, or give null if its name is no JSON text. */
function toNodeLine(match: RegExpExecArray): NodeLine | null {
  // A node without a name counts like one with an empty name.
  const [, indent = "", role = "", quoted = '""', attributes = "", value = ""] = match;

  const name = decodeName(quoted);

  if (Result.isFailure(name)) {
    return null;
  }

  return {
    level: indent.length / 2,
    node: {
      role,
      name: name.success,
      ref: handleForm.exec(attributes)?.[1] ?? "",
      value,
      children: [],
    },
  };
}

/** Orca lists the handle for a node with exactly this role and this name. */
function isListed({ role, name, ref }: SnapshotNode, refs: SnapshotRefs) {
  const listed = refs[ref];

  return listed !== undefined && listed.role === role && listed.name === name;
}

/** Collect the nodes line by line. Each step says whether the text can still be trusted. */
function createCollector(refs: SnapshotRefs) {
  const nodes: SnapshotNode[] = [];

  // Hold the last node and everything above it, so that its length is the deepest next level.
  const path: SnapshotNode[] = [];

  const handles = new Set<string>();

  /** Add a line that is no node to the value of the last node. A first line has none. */
  function continueValue(line: string) {
    const last = nodes.at(-1);

    if (last === undefined) {
      return false;
    }

    last.value += `\n${line}`;

    return true;
  }

  /** Accept a node without a handle, or with a listed one that is not taken yet. */
  function hasSoundHandle(node: SnapshotNode) {
    const isUnused = !handles.has(node.ref);

    return node.ref === "" || (isUnused && isListed(node, refs));
  }

  /** Put a node below the last one of the level above. */
  function placeNode({ level, node }: NodeLine) {
    path.splice(level);

    path.at(-1)?.children.push(node);

    path.push(node);

    nodes.push(node);

    handles.add(node.ref);
  }

  /** Read one line and say whether the text can still be trusted. */
  function acceptLine(line: string) {
    const match = nodeForm.exec(line);

    if (match === null) {
      return continueValue(line);
    }

    const read = toNodeLine(match);

    const isSound = read !== null && read.level <= path.length && hasSoundHandle(read.node);

    if (isSound) {
      placeNode(read);
    }

    return isSound;
  }

  return {
    nodes,
    acceptLine,
  };
}

/** Read every node in the order of the text, or give null at the first line without trust. */
function readNodes(text: string, refs: SnapshotRefs): readonly SnapshotNode[] | null {
  const { nodes, acceptLine } = createCollector(refs);

  for (const line of text.split("\n")) {
    if (!acceptLine(line)) {
      return null;
    }
  }

  return nodes;
}

/** Read what a node adds to the text of the nodes above it. */
function contributionOf(node: SnapshotNode): string {
  if (textRoles.has(node.role)) {
    return node.name;
  }

  const addsNothing = node.role === markerRole || fieldRoles.has(node.role);

  return addsNothing ? "" : textOf(node);
}

/** Read the rendered text of a node that is no field. */
function textOf({ name, ref, children }: SnapshotNode): string {
  if (children.length > 0) {
    return children.map(contributionOf).join("");
  }

  // Orca leaves out a text that equals the name, but only a node with a handle shows its name.
  return ref === "" ? "" : name;
}

/** The node is an element and not only a piece of a text. */
function isElement({ role }: SnapshotNode) {
  return role !== markerRole && !textRoles.has(role);
}

/** Describe a node by its value if it is a field, and by its text otherwise. */
function toElement(node: SnapshotNode): Element {
  const { role, name, ref, value } = node;

  if (fieldRoles.has(role)) {
    return {
      role,
      name,
      ref,
      value,
    };
  }

  return {
    role,
    name,
    ref,
    text: textOf(node),
  };
}

/**
 * Read the elements from the text form of a snapshot of Orca. Two limits come from the text itself:
 * an icon button without any text gets its name as its text, and a line in the value of a field
 * that looks like a sound node counts as a node.
 * @param text The untrusted text, with one node per line.
 * @param refs The handles that Orca lists beside the text.
 * @returns The elements in the order of the page, or null if the text cannot be trusted.
 */
export function readSnapshot(
  text: string,
  refs: Readonly<Record<string, SnapshotRef>>,
): readonly Element[] | null {
  if (text === emptyPage) {
    return [];
  }

  const nodes = readNodes(text, refs);

  return nodes === null ? null : nodes.filter(isElement).map(toElement);
}
