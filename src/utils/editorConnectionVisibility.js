// Editor-only visibility. These IDs never change SCXML connections, slot
// declarations, transition grouping, or the execution engine.
const STORAGE_PREFIX = "bonsai:mutedConnections:v1:";

export const canonicalConnectionNodeId = (node) => String(node?.data?.cloneOfNodeId || node?.id || "");

export const canMuteNodeConnections = (node) =>
  Boolean(node && (
    node.type === "slot" || node.type === "custom" ||
    (node.type === "stateClone" && (
      node.data?.sourceNodeType === "custom" || node.data?.sourceNodeType === "slot" ||
      node.data?.isSkillClone || node.data?.isSlotClone
    ))
  ));

export function expandMutedConnectionNodeIds(mutedCanonicalIds, nodes) {
  const expanded = new Set(mutedCanonicalIds);
  for (const node of nodes) {
    if (mutedCanonicalIds.has(canonicalConnectionNodeId(node))) expanded.add(node.id);
  }
  return expanded;
}

// Check the original semantic endpoints as well as projected/collapsed ones.
// This must be used at the final canvas edge boundary, *after* runtime,
// selection, slot-details and hover projections, so none can reveal an edge.
export function edgeTouchesMutedConnection(edge, mutedNodeIds, mutedSemanticEdgeIds = new Set()) {
  if (!edge || !mutedNodeIds?.size) return false;
  const data = edge.data || {};
  const ids = [
    edge.source, edge.target,
    data.skillNodeId, data.slotNodeId, data.canonicalSlotNodeId,
    data.boundaryOriginalSource, data.boundaryOriginalTarget,
    data.compoundOriginalSource, data.compoundOriginalTarget,
    data.parallelOriginalSource, data.parallelOriginalTarget,
    data.collapsedSlotOriginalSource, data.collapsedSlotOriginalTarget,
  ];
  for (const source of (Array.isArray(data.boundaryOriginalSources) ? data.boundaryOriginalSources : [])) {
    ids.push(source?.sourceId || source?.nodeId || source?.id);
  }
  if (ids.some((id) => id && mutedNodeIds.has(id))) return true;
  if (mutedSemanticEdgeIds.has(data.projectionOfEdgeId) ||
      mutedSemanticEdgeIds.has(data.boundarySemanticEdgeId)) return true;
  // A grouped boundary connection has multiple independent SCXML members.
  // If one is muted, do not reveal its connection via the group's shared port.
  return Array.isArray(data.editorGroupMemberEdgeIds) &&
    data.editorGroupMemberEdgeIds.some((id) => mutedSemanticEdgeIds.has(id));
}

export function readMutedConnectionIds(documentId) {
  if (!documentId || typeof localStorage === "undefined") return [];
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_PREFIX + documentId) || "[]");
    return Array.isArray(parsed) ? [...new Set(parsed.filter((id) => typeof id === "string" && id))] : [];
  } catch {
    return [];
  }
}

export function writeMutedConnectionIds(documentId, ids) {
  if (!documentId || typeof localStorage === "undefined") return;
  try {
    if (ids.length) localStorage.setItem(STORAGE_PREFIX + documentId, JSON.stringify(ids));
    else localStorage.removeItem(STORAGE_PREFIX + documentId);
  } catch {
    // Storage can be disabled or full. Session-local controls still work.
  }
}
