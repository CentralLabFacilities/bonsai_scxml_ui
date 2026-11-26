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
      if (change.id !== canonical.id && !canonical.selected && !change.explicit) continue;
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
 * Rebase only the VISIBLE incoming edges when wrapping sibling states in a
 * Compound or Parallel. Their actual source, event, guard, assignments and
 * order remain individual; the boundary projector owns any helper segments.
 *
 * Compound entry via its chosen initial child is special: it becomes a real
 * incoming Compound target, as before. Noninitial child targets and Parallel
 * entries retain their original semantic target in boundary metadata.
 */
export function routeIncomingTransitionsForContainerWrap(edges, selectedStateIds, containerId, kind, initialChildId = null) {
  if (kind !== "compound" && kind !== "parallel") return edges;
  const targetHandle = kind === "compound" ? "transition-target" : "target";
  return edges.map((edge) => {
    const semanticSource = edge.data?.boundaryOriginalSource || edge.data?.compoundOriginalSource ||
      edge.data?.parallelOriginalSource || edge.source;
    const semanticTarget = edge.data?.boundaryOriginalTarget || edge.data?.compoundOriginalTarget ||
      edge.data?.parallelOriginalTarget || edge.target;
    if (selectedStateIds.has(semanticSource) || !selectedStateIds.has(semanticTarget)) return edge;

    if (kind === "compound" && semanticTarget === initialChildId) {
      const data = { ...(edge.data || {}) };
      delete data.boundaryOriginalTarget;
      delete data.compoundOriginalTarget;
      delete data.parallelOriginalTarget;
      return { ...edge, target: containerId, targetHandle, data };
    }

    return {
      ...edge,
      target: containerId,
      targetHandle,
      data: {
        ...(edge.data || {}),
        boundaryOriginalTarget: semanticTarget,
        ...(kind === "compound"
          ? { compoundOriginalTarget: semanticTarget }
          : { parallelOriginalTarget: semanticTarget }),
      },
    };
  });
}

/**
 * A container's outgoing edge is a PRESENTATION of one or more real SCXML
 * transitions. The backing edges remain separate and ordered in the document.
 * Parallel lanes have distinct source IDs, so identical targets in two lanes
 * never create a shared port/group. When a nested compound crosses an outer
 * boundary, its compound-to-boundary helper is grouped by the same REAL
 * semantic target, not by the intermediary visual lane/compound node.
 *
 * This projection runs only for React Flow rendering, never for SCXML export.
 */
export function projectContainerTransitionGroups(edges = [], nodeById = new Map()) {
  const groups = new Map();
  // Intermediate compound exits have a *visual* target at the next boundary
  // (another compound or a parallel lane). Find their real target through the
  // referenced SCXML transition; otherwise unrelated destinations would be
  // grouped together simply because they cross the same lane boundary.
  const semanticById = new Map(
    edges.filter((edge) => !isBoundaryTransitionFragment(edge) && !edge?.data?.editorVisualProjection)
      .map((edge) => [edge.id, edge]),
  );
  const groupInfo = (edge) => {
    const source = nodeById.get(edge.source);
    if (!source || !["compound", "parallelLane"].includes(source.type)) return null;
    if (edge?.data?.editorVisualProjection) return null;

    const intermediateCompoundExit =
      source.type === "compound" &&
      isBoundaryTransitionFragment(edge) &&
      Boolean(edge.data?.boundarySemanticEdgeId);
    // Only group intermediate helpers with an exact canonical transition.
    // Legacy/ambiguous helpers must remain separately inspectable.
    const canonical = intermediateCompoundExit ? semanticById.get(edge.data.boundarySemanticEdgeId) : null;
    if (intermediateCompoundExit && !canonical) return null;
    if (!intermediateCompoundExit && (isBoundaryTransitionFragment(edge) || !edge?.data?.boundaryOriginalSource)) {
      return null;
    }
    const targetId = intermediateCompoundExit ? canonical.target : edge.target;
    const key = `${encodeURIComponent(edge.source)}::${encodeURIComponent(targetId)}`;
    return { key, targetId, canonical: canonical || edge, intermediateCompoundExit };
  };

  for (const edge of edges) {
    const info = groupInfo(edge);
    if (!info) continue;
    if (!groups.has(info.key)) groups.set(info.key, []);
    groups.get(info.key).push({ edge, info });
  }

  const emitted = new Set();
  const result = [];
  for (const edge of edges) {
    const info = groupInfo(edge);
    if (!info) {
      result.push(edge);
      continue;
    }
    if (emitted.has(info.key)) continue;
    emitted.add(info.key);
    const members = groups.get(info.key) || [{ edge, info }];
    // Preserve any configured visual routing for a surviving member. Helper
    // edges otherwise retain their original automatic routing until grouped.
    const routingOwner = members.find(({ edge: candidate }) => candidate.data?.controlPoints?.length)?.edge || edge;
    const eventCounts = new Map();
    const memberEdgeIds = [];
    const seenEdgeIds = new Set();
    for (const { edge: member, info: memberInfo } of members) {
      const canonical = memberInfo.canonical;
      if (seenEdgeIds.has(canonical.id)) continue;
      seenEdgeIds.add(canonical.id);
      memberEdgeIds.push(canonical.id);
      const sources = Array.isArray(canonical.data?.boundaryOriginalSources) && canonical.data.boundaryOriginalSources.length
        ? canonical.data.boundaryOriginalSources
        : [{
            sourceId: canonical.data?.boundaryOriginalSource || canonical.source,
            sourceHandle: canonical.data?.boundaryOriginalSourceHandle || canonical.sourceHandle,
          }];
      const seen = new Set();
      for (const source of sources) {
        const sourceId = source.sourceId || source.nodeId || source.id;
        const sourceHandle = source.sourceHandle || source.handle;
        const sourceKey = `${sourceId}::${sourceHandle}`;
        if (seen.has(sourceKey)) continue;
        seen.add(sourceKey);
        const eventName = getTransitionEventDisplayName(
          canonical, nodeById, sourceId, sourceHandle, { preferSource: sources.length > 1 },
        );
        eventCounts.set(eventName, (eventCounts.get(eventName) || 0) + 1);
      }
    }
    const targetNode = nodeById.get(info.targetId);
    result.push({
      ...routingOwner,
      id: `container-group-${info.key}`,
      // Helper segments normally use smoothstep, which cannot show the
      // group's target label/hover summary. Promote only the grouped *view*
      // to the existing editable renderer; underlying helpers stay untouched.
      ...(info.intermediateCompoundExit ? { type: "smartTransition" } : {}),
      label: String(targetNode?.data?.label || targetNode?.data?.fullSkillName || info.targetId),
      data: {
        ...(routingOwner.data || {}),
        // Neither conditions nor assignments of one member describe the group.
        cond: "",
        assignments: [],
        assign: null,
        editorGroupedTransition: true,
        editorGroupContextId: edge.source,
        editorGroupTargetId: info.targetId,
        editorGroupMemberEdgeIds: memberEdgeIds,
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
