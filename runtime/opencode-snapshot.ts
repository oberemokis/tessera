import { Result, Schema as S } from "effect";
import type { Element } from "../core/browser.ts";
import { toElements, type SnapshotNode } from "./snapshot-tree.ts";

/** A node with its place in the text. */
type NodeLine = {
  /** Count the levels above the node. */
  readonly level: number;

  /** Supply the node, still without children. */
  readonly node: SnapshotNode;
};

/** Match a node: its indentation, handle, role, name as JSON text and attributes. */
const nodeForm =
  /^((?: {2})*)(?:(@e[1-9][0-9]*) )?\[([A-Za-z]+)\] ("(?:[^"\\]|\\.)*")((?: [A-Za-z]+=(?:"(?:[^"\\]|\\.)*"|[^\s"]+))*)$/u;

/** Match one attribute after another: its name and its printed value. */
const attributeForm = / ([A-Za-z]+)=("(?:[^"\\]|\\.)*"|[^\s"]+)/gu;

/** Name the role of the first line. The document itself is no element. */
const documentRole = "RootWebArea";

/** OpenCode prints this sign in place of the value of a password. */
const hiddenValue = "<hidden>";

/** Stand for the value of a node that prints none. */
const emptyValue = '""';

/** List the roles that take their name from their content, so that the name is their text. */
const namedByContent: ReadonlySet<string> = new Set([
  "button",
  "cell",
  "checkbox",
  "columnheader",
  "gridcell",
  "heading",
  "link",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "row",
  "rowheader",
  "switch",
  "tab",
  "tooltip",
  "treeitem",
]);

/** Read a name or a value, and refuse one that is no JSON text. */
const decodeText = S.decodeUnknownResult(S.fromJsonString(S.String));

/** Find the printed value among the attributes of a node. */
function findValue(attributes: string) {
  for (const [, name, printed = emptyValue] of attributes.matchAll(attributeForm)) {
    if (name === "value") {
      return printed;
    }
  }

  return emptyValue;
}

/** Read the value of a node, or give null if it is no JSON text. A hidden value leaves no key. */
function readValue(attributes: string): Pick<SnapshotNode, "value"> | null {
  const printed = findValue(attributes);

  if (printed === hiddenValue) {
    return {};
  }

  const value = decodeText(printed);

  if (Result.isFailure(value)) {
    return null;
  }

  return {
    value: value.success,
  };
}

/** Read one line, or give null if it has another form. */
function toNodeLine(line: string): NodeLine | null {
  const match = nodeForm.exec(line);

  if (match === null) {
    return null;
  }

  const [, indent = "", ref = "", role = "", quoted = "", attributes = ""] = match;

  const name = decodeText(quoted);

  const value = readValue(attributes);

  const isReadable = Result.isSuccess(name) && value !== null;

  if (!isReadable) {
    return null;
  }

  return {
    level: indent.length / 2,
    node: {
      role,
      // OpenCode prints a line break as a space.
      name: role === "LineBreak" ? "\n" : name.success,
      ref,
      ...value,
      children: [],
    },
  };
}

/** The line is the document, which stands above everything and has no handle. */
function isDocument({ level, node }: NodeLine) {
  return level === 0 && node.role === documentRole && node.ref === "";
}

/** Collect the nodes line by line. Each step says whether the text can still be trusted. */
function createCollector() {
  const nodes: SnapshotNode[] = [];

  // Hold the last node and everything above it, so that its length is the deepest next level.
  const path: SnapshotNode[] = [];

  const handles = new Set<string>();

  /** Accept the document as the first line, and every other line somewhere below it. */
  function hasSoundPlace(read: NodeLine) {
    if (nodes.length === 0) {
      return isDocument(read);
    }

    return read.level > 0 && read.level <= path.length;
  }

  /** Accept a node without a handle, or with one that is not taken yet. */
  function hasSoundHandle({ node }: NodeLine) {
    return node.ref === "" || !handles.has(node.ref);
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
    const read = toNodeLine(line);

    const isSound = read !== null && hasSoundPlace(read) && hasSoundHandle(read);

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

/** Read the rendered text of a node without children. Only some roles show their name. */
function textOfChildless({ role, name }: SnapshotNode) {
  return namedByContent.has(role) ? name : "";
}

/**
 * Read the elements from the text form of a snapshot of OpenCode Desktop. One limit comes from the
 * text itself: an icon button without any text gets its name as its text, as in Orca.
 * @param text The untrusted text, with one node per line below the document.
 * @returns The elements in the order of the page, or null if the text cannot be trusted.
 */
export function readSnapshot(text: string): readonly Element[] | null {
  const { nodes, acceptLine } = createCollector();

  // The first line without trust ends the reading.
  const isTrusted = text.split("\n").every(acceptLine);

  if (!isTrusted) {
    return null;
  }

  const [, ...belowDocument] = nodes;

  return toElements(belowDocument, textOfChildless);
}
