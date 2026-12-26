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

const parentsOf = (nodes) => new Map(nodes.map((node) => [node.id, node.parentId]));

/** The ids of a card and of the ones above it, nearest first. */
function idsUpwards(id, parents) {
  const ids = new Set();
  for (let at = id; at && !ids.has(at); at = parents.get(at)) ids.add(at);
  return [...ids];
}

/** The ids of a card and of the ones above it, which hide it when one of them is closed or folded. */
export const cardAndAbove = (nodes, id) => idsUpwards(id, parentsOf(nodes));

/** The ids of the cards that `isNeeded` names, and of all cards above them. */
function withCardsAbove(nodes, isNeeded) {
  const parents = parentsOf(nodes);
  return new Set(nodes.filter(isNeeded).flatMap((node) => idsUpwards(node.id, parents)));
}

/** The trees without closed cards and what is below them. */
export function hideClosedCards(trees, closed) {
  if (!closed?.size) return trees;
  const shown = [];
  for (const tree of trees) {
    if (closed.has(tree.rootId)) continue;
    const parents = parentsOf(tree.nodes);
    shown.push({ ...tree, nodes: tree.nodes.filter((node) => !idsUpwards(node.id, parents).some((id) => closed.has(id))) });
  }
  return shown;
}

/** The cards that "Close all" closes: whole chats, or single helpers where a pinned card keeps the chat on the canvas. */
export function closableCards(trees, marks) {
  return hideClosedCards(trees, marks.closed).flatMap(({ nodes }) => {
    const needed = withCardsAbove(nodes, (node) => marks.pinned.has(node.id));
    return nodes.filter((node) => !needed.has(node.id) && (!node.parentId || needed.has(node.parentId)));
  });
}

export const isClosedChat = (node) => node.kind === "session" && node.status === "closed";

/** The finished helpers of a tree that can go: nothing below them is running or pinned. */
function finishedHelpers(nodes, pinned) {
  const needed = withCardsAbove(nodes, (node) => node.running || pinned.has(node.id));
  return nodes.filter((node) => node.kind === "call" && !needed.has(node.id));
}

/** The finished helpers of one role and the ones below them, by the ids that the server knows. */
export function helpersToClear(trees, pinned, role) {
  return trees.flatMap(({ nodes }) => {
    const parents = parentsOf(nodes);
    const going = new Set(finishedHelpers(nodes, pinned).filter((node) => node.role === role).map((node) => node.id));
    return nodes.filter((node) => idsUpwards(node.id, parents).some((id) => going.has(id))).map((node) => node.callId);
  });
}

/** What the menu of the empty canvas can offer. `trees` are all cards there are, shown or not. */
export function canvasMenuOptions(trees, marks) {
  const closable = closableCards(trees, marks);
  return {
    closedCount: marks.closed.size,
    finishedRoles: [...new Set(trees.flatMap(({ nodes }) => finishedHelpers(nodes, marks.pinned)).map((node) => node.role))],
    hasClosedChats: closable.some(isClosedChat),
    canCloseAll: closable.length > 0,
  };
}

/** What an empty canvas says while the user has closed cards. */
export const CLOSED_CARDS_TEXT = Object.freeze({
  title: "Nothing to show here",
  body: "You closed some cards. Right-click the canvas to bring them back.",
});
