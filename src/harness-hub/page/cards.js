// What the user did to single cards with the right-click menu: pinned, highlighted or closed.
// Only this window knows it, and only while it is open. No DOM access, so it runs directly in node --test.

export const CARD_COLORS = Object.freeze(["yellow", "green", "blue", "pink"]);

/** `closed` holds the chat's prompt count at that moment, to bring a chat back with its next prompt. */
export function createCardMarks() {
  return { pinned: new Set(), colors: new Map(), closed: new Map() };
}

export function hasCardMarks(marks) {
  return marks.pinned.size + marks.colors.size + marks.closed.size > 0;
}

const promptCount = (node) => node.session?.turn ?? 0;

/** Takes a card off the canvas, together with the helpers below it. Ends no program. */
export function closeCard(marks, node) {
  marks.closed.set(node.id, promptCount(node));
  marks.pinned.delete(node.id);
}

/** Forgets the marks of cards that are gone and brings back closed chats that got a new prompt. `nodes` are all cards there are, shown or not. */
export function refreshCardMarks(marks, nodes) {
  const prompts = new Map(nodes.map((node) => [node.id, promptCount(node)]));
  for (const marked of [marks.pinned, marks.colors, marks.closed]) {
    for (const id of [...marked.keys()]) if (!prompts.has(id)) marked.delete(id);
  }
  for (const [id, count] of [...marks.closed]) if (prompts.get(id) > count) marks.closed.delete(id);
}

/** The trees without closed cards and what is below them. */
export function hideClosedCards(trees, closed) {
  if (!closed?.size) return trees;
  const shown = [];
  for (const tree of trees) {
    if (closed.has(tree.rootId)) continue;
    const parents = new Map(tree.nodes.map((node) => [node.id, node.parentId]));
    const isClosed = (id) => {
      const seen = new Set();
      for (let at = id; at && !seen.has(at); at = parents.get(at)) {
        if (closed.has(at)) return true;
        seen.add(at);
      }
      return false;
    };
    shown.push({ ...tree, nodes: tree.nodes.filter((node) => !isClosed(node.id)) });
  }
  return shown;
}
