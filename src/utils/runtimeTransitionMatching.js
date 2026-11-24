import { getLogicalEdgeSourceId, getLogicalEdgeSourceHandle } from "./transitionSemantics.js";
import { getTransitionExitToken, transitionDescriptorCovers } from "./transitionEvents.js";
import { boundaryTransitionKeys } from "./transitionBoundaryHighlight.js";

/**
 * Read-only index of the drawn transition graph for live highlighting.
 * Rebuild only when visibleEdges changes, not for every runtime event/lane.
 * The same edge may originate from several logical skills (legacy shared
 * exits); index every source without assuming the first one owns the edge.
 */
export function buildRuntimeTransitionEdgeIndex(edges) {
  const bySource = new Map();
  const byBoundaryKey = new Map();
  const add = (index, key, value) => {
    if (!key) return;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(value);
  };
  for (const edge of edges || []) {
    const sources = new Set([getLogicalEdgeSourceId(edge)]);
    const stored = edge.data?.boundaryOriginalSources;
    if (Array.isArray(stored)) {
      for (const entry of stored) {
        const id = entry?.sourceId || entry?.nodeId || entry?.id;
        if (id) sources.add(id);
      }
    }
    for (const id of sources) add(bySource, id, edge);
    for (const key of boundaryTransitionKeys(edge)) add(byBoundaryKey, key, edge.id);
  }
  return { edges, bySource, byBoundaryKey };
}

/** Match a runtime transition to its drawn path without changing SCXML logic.
 * With an index supplied, candidate lookup is limited to edges owned by the
 * actual source skills, and boundary helper lookup avoids an all-edge scan.
 * The unindexed path remains available for existing callers/tests.
 */
export function findRuntimeTransitionEdgeIds(edges, sourceIds, targetIds, transition, index = null) {
  const source = new Set(sourceIds);
  const target = new Set(targetIds);
  const eventToken = getTransitionExitToken(transition.event, transition.source);
  const matchingSourceEdges = index
    ? [...new Set([...source].flatMap((id) => index.bySource.get(id) || []))]
    : edges || [];
  const candidate = matchingSourceEdges.filter((edge) => {
    const stored = edge.data?.boundaryOriginalSources || [];
    const validSource =
      source.has(getLogicalEdgeSourceId(edge)) ||
      stored.some((entry) => source.has(entry.sourceId || entry.nodeId || entry.id));
    if (!validSource) return false;
    const endpoint =
      edge.data?.boundaryOriginalTarget ||
      edge.data?.compoundOriginalTarget ||
      edge.data?.parallelOriginalTarget ||
      edge.target;
    return target.has(endpoint) || target.has(edge.target);
  });
  const token = (edge) => getTransitionExitToken(getLogicalEdgeSourceHandle(edge), transition.source);
  const exact = candidate.filter((edge) => {
    const handle = String(getLogicalEdgeSourceHandle(edge));
    return token(edge) === eventToken || handle === eventToken || handle.endsWith(`-${eventToken}`);
  });
  const chosen = exact.length ? exact : candidate.filter((edge) => transitionDescriptorCovers(token(edge), eventToken));
  const keys = new Set(chosen.flatMap(boundaryTransitionKeys));
  const ids = new Set(chosen.map((edge) => edge.id));
  if (index) {
    for (const key of keys) for (const id of index.byBoundaryKey.get(key) || []) ids.add(id);
  } else {
    for (const edge of edges || []) {
      if (boundaryTransitionKeys(edge).some((key) => keys.has(key))) ids.add(edge.id);
    }
  }
  return ids;
}
