/**
 * The knowledge graph's time axis.
 *
 * Nodes are placed left to right by the moment their first evidence was
 * captured, one band per project. Nodes whose moments land within a few pixels of
 * each other would otherwise stack into a single dot, so each band is split into
 * sub-rows: the ordering stays chronological and every node stays visible. These
 * functions are pure — the dashboard renders what they return, and the tests check
 * the ordering without a browser.
 */

/** How close two moments must be before their nodes are stacked instead of listed. */
const MIN_X_GAP = 26;
/** Vertical distance between the sub-rows of one band. */
const ROW_STEP = 15;

/** The span the axis covers, or null when no node carries a usable timestamp. */
export function timeWindow(nodes) {
  const times = nodes.map((node) => Date.parse(node.at)).filter(Number.isFinite);
  if (times.length === 0) return null;
  const min = Math.min(...times);
  const max = Math.max(...times);
  // A corpus captured within one second is still a timeline: give the axis a width.
  return { min, max: max === min ? min + 1 : max };
}

/** The band a node belongs to: its project, else its type, else a named default. */
function bandOf(node) {
  return node.project ?? node.type ?? 'unclassified';
}

function bandKeys(nodes) {
  return [...new Set(nodes.map(bandOf))].sort();
}

/** Nodes whose horizontal positions collide, so one band's rows can be spread. */
function collisions(entries) {
  const ordered = [...entries].sort((a, b) => a.x - b.x);
  const buckets = [];
  for (const entry of ordered) {
    const open = buckets[buckets.length - 1];
    if (open && entry.x - open[0].x < MIN_X_GAP) open.push(entry);
    else buckets.push([entry]);
  }
  return buckets;
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

/**
 * One position per node. A node without a timestamp is parked at the right edge
 * instead of pretending to have an early date; the inspector says the time is
 * unknown, so the plot never asserts what the data does not.
 */
export function timelinePositions(nodes, { width, height, inset }) {
  const window = timeWindow(nodes);
  if (!window) return new Map();
  const bands = bandKeys(nodes);
  const spanX = width - 2 * inset;
  const spanY = height - 2 * inset;
  const entries = nodes.map((node) => {
    const at = Date.parse(node.at);
    const band = bands.indexOf(bandOf(node));
    return {
      id: node.id,
      node,
      x: Number.isFinite(at) ? inset + ((at - window.min) / (window.max - window.min)) * spanX : width - inset,
      base: bands.length === 1 ? height / 2 : inset + (band / (bands.length - 1)) * spanY,
    };
  });
  const y = new Map(entries.map((entry) => [entry.id, entry.base]));
  for (const bucket of collisions(entries)) {
    const middle = (bucket.length - 1) / 2;
    for (const [index, entry] of bucket.entries()) {
      y.set(entry.id, clamp(entry.base + (index - middle) * ROW_STEP, inset, height - inset));
    }
  }
  return new Map(entries.map((entry) => [entry.id, { x: entry.x, y: y.get(entry.id) }]));
}

/** Marks of the axis: start, middle and end, so the long date labels never overlap. */
export function timeTicks(window, { width, inset }) {
  if (!window) return [];
  const spanX = width - 2 * inset;
  return [0, 0.5, 1].map((share) => ({
    x: inset + share * spanX,
    label: new Date(window.min + share * (window.max - window.min)).toISOString().slice(0, 16).replace('T', ' '),
    // The edge ticks would hang off the plot, so they point inwards.
    anchor: share === 0 ? 'start' : share === 1 ? 'end' : 'middle',
  }));
}
