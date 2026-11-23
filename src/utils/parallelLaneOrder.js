import { PARALLEL_HEADER_HEIGHT, PARALLEL_BOTTOM_PADDING } from "./editorGeometry.js";

const MIN_LANE_HEIGHT = 90;
const DEFAULT_LANE_HEIGHT = 140;
const DEFAULT_PARALLEL_WIDTH = 420;
const LANE_DIVIDER = "1.5px solid #0284c7";

/** Return structural lanes in their current visual/SCXML order. */
export function getParallelLanes(nodes, parallelId) {
  return (nodes || [])
    .filter((node) => node.type === "parallelLane" && node.parentId === parallelId)
    .sort((a, b) => Number(a.position?.y || 0) - Number(b.position?.y || 0));
}

/**
 * Commit-time lane stacking shared by lane creation, rename, reorder and
 * deletion. This is NOT the NodeResizer gesture follower or content-aware
 * release-time fit; those use different sizing policies.
 *
 * The explicit style dimensions are authoritative during a structural edit.
 * Update the node dimensions as well so getNodeSize and React Flow cannot
 * keep using a stale pre-deletion height. Preserve references for every node
 * whose geometry and metadata are already correct.
 */
export function reflowParallelLanes(nodes, parallelId, orderedLaneIds = null) {
  const parallel = (nodes || []).find((node) => node.id === parallelId && node.type === "parallel");
  if (!parallel) return nodes;

  let lanes = getParallelLanes(nodes, parallelId);
  if (!lanes.length) return nodes;
  if (Array.isArray(orderedLaneIds) && orderedLaneIds.length) {
    const rank = new Map(orderedLaneIds.map((id, index) => [id, index]));
    lanes = [...lanes].sort((a, b) =>
      (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER));
  }

  const collapsed = Boolean(parallel.data?.isCollapsed);
  // A collapsed Parallel shows a small frame, but its lanes retain their
  // expanded geometry. Structural edits must not shrink them to that frame.
  const parallelWidth = (collapsed && (
    Number(parallel.data?.expandedContainerSize?.width) ||
    Number(lanes[0]?.style?.width) || Number(lanes[0]?.width)
  )) || Number(parallel.style?.width) || Number(parallel.width) || DEFAULT_PARALLEL_WIDTH;
  const geometryByLane = new Map();
  let y = PARALLEL_HEADER_HEIGHT;
  lanes.forEach((lane, index) => {
    const height = Math.max(MIN_LANE_HEIGHT,
      Number(lane.style?.height) || Number(lane.height) || DEFAULT_LANE_HEIGHT);
    geometryByLane.set(lane.id, {
      x: 0,
      y,
      width: parallelWidth,
      height,
      borderBottom: index < lanes.length - 1 ? LANE_DIVIDER : "none",
    });
    y += height;
  });
  const parallelHeight = y + PARALLEL_BOTTOM_PADDING;
  // Collapsed containers retain their saved expanded size. Grow it when
  // needed, but do not silently discard manually reserved space on rename
  // or deletion while the contents are hidden.
  const expandedHeight = collapsed
    ? Math.max(Number(parallel.data?.expandedContainerSize?.height) || 0, parallelHeight)
    : parallelHeight;
  const laneNames = lanes.map((lane, index) => lane.data?.label || `Lane_${index + 1}`);

  let changed = false;
  const result = nodes.map((node) => {
    const frame = geometryByLane.get(node.id);
    if (frame) {
      if (node.position?.x === frame.x && node.position?.y === frame.y &&
          node.width === frame.width && node.height === frame.height &&
          node.style?.width === frame.width && node.style?.height === frame.height &&
          node.style?.borderBottom === frame.borderBottom &&
          node.expandParent === false && node.extent !== "parent") return node;
      changed = true;
      const { extent, ...withoutExtent } = node;
      return {
        ...(extent === "parent" ? withoutExtent : node),
        position: { ...node.position, x: frame.x, y: frame.y },
        width: frame.width,
        height: frame.height,
        expandParent: false,
        style: { ...node.style, width: frame.width, height: frame.height, borderBottom: frame.borderBottom },
      };
    }
    if (node.id !== parallelId) return node;
    const sameLaneNames = Array.isArray(node.data?.lanes) &&
      node.data.lanes.length === laneNames.length &&
      node.data.lanes.every((name, index) => name === laneNames[index]);
    const sameHeight = collapsed
      ? node.data?.expandedContainerSize?.height === expandedHeight &&
        node.data?.expandedContainerSize?.width === parallelWidth
      : node.height === parallelHeight && node.style?.height === parallelHeight;
    if (sameHeight && sameLaneNames) return node;
    changed = true;
    const data = sameLaneNames ? node.data : { ...node.data, lanes: laneNames };
    if (collapsed) {
      return {
        ...node,
        data: {
          ...data,
          expandedContainerSize: { ...data?.expandedContainerSize, width: parallelWidth, height: expandedHeight },
        },
      };
    }
    return {
      ...node,
      height: parallelHeight,
      style: node.style?.height === parallelHeight ? node.style : { ...node.style, height: parallelHeight },
      data,
    };
  });
  return changed ? result : nodes;
}

/**
 * Reorder lane IDs, independently of their descendants or React Flow nodes.
 * SCXML semantics and existing state IDs are unchanged by an ordering gesture.
 * Returns the original array when the operation is invalid or a no-op.
 */
export function reorderParallelLaneIds(orderedIds, laneId, movement) {
  if (!Array.isArray(orderedIds) || !orderedIds.includes(laneId)) return orderedIds;
  const sourceIndex = orderedIds.indexOf(laneId);
  if (typeof movement === "object" && movement?.targetLaneId) {
    const destinationIndex = orderedIds.indexOf(movement.targetLaneId);
    if (destinationIndex < 0 || destinationIndex === sourceIndex || !["before", "after"].includes(movement.placement))
      return orderedIds;
    const next = [...orderedIds];
    next.splice(sourceIndex, 1);
    const destinationAfterRemoval = next.indexOf(movement.targetLaneId);
    next.splice(destinationAfterRemoval + (movement.placement === "after" ? 1 : 0), 0, laneId);
    return next.every((id, index) => id === orderedIds[index]) ? orderedIds : next;
  }
  if (movement !== "up" && movement !== "down") return orderedIds;
  const destinationIndex = sourceIndex + (movement === "up" ? -1 : 1);
  if (destinationIndex < 0 || destinationIndex >= orderedIds.length) return orderedIds;
  const next = [...orderedIds];
  [next[sourceIndex], next[destinationIndex]] = [next[destinationIndex], next[sourceIndex]];
  return next;
}
