/**
 * Prune deleted states from real and legacy shared transition edges.
 * A shared exit is one edge with multiple logical source records; removing
 * one source must not delete surviving members. Boundary helpers are rebuilt
 * by the caller after this purely semantic pruning step.
 */
export function pruneTransitionEdgesForDeletedStates(edges, removedStateIds) {
  const removed = removedStateIds instanceof Set ? removedStateIds : new Set(removedStateIds || []);
  if (!removed.size) return edges;
  return (edges || []).flatMap((edge) => {
    const data = edge.data || {};
    const targetIds = [edge.target, data.boundaryOriginalTarget, data.compoundOriginalTarget, data.parallelOriginalTarget];
    if (targetIds.some((id) => id && removed.has(id))) return [];

    const sources = Array.isArray(data.boundaryOriginalSources) ? data.boundaryOriginalSources : [];
    if (sources.length) {
      const sourceIdOf = (entry) => entry?.sourceId || entry?.nodeId || entry?.id;
      const survivors = sources.filter((entry) => !removed.has(sourceIdOf(entry)));
      if (!survivors.length) return [];
      const staleSingleSource = [
        edge.source,
        data.boundaryOriginalSource,
        data.compoundOriginalSource,
        data.parallelOriginalSource,
      ].some((id) => id && removed.has(id));
      if (survivors.length === sources.length && !staleSingleSource) return [edge];

      const primary = survivors[0];
      const primaryId = sourceIdOf(primary);
      const primaryHandle = primary?.sourceHandle || primary?.handle || edge.sourceHandle;
      const nextData = { ...data, boundaryOriginalSources: survivors };
      [
        "boundaryOriginalSource", "boundaryOriginalSourceHandle", "boundaryExitId",
        "compoundOriginalSource", "compoundOriginalSourceHandle", "compoundExitId",
        "parallelOriginalSource", "parallelOriginalSourceHandle", "parallelExitId",
      ].forEach((key) => delete nextData[key]);
      return [{
        ...edge,
        source: primaryId,
        sourceHandle: primaryHandle,
        data: nextData,
      }];
    }
    const logicalSource = data.boundaryOriginalSource || data.compoundOriginalSource || data.parallelOriginalSource || edge.source;
    return removed.has(logicalSource) || removed.has(edge.source) ? [] : [edge];
  });
}

/** Strip transition-specific data referencing removed states, retaining declared exit tokens. */
export function cleanEventsForDeletedStates(events, removedNodeIds) {
  return (events || []).flatMap((event) => {
    const originalSources = Array.isArray(event?.sourceNodeIds) ? event.sourceNodeIds : null;
    const indexedSources = originalSources?.map((id, index) => ({ id, index })) || [];
    const survivingIndexedSources = indexedSources.filter(({ id }) => !removedNodeIds.has(id));
    const originalMembers = Array.isArray(event?.transitionMembers) ? event.transitionMembers : null;
    const survivingMembers = originalMembers?.filter((member) =>
      !removedNodeIds.has(member?.sourceId || member?.sourceNodeId || member?.nodeId || member?.id),
    );
    if (originalSources?.length && !survivingIndexedSources.length) return [];
    if (originalMembers?.length && !survivingMembers.length) return [];
    if (removedNodeIds.has(event?.sourceNodeId) && !survivingIndexedSources.length && !survivingMembers?.length) return [];

    const sourcesChanged = originalSources && survivingIndexedSources.length !== originalSources.length;
    const membersChanged = originalMembers && survivingMembers.length !== originalMembers.length;
    const replacement = survivingIndexedSources[0];
    const replacementMember = survivingMembers?.[0];
    const retainedEvent = sourcesChanged || membersChanged || removedNodeIds.has(event?.sourceNodeId)
      ? {
          ...event,
          ...(sourcesChanged ? {
            sourceNodeIds: survivingIndexedSources.map(({ id }) => id),
            ...(Array.isArray(event.transitionHandleIds) && event.transitionHandleIds.length === originalSources.length
              ? { transitionHandleIds: survivingIndexedSources.map(({ index }) => event.transitionHandleIds[index]) }
              : {}),
          } : {}),
          ...(membersChanged ? { transitionMembers: survivingMembers } : {}),
          ...(removedNodeIds.has(event?.sourceNodeId) ? {
            sourceNodeId: replacement?.id || replacementMember?.sourceId || replacementMember?.sourceNodeId,
            ...(replacement && Array.isArray(event.transitionHandleIds)
              ? { transitionHandleId: event.transitionHandleIds[replacement.index] }
              : replacementMember?.sourceHandle ? { transitionHandleId: replacementMember.sourceHandle } : {}),
          } : {}),
        }
      : event;
    if (!removedNodeIds.has(event?.target)) return [retainedEvent];
    if (retainedEvent.editorImportedSynthetic || retainedEvent.editorBoundarySynthetic) return [];
    return [
      {
        ...retainedEvent,
        target: null,
        cond: "",
        assignments: [],
        assign: null,
        assignLocation: "",
        assignExpr: "",
        selectedSkill: "",
        selectedPackage: "",
      },
    ];
  });
}

/**
 * Removing a graph edge must also remove its persisted event target. The SCXML
 * exporter uses event targets as a recovery fallback when it sees an event
 * without a matching edge; leaving the old target resurrects deleted edges
 * (including their condition and assignments) in the next Rust sync.
 *
 * Keep declared exit-token handles, but clear only the removed transition's
 * metadata. Duplicate events to the same target are handled one at a time.
 */
export function cleanEventsForDeletedTransitions(
  nodes,
  removedEdges,
  remainingEdges,
  { getSourceId, getSourceHandle },
) {
  const edits = new Map();
  const deletedIds = new Set(removedEdges.map((edge) => String(edge?.id || "")));
  const signatures = (edge) => [
    String(getSourceId(edge) || ""),
    String(getSourceHandle(edge) || ""),
    String(edge?.target || ""),
    String(edge?.data?.cond || ""),
  ];
  const sameSignature = (edge, sourceId, event) => {
    const [source, handle, target, cond] = signatures(edge);
    return (
      source === sourceId &&
      handle === String(event.id || "") &&
      target === String(event.target || "") &&
      cond === String(event.cond || "")
    );
  };
  for (const edge of removedEdges) {
    if (!edge || !deletedIds.has(String(edge.id || ""))) continue;
    const sourceId = String(getSourceId(edge) || "");
    const events = edits.get(sourceId) || nodes.find((node) => String(node.id) === sourceId)?.data?.events;
    if (!Array.isArray(events)) continue;
    const next = [...events];
    const handle = String(getSourceHandle(edge) || "");
    const target = String(edge.target || "");
    const cond = String(edge.data?.cond || "");
    const exactMatches = next
      .map((event, index) => ({ event, index }))
      .filter(
        ({ event }) =>
          event &&
          String(event.id || "") === handle &&
          String(event.target || "") === target &&
          String(event.cond || "") === cond,
      );
    const matches = exactMatches.length
      ? exactMatches
      : next
          .map((event, index) => ({ event, index }))
          .filter(({ event }) => event && String(event.id || "") === handle && String(event.target || "") === target);
    const retained = remainingEdges.filter((other) => sameSignature(other, sourceId, { id: handle, target, cond }));
    // A node may expose a single event entry shared by multiple stored
    // edges. Do not clear its target if another identical edge still uses it.
    if (matches.length <= retained.length) continue;
    const selected = matches[matches.length - 1];
    if (!selected) continue;
    next.splice(
      selected.index,
      1,
      ...(selected.event.editorImportedSynthetic || selected.event.editorBoundarySynthetic
        ? []
        : [
            {
              ...selected.event,
              target: null,
              cond: "",
              assignments: [],
              assign: null,
              assignLocation: "",
              assignExpr: "",
              selectedSkill: "",
              selectedPackage: "",
            },
          ]),
    );
    edits.set(sourceId, next);
  }
  if (!edits.size && !deletedIds.size) return nodes;
  return nodes.map((node) => {
    const events = edits.get(String(node.id));
    const order = node.data?.containerTransitionOrder;
    const filteredOrder = Array.isArray(order) ? order.filter((id) => !deletedIds.has(String(id))) : null;
    if (!events && (!filteredOrder || filteredOrder.length === order.length)) return node;
    return {
      ...node,
      data: {
        ...node.data,
        ...(events ? { events } : {}),
        ...(filteredOrder && filteredOrder.length !== order.length ? { containerTransitionOrder: filteredOrder } : {}),
      },
    };
  });
}
