import { getTransitionEventDisplayName } from "./transitionEvents.js";

/**
 * Semantic SCXML transitions and React Flow's boundary fragments are different
 * objects. Resolve an interaction on any visible fragment to the ONE stored
 * transition that owns it. A helper shared by multiple transitions has no
 * unambiguous owner and must not silently delete all of them.
 */
export const isBoundaryTransitionFragment = (edge) =>
  Boolean(
    edge?.data?.boundaryInternalEdge ||
    edge?.data?.compoundInternalEdge ||
    edge?.data?.parallelInternalEdge ||
    String(edge?.id || "").startsWith("edge-internal-boundary-"),
  );

export function resolveCanonicalTransitionEdge(visualEdgeOrId, edges = [], nodes = []) {
  const requestedId = typeof visualEdgeOrId === "string" ? visualEdgeOrId : String(visualEdgeOrId?.id || "");
  if (!requestedId) return null;

  const stored = edges.find((edge) => edge.id === requestedId);
  const visual = typeof visualEdgeOrId === "string" ? stored : visualEdgeOrId;
  const semantic = edges.filter(
    (edge) =>
      !isBoundaryTransitionFragment(edge) &&
      !edge?.data?.compoundInitialEdge &&
      !edge?.data?.parallelEntryEdge &&
      !edge?.data?.editorVisualProjection,
  );

  if (visual?.data?.editorVisualProjection) {
    return semantic.find((edge) => edge.id === visual.data.projectionOfEdgeId) || null;
  }
  if (visual?.data?.boundarySemanticEdgeId) {
    const original = semantic.find((edge) => edge.id === visual.data.boundarySemanticEdgeId);
    if (original) return original;
    // A stale legacy pointer may refer to a transition that has since been
    // re-imported. Try exact boundary/source matching below before giving up.
  }
  if (stored && !isBoundaryTransitionFragment(stored)) {
    return semantic.find((edge) => edge.id === stored.id) || null;
  }

  // React Flow's onEdgesChange supplies IDs, not the projected edge object.
  // Match the full stable projection ID, including an actual lane ID, rather
  // than parsing hyphens from user/skill IDs.
  if (!stored && requestedId.startsWith("projection-")) {
    const lanes = nodes.filter((node) => node.type === "parallelLane");
    const matches = semantic.filter(
      (edge) =>
        edge.data?.parallelExitId &&
        lanes.some(
          (lane) => requestedId === `projection-${encodeURIComponent(edge.id)}-${encodeURIComponent(lane.id)}`,
        ),
    );
    return matches.length === 1 ? matches[0] : null;
  }
  if (!visual || !isBoundaryTransitionFragment(visual)) return null;
  const exitId = visual.data?.boundaryExitId || visual.data?.compoundExitId || visual.data?.parallelExitId;
  if (!exitId) return null;
  const matches = semantic.filter((edge) =>
    [edge.data?.boundaryExitId, edge.data?.compoundExitId, edge.data?.parallelExitId].some(
      (id) => id && String(id) === String(exitId),
    ),
  );
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Resolve a legacy shared boundary segment to its individual semantic members.
 * Modern helpers have boundarySemanticEdgeId and resolve to exactly one.
 * Only the inspector may use a multi-member result; delete/reconnect must
 * continue to require explicit individual transition identities.
 */
export function resolveBoundaryTransitionMembers(visualEdge, edges = []) {
  if (!visualEdge || !isBoundaryTransitionFragment(visualEdge)) return [];
  const semantic = edges.filter((edge) =>
    !isBoundaryTransitionFragment(edge) &&
    !edge?.data?.compoundInitialEdge &&
    !edge?.data?.parallelEntryEdge &&
    !edge?.data?.editorVisualProjection,
  );
  if (visualEdge.data?.boundarySemanticEdgeId) {
    const original = semantic.filter((edge) => edge.id === visualEdge.data.boundarySemanticEdgeId);
    if (original.length) return original;
  }
  const exitId = visualEdge.data?.boundaryExitId ||
    visualEdge.data?.compoundExitId || visualEdge.data?.parallelExitId;
  if (!exitId) return [];
  const candidates = semantic.filter((edge) =>
    [edge.data?.boundaryExitId, edge.data?.compoundExitId, edge.data?.parallelExitId].some(
      (id) => id && String(id) === String(exitId),
    ),
  );
  const sourceId = String(visualEdge.data?.boundaryOriginalSource || "");
  const handle = String(visualEdge.data?.boundaryOriginalSourceHandle || "");
  if (!sourceId || !handle) return candidates;
  const exact = candidates.filter((edge) => {
    const entries = Array.isArray(edge.data?.boundaryOriginalSources) && edge.data.boundaryOriginalSources.length
      ? edge.data.boundaryOriginalSources
      : [{
          sourceId: edge.data?.boundaryOriginalSource || edge.data?.compoundOriginalSource || edge.source,
          sourceHandle: edge.data?.boundaryOriginalSourceHandle || edge.data?.compoundOriginalSourceHandle ||
            edge.sourceHandle,
        }];
    return entries.some((source) => String(source.sourceId || "") === sourceId &&
      String(source.sourceHandle || "") === handle);
  });
  return exact.length ? exact : candidates;
}

/** Map React Flow's visual edge mutations to changes on stored SCXML edges. */
export function canonicalizeVisibleEdgeChanges(changes = [], semanticEdges = [], nodes = [], slotEdges = []) {
  const slotIds = new Set(slotEdges.map((edge) => edge.id));
  const storedById = new Map(semanticEdges.map((edge) => [edge.id, edge]));
  const seen = new Set();
  const canonicalChanges = [];
  for (const change of changes) {
    let next = change;
    if (change.type === "remove" && !slotIds.has(change.id)) {
      const canonical = resolveCanonicalTransitionEdge(change.id, semanticEdges, nodes);
      if (!canonical) continue;
      // Node deletion also causes React Flow to emit removals for its
      // connected visual fragments. Only an explicitly selected owner
      // means the user intended to delete the shared transition itself.
      if (change.id !== canonical.id && !canonical.selected) continue;
      next = { ...change, id: canonical.id };
    } else if (
      change.type !== "remove" &&
      (String(change.id).startsWith("projection-") || isBoundaryTransitionFragment(storedById.get(change.id)))
    ) {
      // Canvas click handlers select the canonical transition instead.
      continue;
    }
    const key = `${next.type}:${next.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    canonicalChanges.push(next);
  }
  return canonicalChanges;
}

/**
 * A container's outgoing edge is a PRESENTATION of one or more real SCXML
 * transitions. The backing edges remain separate and ordered in the document.
 * Parallel lanes have distinct source IDs, so identical targets in two lanes
 * never create a shared port/group.
 *
 * This projection runs only for React Flow rendering, never for SCXML export.
 */
export function projectContainerTransitionGroups(edges = [], nodeById = new Map()) {
  const groups = new Map();
  for (const edge of edges) {
    if (isBoundaryTransitionFragment(edge)) continue;
    const origin = nodeById.get(edge.source);
    if (
      !["compound", "parallelLane"].includes(origin?.type) ||
      !edge?.data?.boundaryOriginalSource ||
      edge?.data?.editorVisualProjection
    ) continue;
    const key = `${encodeURIComponent(edge.source)}::${encodeURIComponent(edge.target)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(edge);
  }

  const emitted = new Set();
  const result = [];
  for (const edge of edges) {
    const source = nodeById.get(edge.source);
    if (
      !["compound", "parallelLane"].includes(source?.type) ||
      !edge?.data?.boundaryOriginalSource ||
      isBoundaryTransitionFragment(edge)
    ) {
      result.push(edge);
      continue;
    }
    const key = `${encodeURIComponent(edge.source)}::${encodeURIComponent(edge.target)}`;
    if (emitted.has(key)) continue;
    emitted.add(key);
    const members = groups.get(key) || [edge];
    // Prefer a surviving route already configured by the user. Other member
    // routes are not deleted; they're simply not displayed by the composite.
    const routingOwner = members.find((candidate) => candidate.data?.controlPoints?.length) || members[0];
    const eventCounts = new Map();
    for (const member of members) {
      const sources = Array.isArray(member.data?.boundaryOriginalSources) && member.data.boundaryOriginalSources.length
        ? member.data.boundaryOriginalSources
        : [{
            sourceId: member.data?.boundaryOriginalSource || member.source,
            sourceHandle: member.data?.boundaryOriginalSourceHandle || member.sourceHandle,
          }];
      const seen = new Set();
      for (const source of sources) {
        const sourceId = source.sourceId || source.nodeId || source.id;
        const sourceHandle = source.sourceHandle || source.handle;
        const key = `${sourceId}::${sourceHandle}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const eventName = getTransitionEventDisplayName(
          member, nodeById, sourceId, sourceHandle, { preferSource: sources.length > 1 },
        );
        eventCounts.set(eventName, (eventCounts.get(eventName) || 0) + 1);
      }
    }
    const targetNode = nodeById.get(edge.target);
    result.push({
      ...routingOwner,
      id: `container-group-${key}`,
      label: String(targetNode?.data?.label || targetNode?.data?.fullSkillName || edge.target),
      data: {
        ...(routingOwner.data || {}),
        // Neither conditions nor assignments of one member describe the group.
        cond: "",
        assignments: [],
        assign: null,
        editorGroupedTransition: true,
        editorGroupContextId: edge.source,
        editorGroupTargetId: edge.target,
        editorGroupMemberEdgeIds: members.map((member) => member.id),
        editorGroupRoutingOwnerId: routingOwner.id,
        editorGroupEventSummary: [...eventCounts]
          .map(([eventName, count]) => (count > 1 ? `${eventName} (${count})` : eventName))
          .join("\n"),
      },
    });
  }
  return result;
}

/** Hierarchical inspector paths are computed, not stored on semantic edges. */
export function getContainerTransitionMemberPath(sourceId, contextId, nodeById = new Map()) {
  const path = [];
  const seen = new Set();
  let current = nodeById.get(sourceId);
  while (current && current.id !== contextId && !seen.has(current.id)) {
    seen.add(current.id);
    if (["compound", "parallel", "parallelLane"].includes(current.type) && !current.data?.autoParallelLaneCompound) {
      path.unshift({ id: current.id, label: current.data?.label || current.id, type: current.type });
    }
    current = nodeById.get(current.parentId);
  }
  return path;
}
