import type { Element } from "../core/browser.ts";

/** One node of a snapshot with everything below it. */
export type SnapshotNode = {
  /** Supply the role as the host prints it. */
  readonly role: string;

  /** Supply the accessible name, or an empty text without one. */
  readonly name: string;

  /** Supply the handle, or an empty text without one. */
  readonly ref: string;

  /** Hold the value. A field without this key hides its value. Only fields show it. */
  value?: string;

  /** Hold the nodes one level below, in their order. */
  readonly children: SnapshotNode[];
};

/** List the roles that have a value in place of a text. */
const fieldRoles: ReadonlySet<string> = new Set(["textbox", "searchbox", "spinbutton", "combobox"]);

/** List the roles whose name is a piece of the rendered text. */
const textRoles: ReadonlySet<string> = new Set(["StaticText", "LineBreak"]);

/** Name the role of the sign before a list item. It is no part of any text. */
const markerRole = "ListMarker";

/** The node is an element and not only a piece of a text. */
function isElement({ role }: SnapshotNode) {
  return role !== markerRole && !textRoles.has(role);
}

/** Describe a field by its value, or by neither a value nor a text if it hides the value. */
function toField({ role, name, ref, value }: SnapshotNode): Element {
  const field: Element = {
    role,
    name,
    ref,
  };

  if (value === undefined) {
    return field;
  }

  return {
    ...field,
    value,
  };
}

/**
 * Describe the nodes of a snapshot as elements. The pieces of a text and the signs before list
 * items are no elements of their own.
 * @param nodes The nodes in the order of the page, each with its children.
 * @param textOfChildless Gives the rendered text of a node without children. The hosts differ here.
 * @returns The elements in the same order. A field has its value, and every other one its text.
 */
export function toElements(
  nodes: readonly SnapshotNode[],
  textOfChildless: (node: SnapshotNode) => string,
): readonly Element[] {
  /** Read what a node adds to the text of the nodes above it. */
  function contributionOf(node: SnapshotNode): string {
    if (textRoles.has(node.role)) {
      return node.name;
    }

    const addsNothing = node.role === markerRole || fieldRoles.has(node.role);

    return addsNothing ? "" : textOf(node);
  }

  /** Read the rendered text of a node that is no field. */
  function textOf(node: SnapshotNode): string {
    if (node.children.length > 0) {
      return node.children.map(contributionOf).join("");
    }

    return textOfChildless(node);
  }

  /** Describe a node by its value if it is a field, and by its text otherwise. */
  function toElement(node: SnapshotNode): Element {
    if (fieldRoles.has(node.role)) {
      return toField(node);
    }

    return {
      role: node.role,
      name: node.name,
      ref: node.ref,
      text: textOf(node),
    };
  }

  return nodes.filter(isElement).map(toElement);
}
