// The diagram's geometry, shared by the page (index.html) and its tests.
export const NODE_WIDTH = 190;
export const NODE_HEIGHT = 56;
export const MARGIN = 16;
export const COLUMN_STEP = 300;
export const ROW_HEIGHT = 72;
export const TOP = 12;
export const SAME_COLUMN_REACH = 48;
export const LABEL_FONT_SIZE = 11;
export const CHAR_WIDTH = 0.6 * LABEL_FONT_SIZE;
export const LABEL_GAP = 6;
export const LABEL_LINE = 14;
const BASELINE_SHIFT = 0.35 * LABEL_FONT_SIZE;

export function columnX(column) {
  return MARGIN + column * COLUMN_STEP;
}

export function topOf(node) {
  return TOP + node.row * ROW_HEIGHT;
}

// Where the label of a call from `from` to `to` goes: in the gap beside the callee box, at the callee's height.
// `used` maps a spot to the labels already placed there; later labels on the same spot stack one line lower.
export function callLabelSpot(from, to, nodes, text, used = new Map()) {
  const lastColumn = Math.max(...[...nodes.values()].map((node) => node.column), to.column);
  // The wire arrives on the callee's left, except when it comes from a column to the right of it or loops around the right side.
  const onLeft = from.column < to.column || (from.column === to.column && to.column === lastColumn && to.column > 0);
  const x = onLeft ? columnX(to.column) - LABEL_GAP : columnX(to.column) + NODE_WIDTH + LABEL_GAP;
  const baseY = Math.round(topOf(to) + NODE_HEIGHT / 2 + BASELINE_SHIFT);
  const key = `${Math.round(x)},${baseY}`;
  const stacked = used.get(key) ?? 0;
  used.set(key, stacked + 1);
  const maxChars = Math.max(1, Math.floor((COLUMN_STEP - NODE_WIDTH - 2 * LABEL_GAP) / CHAR_WIDTH));
  const clipped = text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
  return { x, y: baseY + stacked * LABEL_LINE, anchor: onLeft ? 'end' : 'start', maxChars, text: clipped, fullText: text };
}
