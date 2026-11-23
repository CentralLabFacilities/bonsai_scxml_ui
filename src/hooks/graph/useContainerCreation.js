import { useCallback } from "react";
import { useDerivedGraphSnapshot } from "./useEditorGraphMaintenance.js";
import {
  COMPOUND_PADDING_X,
  COMPOUND_HEADER_HEIGHT,
  PARALLEL_HEADER_HEIGHT,
  PARALLEL_EXIT_GUTTER,
  PARALLEL_LANE_CHILD_LEFT_INSET,
  PARALLEL_LANE_CHILD_TOP_INSET,
  PARALLEL_LANE_CHILD_RIGHT_INSET,
  PARALLEL_LANE_CHILD_BOTTOM_INSET,
  PARALLEL_BOTTOM_PADDING,
  PARALLEL_NODE_GAP,
  getCompoundExitGutterWidth,
  getNodeId,
  getTransitionTargetHandleForNode,
  orderNodesParentsFirst,
  resolveNodeCollisionsAndRefit,
} from "../../utils/editorGeometry";
import { rebuildBoundaryTransitions } from "../../utils/boundaryTransitions";
import { getLogicalEdgeSourceId } from "../../utils/transitionSemantics.js";
import { cleanEventsForDeletedStates, pruneTransitionEdgesForDeletedStates } from "../../utils/transitionDeletion.js";
import { isBoundaryTransitionFragment } from "../../utils/transitionVisualOwnership.js";
import { getOverviewLayoutNodeSize } from "../../utils/layoutUtils";
import { reorderParallelLaneIds } from "../../utils/parallelLaneOrder.js";

const MIN_PARALLEL_LANE_HEIGHT = 90;

const hasOwnedNonEventConfiguration = (node) =>
  ["onEntry", "onExit", "params", "inSlots", "outSlots", "inheritedSlots"].some(
    (key) => Array.isArray(node?.data?.[key]) && node.data[key].length > 0,
  );

const hasOwnedStateConfiguration = (node) =>
  hasOwnedNonEventConfiguration(node) || (node?.data?.events || []).some((event) =>
    event && !event.editorBoundarySynthetic && !event.editorImportedSynthetic &&
    !(event.sourceNodeId && event.transitionHandleId),
  );

/**
 * The editor's ParallelLane is the visual representation of one SCXML branch.
 * A branch can already have an auto-created Compound with the SAME SCXML ID,
 * or an imported atomic skill with that ID. In these cases keeping both as
 * Compounds would serialize two states with the same identity. Reuse the
 * semantic child instead; otherwise convert the lane itself to a Compound.
 */
const scxmlNodeName = (node) => String(
  node?.data?.fullSkillName || node?.data?.scxmlStateId || node?.data?.label || node?.id || "",
).trim();

const getParallelUnwrapPlan = (nodes, parallelId) => {
  const parallel = nodes.find((node) => node.id === parallelId && node.type === "parallel");
  if (!parallel) return null;
  const lanes = nodes
    .filter((node) => node.type === "parallelLane" && node.parentId === parallelId)
    .sort((a, b) => Number(a.position?.y || 0) - Number(b.position?.y || 0));
  const promotedByLane = new Map();
  const aliases = new Map();
  for (const lane of lanes) {
    const children = nodes.filter((node) => node.parentId === lane.id &&
      !node.data?.isSkillClone && !node.data?.isStateClone && !node.data?.isSlotClone);
    // Rust flattens a single, same-named child of a ParallelLane. Keep that
    // exact state instead of materializing a duplicate ID in the output.
    const sameNamedChild = children.length === 1 &&
      scxmlNodeName(children[0]) === scxmlNodeName(lane) && children[0].type !== "parallelLane"
      ? children[0] : null;
    promotedByLane.set(lane.id, sameNamedChild || lane);
    if (sameNamedChild) aliases.set(lane.id, sameNamedChild.id);
  }
  return { parallel, lanes, promotedByLane, aliases };
};

const isSemanticTransitionEdge = (edge) =>
  !isBoundaryTransitionFragment(edge) && !edge.data?.parallelEntryEdge &&
  !edge.data?.compoundInitialEdge && !edge.data?.editorVisualProjection;

const edgeSourceIds = (edge) => {
  const sources = Array.isArray(edge.data?.boundaryOriginalSources)
    ? edge.data.boundaryOriginalSources.map((source) => source?.sourceId || source?.nodeId || source?.id)
    : [];
  return sources.length > 0 ? sources : [getLogicalEdgeSourceId(edge)];
};

/**
 * Only the Parallel itself disappears semantically; each lane continues as
 * a Compound or as its already-existing same-named SCXML child. An incoming
 * transition targeting the removed Parallel may be deleted, but a skill's
 * outgoing transition must not be mistaken for a Parallel-owned transition.
 */
export function getParallelUnwrapRestriction(nodes = [], edges = [], parallelId) {
  const plan = getParallelUnwrapPlan(nodes, parallelId);
  if (!plan) return "The parallel no longer exists.";
  const { parallel, lanes, aliases } = plan;
  if (!lanes.length) return "The parallel has no lanes to keep.";
  if (nodes.some((node) => node.parentId === parallelId && node.type !== "parallelLane")) {
    return "The parallel has a direct child outside its structural lanes.";
  }
  if (hasOwnedStateConfiguration(parallel)) {
    return "The parallel has its own entry/exit actions, configuration or event handlers.";
  }
  // A flattened lane and its one same-named child are one semantic state.
  // Do not discard any configuration attached only to the lane frame.
  if (lanes.some((lane) => aliases.has(lane.id) && hasOwnedNonEventConfiguration(lane))) {
    return "A lane has entry/exit actions or slot configuration that cannot be transferred to its existing child.";
  }
  // A direct transition FROM the Parallel is different from a transition
  // owned by a skill inside a lane. The former cannot survive removing its
  // source; refuse rather than silently deleting it. Self-targeting routes
  // are incoming to the removed Parallel and may be dropped.
  const directOutgoing = edges.some((edge) => isSemanticTransitionEdge(edge) &&
    edgeSourceIds(edge).includes(parallelId) &&
    ![edge.target, edge.data?.boundaryOriginalTarget, edge.data?.compoundOriginalTarget,
      edge.data?.parallelOriginalTarget].includes(parallelId));
  if (directOutgoing) {
    return "The parallel itself owns an outgoing transition; only incoming transitions can be removed automatically.";
  }
  return null;
}

const remapEventStateIds = (event, aliases) => {
  if (!event || !aliases.size) return event;
  const replace = (id) => aliases.get(id) || id;
  const members = Array.isArray(event.transitionMembers)
    ? event.transitionMembers.map((member) => {
        if (!member || ![member.sourceId, member.sourceNodeId, member.nodeId].some((id) => aliases.has(id))) {
          return member;
        }
        return {
          ...member,
          ...(member.sourceId != null ? { sourceId: replace(member.sourceId) } : {}),
          ...(member.sourceNodeId != null ? { sourceNodeId: replace(member.sourceNodeId) } : {}),
          ...(member.nodeId != null ? { nodeId: replace(member.nodeId) } : {}),
        };
      }) : null;
  const changed = [event.target, event.sourceNodeId].some((id) => aliases.has(id)) ||
    (event.sourceNodeIds || []).some((id) => aliases.has(id)) ||
    (members && members.some((member, index) => member !== event.transitionMembers[index]));
  if (!changed) return event;
  return {
    ...event,
    ...(event.target ? { target: replace(event.target) } : {}),
    ...(event.sourceNodeId ? { sourceNodeId: replace(event.sourceNodeId) } : {}),
    ...(Array.isArray(event.sourceNodeIds) ? {
      sourceNodeIds: event.sourceNodeIds.map(replace),
    } : {}),
    ...(members ? { transitionMembers: members } : {}),
  };
};

const remapEdgeStateIds = (edge, aliases, nodeById) => {
  if (!aliases.size) return edge;
  const replace = (id) => aliases.get(id) || id;
  const data = edge.data || {};
  const originalSources = Array.isArray(data.boundaryOriginalSources)
    ? data.boundaryOriginalSources.map((source) => {
        const oldId = source?.sourceId || source?.nodeId || source?.id;
        if (!aliases.has(oldId)) return source;
        return {
          ...source,
          ...(source.sourceId != null ? { sourceId: replace(oldId) } : {}),
          ...(source.nodeId != null ? { nodeId: replace(oldId) } : {}),
          ...(source.id != null ? { id: replace(oldId) } : {}),
        };
      })
    : null;
  const fields = ["boundaryOriginalSource", "compoundOriginalSource", "parallelOriginalSource",
    "boundaryOriginalTarget", "compoundOriginalTarget", "parallelOriginalTarget"];
  const changed = edge.source !== replace(edge.source) || edge.target !== replace(edge.target) ||
    fields.some((key) => data[key] && replace(data[key]) !== data[key]) ||
    (originalSources && originalSources.some((entry, index) => entry !== data.boundaryOriginalSources[index]));
  if (!changed) return edge;
  const nextData = { ...data };
  for (const key of fields) {
    if (nextData[key]) nextData[key] = replace(nextData[key]);
  }
  if (originalSources) nextData.boundaryOriginalSources = originalSources;
  const targetId = replace(edge.target);
  const targetHandle = targetId !== edge.target && nodeById.has(targetId)
    ? getTransitionTargetHandleForNode(nodeById.get(targetId)) : edge.targetHandle;
  return { ...edge, source: replace(edge.source), target: targetId, targetHandle, data: nextData };
};

/**
 * Replace a Parallel with its ordered lane Compounds, keeping each lane's
 * children and their positions. A lane backed by a same-named semantic child
 * is unwrapped into that child rather than creating duplicate SCXML IDs.
 * No skill transitions, guards, assignments, edge IDs or control points are
 * edited; only routes targeting the deleted Parallel are removed.
 */
export function unwrapParallelGraph(nodes, edges, parallelId) {
  if (getParallelUnwrapRestriction(nodes, edges, parallelId)) return null;
  const { parallel, lanes, promotedByLane, aliases } = getParallelUnwrapPlan(nodes, parallelId);
  const firstLane = lanes[0];
  const firstPromotedId = promotedByLane.get(firstLane.id).id;
  const parent = nodes.find((node) => node.id === parallel.parentId);
  const parentInitiallyPointsHere = parent?.data?.initialChildId === parallelId ||
    (!parent?.data?.initialChildId && Boolean(parent?.data?.initialSubState) &&
      [parallel.id, parallel.data?.fullSkillName, parallel.data?.scxmlStateId, parallel.data?.label]
        .includes(parent.data.initialSubState));
  const inheritInitial = Boolean(parallel.data?.isInitial || parentInitiallyPointsHere);
  const originX = Number(parallel.position?.x || 0);
  const originY = Number(parallel.position?.y || 0);
  const laneById = new Map(lanes.map((lane) => [lane.id, lane]));
  const promotedIds = new Set([...promotedByLane.values()].map((node) => node.id));
  const removedIds = new Set([parallelId, ...aliases.keys()]);

  const nextNodes = nodes.flatMap((node) => {
    if (removedIds.has(node.id) ||
        (node.data?.cloneOfNodeId === parallelId &&
          (node.data?.isSkillClone || node.data?.isStateClone))) return [];
    if (aliases.has(node.data?.cloneOfNodeId) &&
        (node.data?.isSkillClone || node.data?.isStateClone)) {
      return [{ ...node, data: { ...node.data, cloneOfNodeId: aliases.get(node.data.cloneOfNodeId) } }];
    }
    if (node.id === parent?.id && parentInitiallyPointsHere) {
      const initialNode = nodes.find((candidate) => candidate.id === firstPromotedId);
      return [{ ...node, data: {
        ...node.data,
        initialChildId: firstPromotedId,
        ...(node.data?.initialSubState != null ? {
          initialSubState: scxmlNodeName(initialNode),
        } : {}),
      } }];
    }
    if (!promotedIds.has(node.id)) return [node];
    const lane = node.type === "parallelLane" ? node : laneById.get(node.parentId);
    if (!lane) return [node];
    const { extent: _extent, className, ...rest } = node;
    const wasAutomaticCompound = node.type === "compound" &&
      (node.data?.autoParallelLaneCompound || className === "compound-in-lane");
    const preserveLaneFrame = node.type === "parallelLane" || wasAutomaticCompound;
    const width = preserveLaneFrame
      ? (Number(node.width || node.style?.width || lane.style?.width) || 420) : node.width;
    const height = preserveLaneFrame
      ? (Number(node.height || node.style?.height || lane.style?.height) || 140) : node.height;
    const { borderBottom: _borderBottom, ...style } = node.style || {};
    // A flattened lane and its child represent the same SCXML state. Keep
    // event descriptors attached to the lane as well as its real edges, while
    // letting the boundary rebuild regenerate synthetic exit handles.
    const laneEvents = node.id !== lane.id ? (lane.data?.events || []).filter((event) =>
      !event.editorBoundarySynthetic && !event.editorImportedSynthetic &&
      !(event.sourceNodeId && event.transitionHandleId),
    ) : [];
    const existingEvents = node.data?.events || [];
    const migratedEvents = [...existingEvents];
    for (const event of laneEvents) {
      if (!migratedEvents.some((candidate) =>
        candidate.id === event.id && candidate.target === event.target &&
        candidate.cond === event.cond &&
        JSON.stringify(candidate.assignments || []) === JSON.stringify(event.assignments || []))) {
        migratedEvents.push(event);
      }
    }
    const initialChildren = nodes.filter((child) => child.parentId === node.id);
    const validInitialId = initialChildren.some((child) => child.id === node.data?.initialChildId)
      ? node.data.initialChildId
      : initialChildren.find((child) => child.data?.isInitial)?.id || initialChildren[0]?.id || null;
    return [{
      ...rest,
      type: node.type === "parallelLane" ? "compound" : node.type,
      ...(parallel.parentId ? { parentId: parallel.parentId } : { parentId: undefined }),
      ...(className && className !== "compound-in-lane" ? { className } : {}),
      draggable: true,
      selectable: true,
      expandParent: false,
      ...(preserveLaneFrame ? { width, height } : {}),
      style: preserveLaneFrame ? { ...style, width, height } : style,
      position: {
        x: originX + Number(lane.position?.x || 0) + (node.id === lane.id ? 0 : Number(node.position?.x || 0)),
        y: originY + Number(lane.position?.y || 0) + (node.id === lane.id ? 0 : Number(node.position?.y || 0)),
      },
      data: {
        ...(node.data || {}),
        ...(node.type === "parallelLane" && !node.data?.fullSkillName
          ? { fullSkillName: scxmlNodeName(node) } : {}),
        ...(wasAutomaticCompound ? { autoParallelLaneCompound: false } : {}),
        ...(migratedEvents.length !== existingEvents.length ? { events: migratedEvents } : {}),
        ...(node.type === "parallelLane" && validInitialId ? { initialChildId: validInitialId } : {}),
        isInitial: inheritInitial && node.id === firstPromotedId,
      },
    }];
  });

  // Direct incoming transitions are allowed to disappear with the Parallel.
  // The existing deletion helpers also clear event fallback targets, so the
  // Rust exporter cannot resurrect a removed transition on the next sync.
  const parallelNames = [parallelId, parallel.data?.fullSkillName, parallel.data?.scxmlStateId,
    parallel.data?.label].filter(Boolean);
  const survivingNames = new Set(nextNodes.flatMap((node) =>
    [node.id, node.data?.fullSkillName, node.data?.scxmlStateId, node.data?.label].filter(Boolean)));
  const deletedReferences = new Set([...removedIds, ...parallelNames.filter((name) => !survivingNames.has(name))]);
  const nextWithEvents = nextNodes.map((node) => {
    const oldEvents = node.data?.events;
    if (!Array.isArray(oldEvents)) return node;
    const mappedEvents = oldEvents.map((event) => remapEventStateIds(event, aliases));
    const nextEvents = cleanEventsForDeletedStates(mappedEvents, deletedReferences);
    return oldEvents.length === nextEvents.length && oldEvents.every((event, index) => event === nextEvents[index])
      ? node : { ...node, data: { ...node.data, events: nextEvents } };
  });
  const survivingById = new Map(nextWithEvents.map((node) => [node.id, node]));
  const semanticEdges = pruneTransitionEdgesForDeletedStates(
    edges.filter(isSemanticTransitionEdge).map((edge) => remapEdgeStateIds(edge, aliases, survivingById)),
    deletedReferences,
  );
  const survivingTransitionIds = new Set(semanticEdges.map((edge) => String(edge.id)));
  const removedTransitionIds = new Set(edges.filter(isSemanticTransitionEdge)
    .filter((edge) => !survivingTransitionIds.has(String(edge.id))).map((edge) => String(edge.id)));
  const cleanedOrder = removedTransitionIds.size ? nextWithEvents.map((node) => {
    const order = node.data?.containerTransitionOrder;
    if (!Array.isArray(order) || !order.some((id) => removedTransitionIds.has(String(id)))) return node;
    return { ...node, data: { ...node.data,
      containerTransitionOrder: order.filter((id) => !removedTransitionIds.has(String(id))),
    } };
  }) : nextWithEvents;
  return rebuildBoundaryTransitions(orderNodesParentsFirst(cleanedOrder), semanticEdges);
}

const getParallelLanes = (allNodes, parallelId) =>
  (allNodes || [])
    .filter((node) => node.type === "parallelLane" && node.parentId === parallelId)
    .sort((a, b) => Number(a.position?.y || 0) - Number(b.position?.y || 0));

const makeUniqueLaneName = (requestedName, siblingNames, fallbackName) => {
  const usedNames = new Set((siblingNames || []).map((name) => String(name || "").trim()).filter(Boolean));
  const baseName = String(requestedName || "").trim() || fallbackName;

  if (!usedNames.has(baseName)) return baseName;

  let suffix = 2;
  while (usedNames.has(`${baseName}_${suffix}`)) {
    suffix += 1;
  }
  return `${baseName}_${suffix}`;
};

const reflowParallelLanes = (allNodes, parallelId, orderedLaneIds = null) => {
  const parallel = (allNodes || []).find((node) => node.id === parallelId);
  if (!parallel) return allNodes;

  let lanes = getParallelLanes(allNodes, parallelId);
  if (Array.isArray(orderedLaneIds) && orderedLaneIds.length > 0) {
    const rank = new Map(orderedLaneIds.map((laneId, index) => [laneId, index]));
    lanes = [...lanes].sort(
      (a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
    );
  }

  const parallelWidth = Number(parallel.style?.width) || 420;
  let nextY = PARALLEL_HEADER_HEIGHT;
  const laneUpdates = new Map();

  lanes.forEach((lane, index) => {
    const laneHeight = Math.max(MIN_PARALLEL_LANE_HEIGHT, Number(lane.style?.height) || 140);
    laneUpdates.set(lane.id, {
      y: nextY,
      width: parallelWidth,
      height: laneHeight,
      borderBottom: index < lanes.length - 1 ? "1.5px solid #0284c7" : "none",
    });
    nextY += laneHeight;
  });

  const parallelHeight = Math.max(PARALLEL_HEADER_HEIGHT + PARALLEL_BOTTOM_PADDING, nextY + PARALLEL_BOTTOM_PADDING);
  const laneNames = lanes.map((lane, index) => lane.data?.label || `Lane_${index + 1}`);

  return (allNodes || []).map((node) => {
    const laneUpdate = laneUpdates.get(node.id);
    if (laneUpdate) {
      return {
        ...node,
        position: {
          ...node.position,
          x: 0,
          y: laneUpdate.y,
        },
        width: laneUpdate.width,
        height: laneUpdate.height,
        expandParent: false,
        style: {
          ...(node.style || {}),
          width: laneUpdate.width,
          height: laneUpdate.height,
          borderBottom: laneUpdate.borderBottom,
        },
      };
    }

    if (node.id === parallelId) {
      return {
        ...node,
        height: parallelHeight,
        style: {
          ...(node.style || {}),
          height: parallelHeight,
        },
        data: {
          ...(node.data || {}),
          lanes: laneNames,
        },
      };
    }

    return node;
  });
};

const reorderParallelLaneSubtrees = (allNodes, parallelId, orderedLaneIds) => {
  if (!Array.isArray(orderedLaneIds) || orderedLaneIds.length === 0) {
    return allNodes;
  }

  const byParent = new Map();
  (allNodes || []).forEach((node) => {
    if (!node.parentId) return;
    if (!byParent.has(node.parentId)) byParent.set(node.parentId, []);
    byParent.get(node.parentId).push(node);
  });

  const collectPreorder = (rootId) => {
    const root = (allNodes || []).find((node) => node.id === rootId);
    if (!root) return [];
    const result = [root];
    (byParent.get(rootId) || []).forEach((child) => {
      result.push(...collectPreorder(child.id));
    });
    return result;
  };

  const laneSubtrees = orderedLaneIds.map(collectPreorder);
  const laneSubtreeIds = new Set(laneSubtrees.flat().map((node) => node.id));
  const remaining = (allNodes || []).filter((node) => !laneSubtreeIds.has(node.id));
  const parallelIndex = remaining.findIndex((node) => node.id === parallelId);
  const insertionIndex = parallelIndex >= 0 ? parallelIndex + 1 : remaining.length;

  remaining.splice(insertionIndex, 0, ...laneSubtrees.flat());
  return orderNodesParentsFirst(remaining);
};

export function projectContainerSelection(previous, nodes, isDraggingNode) {
  if (isDraggingNode) return previous;
  const groups = new Map();
  for (const node of nodes) {
    if (!node.selected || node.type === "parallelLane" || node.data?.autoParallelLaneCompound) continue;
    const key = node.parentId || null;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(node);
  }
  let next = [];
  for (const group of groups.values()) {
    if (group.length > next.length) next = group;
  }
  return next.length === previous.length && next.every((node, index) => node === previous[index]) ? previous : next;
}

export function useContainerCreation({
  nodes,
  edges,
  isDraggingNode,
  setNodes,
  updateGraph,
  setSelectedNodeId,
  setActiveTab,
  setContextMenu,
  updateNodeInternals,
  syncInsertedEditorStatesAfterCommit,
  syncWrappedContainerAfterCommit,
  syncEditorStateAfterCommit,
  requestDeleteNodes,
}) {
  // Adopt only the largest sibling group; ties retain first-seen ordering.
  const selectedNodes = useDerivedGraphSnapshot(
    [nodes, isDraggingNode],
    (previous) => projectContainerSelection(previous, nodes, isDraggingNode),
    [],
  );

  const handleAddLaneToParallel = useCallback(
    (parallelId) => {
      const newLaneId = getNodeId();
      setNodes((currentNodes) => {
        const parallelNode = currentNodes.find((node) => node.id === parallelId);
        if (!parallelNode) return currentNodes;

        const existingLanes = getParallelLanes(currentNodes, parallelId);
        const siblingNames = existingLanes.map((lane) => lane.data?.label);
        let laneNumber = 1;
        let proposedName = `Lane_${laneNumber}`;
        const existingNameSet = new Set(siblingNames.map((name) => String(name || "").trim()));
        while (existingNameSet.has(proposedName)) {
          laneNumber += 1;
          proposedName = `Lane_${laneNumber}`;
        }
        const newLaneName = proposedName;
        const containerWidth = Number(parallelNode.style?.width) || 420;

        const newLaneNode = {
          id: newLaneId,
          position: { x: 0, y: PARALLEL_HEADER_HEIGHT },
          parentId: parallelId,
          // Structural lane frames follow the parallel; parent extent would
          // prevent React Flow from shrinking around a full-width lane.
          expandParent: false,
          type: "parallelLane",
          draggable: false,
          selectable: true,
          style: {
            width: containerWidth,
            height: 170,
            borderBottom: "none",
          },
          data: {
            label: newLaneName,
            events: [],
          },
        };

        return reflowParallelLanes([...currentNodes, newLaneNode], parallelId);
      });

      if (syncEditorStateAfterCommit) {
        void syncEditorStateAfterCommit();
      } else {
        void syncInsertedEditorStatesAfterCommit?.(newLaneId);
      }
    },
    [setNodes, syncEditorStateAfterCommit, syncInsertedEditorStatesAfterCommit],
  );

  const handleRenameParallelLane = useCallback(
    (parallelId, laneId, requestedName) => {
      if (!parallelId || !laneId) return;

      setNodes((currentNodes) => {
        const lanes = getParallelLanes(currentNodes, parallelId);
        const laneIndex = lanes.findIndex((lane) => lane.id === laneId);
        if (laneIndex < 0) return currentNodes;

        const fallbackName = `Lane_${laneIndex + 1}`;
        const siblingNames = lanes.filter((lane) => lane.id !== laneId).map((lane) => lane.data?.label);
        const nextName = makeUniqueLaneName(requestedName, siblingNames, fallbackName);

        const renamed = currentNodes.map((node) =>
          node.id === laneId
            ? {
                ...node,
                data: {
                  ...(node.data || {}),
                  label: nextName,
                },
              }
            : node,
        );

        return reflowParallelLanes(renamed, parallelId);
      });

      void syncEditorStateAfterCommit?.();
    },
    [setNodes, syncEditorStateAfterCommit],
  );

  const handleMoveParallelLane = useCallback(
    (parallelId, laneId, direction) => {
      if (!parallelId || !laneId) return;

      setNodes((currentNodes) => {
        const lanes = getParallelLanes(currentNodes, parallelId);
        const currentIds = lanes.map((lane) => lane.id);
        const orderedLaneIds = reorderParallelLaneIds(currentIds, laneId, direction);
        if (orderedLaneIds === currentIds) return currentNodes;

        const reflowed = reflowParallelLanes(currentNodes, parallelId, orderedLaneIds);
        return reorderParallelLaneSubtrees(reflowed, parallelId, orderedLaneIds);
      });

      window.requestAnimationFrame(() => updateNodeInternals?.(parallelId));
      void syncEditorStateAfterCommit?.();
    },
    [setNodes, syncEditorStateAfterCommit, updateNodeInternals],
  );

  // Lane deletion goes through the same confirmation and semantic deletion
  // transaction as the canvas keyboard, context menu and trash actions.
  const handleDeleteParallelLane = useCallback(
    (parallelId, laneId) => {
      if (!parallelId || !laneId || getParallelLanes(nodes, parallelId).length <= 1) return;
      requestDeleteNodes?.([laneId]);
    },
    [nodes, requestDeleteNodes],
  );

  // Only the structural wrapper is removed; child states keep their IDs,
  // positions in the document, transition records, and nested descendants.
  // Callers must block unwrap when the compound owns its own SCXML routes.
  const handleUnwrapCompound = useCallback((compoundId) => {
    const compound = nodes.find((node) => node.id === compoundId && node.type === "compound");
    if (!compound) return false;

    updateGraph(({ nodes: liveNodes, edges: liveEdges }) => {
      const liveCompound = liveNodes.find((node) => node.id === compoundId && node.type === "compound");
      if (!liveCompound) return { nodes: liveNodes, edges: liveEdges };
      const x = Number(liveCompound.position?.x || 0);
      const y = Number(liveCompound.position?.y || 0);
      const newParentId = liveCompound.parentId;
      const directChildren = liveNodes.filter((node) => node.parentId === compoundId);
      const childInitialId = directChildren.some((node) => node.id === liveCompound.data?.initialChildId)
        ? liveCompound.data.initialChildId
        : directChildren.find((node) => node.data?.isInitial)?.id || directChildren[0]?.id || null;
      const withoutWrapper = liveNodes.flatMap((node) => {
        if (node.id === compoundId) return [];
        if (node.id === newParentId && node.data?.initialChildId === compoundId) {
          return [{ ...node, data: { ...node.data, initialChildId: liveCompound.data?.isInitial ? childInitialId : null } }];
        }
        if (node.parentId !== compoundId) return [node];
        const { extent: _extent, ...rest } = node;
        return [{
          ...rest,
          ...(newParentId ? { parentId: newParentId } : { parentId: undefined }),
          position: {
            x: Number(node.position?.x || 0) + x,
            y: Number(node.position?.y || 0) + y,
          },
          expandParent: false,
          data: {
            ...(node.data || {}),
            // The child was initial only *inside* the wrapper. It must
            // not become another root/parent initial unless the wrapper
            // itself was the initial child at the outer scope.
            isInitial: Boolean(liveCompound.data?.isInitial && node.id === childInitialId),
          },
        }];
      });
      // Only projection fragments are tied to the removed border. Real
      // transitions retain their source/target IDs and are reconstructed.
      const semanticEdges = liveEdges.filter((edge) =>
        !edge.data?.compoundInitialEdge && !edge.data?.parallelEntryEdge &&
        !edge.data?.boundaryInternalEdge && !edge.data?.compoundInternalEdge &&
        !edge.data?.parallelInternalEdge &&
        !String(edge.id || "").startsWith("edge-internal-boundary-"),
      );
      const rebuilt = rebuildBoundaryTransitions(orderNodesParentsFirst(withoutWrapper), semanticEdges);
      return { nodes: rebuilt.nodes, edges: rebuilt.edges };
    });
    void syncEditorStateAfterCommit?.();
    return true;
  }, [nodes, updateGraph, syncEditorStateAfterCommit]);

  const handleUnwrapParallel = useCallback((parallelId) => {
    if (getParallelUnwrapRestriction(nodes, edges, parallelId)) return false;
    updateGraph(({ nodes: liveNodes, edges: liveEdges }) => {
      const flattened = unwrapParallelGraph(liveNodes, liveEdges, parallelId);
      return flattened || { nodes: liveNodes, edges: liveEdges };
    });
    void syncEditorStateAfterCommit?.();
    return true;
  }, [nodes, edges, updateGraph, syncEditorStateAfterCommit]);

  const handleCreateEmptyCompound = (pos) => {
    const compoundId = getNodeId();
    const compoundName = `compound_${nodes.filter((n) => n.type === "compound").length + 1}`;

    const newNode = {
      id: compoundId,
      type: "compound",
      position: pos,
      style: { width: 320, height: 220 },
      data: {
        label: compoundName,
        fullSkillName: compoundName,
        isInitial: false,
        events: [],
      },
    };

    setNodes((nds) => resolveNodeCollisionsAndRefit([...nds, newNode], compoundId));
    setSelectedNodeId(compoundId); // <-- Details-Panel direkt öffnen
    setActiveTab("allgemein");
    setContextMenu(null);
    void syncInsertedEditorStatesAfterCommit?.(compoundId);
  };

  const handleCreateEmptyParallel = (pos) => {
    const parallelId = getNodeId();
    const parallelName = `parallel_${nodes.filter((n) => n.type === "parallel").length + 1}`;
    const laneHeight = 130;
    const headerHeight = PARALLEL_HEADER_HEIGHT;
    const containerWidth = 420;
    const containerHeight = headerHeight + 2 * laneHeight + 35;

    const parallelNode = {
      id: parallelId,
      type: "parallel",
      position: pos,
      style: { width: containerWidth, height: containerHeight },
      data: {
        label: parallelName,
        fullSkillName: parallelName,
        isInitial: false,
        lanes: ["Lane_1", "Lane_2"],
        events: [],
        onAddLane: handleAddLaneToParallel,
      },
    };

    const lane1Id = getNodeId();
    const lane2Id = getNodeId();

    const lane1 = {
      id: lane1Id,
      position: { x: 0, y: headerHeight },
      parentId: parallelId,
      expandParent: false,
      type: "parallelLane",
      draggable: false,
      style: { width: containerWidth, height: laneHeight, borderBottom: "1.5px solid #0284c7" },
      data: { label: "Lane_1", events: [] },
    };

    const lane2 = {
      id: lane2Id,
      position: { x: 0, y: headerHeight + laneHeight },
      parentId: parallelId,
      expandParent: false,
      type: "parallelLane",
      draggable: false,
      style: { width: containerWidth, height: laneHeight, borderBottom: "none" },
      data: { label: "Lane_2", events: [] },
    };

    setNodes((nds) => resolveNodeCollisionsAndRefit([...nds, parallelNode, lane1, lane2], parallelId));
    setSelectedNodeId(parallelId);
    setActiveTab("allgemein");
    setContextMenu(null);
    void syncInsertedEditorStatesAfterCommit?.([parallelId, lane1Id, lane2Id]);
  };

  const getSelectionBoundingBox = (selectedList) => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    selectedList.forEach((n) => {
      const x = n.position.x;
      const y = n.position.y;
      const { width: w, height: h } = getOverviewLayoutNodeSize(n);

      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x + w > maxX) maxX = x + w;
      if (y + h > maxY) maxY = y + h;
    });

    return { minX, minY, maxX, maxY };
  };

  const handleCreateCompoundFromSelected = () => {
    if (selectedNodes.length < 1) return;

    const selectionParentId = selectedNodes[0]?.parentId || null;
    const { minX, minY, maxX, maxY } = getSelectionBoundingBox(selectedNodes);
    const padding = COMPOUND_PADDING_X;
    const headerOffset = COMPOUND_HEADER_HEIGHT;
    const contentWidth = maxX - minX + padding * 2;
    const containerWidth = Math.max(320, contentWidth + COMPOUND_PADDING_X + getCompoundExitGutterWidth([]));
    const containerHeight = Math.max(180, maxY - minY + padding * 2 + headerOffset);
    const compoundId = getNodeId();
    const compoundName = `compound_${nodes.filter((node) => node.type === "compound").length + 1}`;
    const selectedIds = new Set(selectedNodes.map((node) => node.id));
    const selectedInitialNode = selectedNodes.find((node) => node.data?.isInitial) || selectedNodes[0] || null;
    const selectedInitialId = selectedInitialNode?.id || null;
    const selectionContainedInitial = Boolean(selectedNodes.some((node) => node.data?.isInitial));

    const compoundNode = {
      id: compoundId,
      type: "compound",
      position: {
        x: minX - padding,
        y: minY - padding - headerOffset,
      },
      ...(selectionParentId
        ? {
            parentId: selectionParentId,
            extent: "parent",
            expandParent: true,
          }
        : {}),
      style: {
        width: containerWidth,
        height: containerHeight,
      },
      data: {
        label: compoundName,
        fullSkillName: compoundName,
        isInitial: selectionContainedInitial,
        initialChildId: selectedInitialId,
        events: [],
        onEntry: [],
        onExit: [],
      },
    };

    const wrappedNodes = nodes.map((node) => {
      if (!selectedIds.has(node.id)) return node;
      return {
        ...node,
        parentId: compoundId,
        extent: "parent",
        expandParent: true,
        position: {
          x: node.position.x - (minX - padding),
          y: node.position.y - (minY - padding - headerOffset),
        },
        data: {
          ...(node.data || {}),
          isInitial: node.id === selectedInitialId,
        },
        selected: false,
      };
    });

    // Entering a container is a display concern: keep the semantic target
    // state in metadata while rendering the edge against the new boundary.
    const visuallyRoutedEdges = edges.map((edge) => {
      const semanticTarget =
        edge.data?.boundaryOriginalTarget ||
        edge.data?.compoundOriginalTarget ||
        edge.data?.parallelOriginalTarget ||
        edge.target;
      const semanticSource =
        edge.data?.boundaryOriginalSource ||
        edge.data?.compoundOriginalSource ||
        edge.data?.parallelOriginalSource ||
        edge.source;
      if (!selectedIds.has(semanticSource) && selectedIds.has(semanticTarget)) {
        // Entering the newly wrapped initial state is semantically the
        // same as entering the Compound itself. Keep that transition
        // as a real incoming Compound edge so wrapping cannot make it
        // disappear. Direct entries to non-initial children retain
        // their child target in editor-only metadata.
        if (semanticTarget === selectedInitialId) {
          const data = { ...(edge.data || {}) };
          delete data.boundaryOriginalTarget;
          delete data.compoundOriginalTarget;
          delete data.parallelOriginalTarget;
          return {
            ...edge,
            target: compoundId,
            targetHandle: "transition-target",
            data,
          };
        }

        return {
          ...edge,
          target: compoundId,
          targetHandle: "transition-target",
          data: {
            ...(edge.data || {}),
            boundaryOriginalTarget: semanticTarget,
            compoundOriginalTarget: semanticTarget,
          },
        };
      }
      return edge;
    });

    const normalizedGraph = rebuildBoundaryTransitions(
      orderNodesParentsFirst([compoundNode, ...wrappedNodes]),
      visuallyRoutedEdges,
    );
    updateGraph(() => ({ nodes: normalizedGraph.nodes, edges: normalizedGraph.edges }));

    requestAnimationFrame(() => updateNodeInternals(compoundId));
    setSelectedNodeId(compoundId);
    setActiveTab("allgemein");
    void syncWrappedContainerAfterCommit?.(compoundId);
  };

  const handleCreateParallelFromSelected = () => {
    if (selectedNodes.length < 1) return;

    const selectionParentId = selectedNodes[0]?.parentId || null;
    const selectedIds = new Set(selectedNodes.map((node) => node.id));
    const internalEdges = edges.filter((edge) => selectedIds.has(edge.source) && selectedIds.has(edge.target));

    const visited = new Set();
    const groups = [];
    selectedNodes.forEach((startNode) => {
      if (visited.has(startNode.id)) return;
      const currentGroup = [];
      const queue = [startNode.id];
      visited.add(startNode.id);

      while (queue.length > 0) {
        const currentId = queue.shift();
        const node = selectedNodes.find((candidate) => candidate.id === currentId);
        if (node) currentGroup.push(node);

        internalEdges.forEach((edge) => {
          let neighborId = null;
          if (edge.source === currentId && !visited.has(edge.target)) {
            neighborId = edge.target;
          } else if (edge.target === currentId && !visited.has(edge.source)) {
            neighborId = edge.source;
          }
          if (neighborId && selectedIds.has(neighborId)) {
            visited.add(neighborId);
            queue.push(neighborId);
          }
        });
      }
      groups.push(currentGroup);
    });

    const getNodeWidth = (node) => getOverviewLayoutNodeSize(node).width;
    const getNodeHeight = (node) => getOverviewLayoutNodeSize(node).height;
    const headerHeight = PARALLEL_HEADER_HEIGHT;
    const buttonReserve = PARALLEL_BOTTOM_PADDING;
    const laneHeights = [];
    const groupWidths = [];

    groups.forEach((group) => {
      let maxHeight = 70;
      let totalWidth = 0;
      group.forEach((node) => {
        maxHeight = Math.max(maxHeight, getNodeHeight(node));
        totalWidth += getNodeWidth(node);
      });
      laneHeights.push(
        Math.max(
          group.length > 1 ? 190 : 150,
          maxHeight + PARALLEL_LANE_CHILD_TOP_INSET + PARALLEL_LANE_CHILD_BOTTOM_INSET,
        ),
      );
      groupWidths.push(
        PARALLEL_LANE_CHILD_LEFT_INSET +
          totalWidth +
          Math.max(0, group.length - 1) * PARALLEL_NODE_GAP +
          PARALLEL_LANE_CHILD_RIGHT_INSET +
          PARALLEL_EXIT_GUTTER,
      );
    });

    const containerWidth = Math.max(480, ...groupWidths);
    const containerHeight = headerHeight + laneHeights.reduce((sum, height) => sum + height, 0) + buttonReserve;
    const { minX, minY, maxX } = getSelectionBoundingBox(selectedNodes);
    const parallelId = getNodeId();
    const parallelName = `parallel_${nodes.filter((node) => node.type === "parallel").length + 1}`;
    const branchNames = groups.map((group, index) =>
      group.length > 1 ? `Group_${index + 1}` : group[0]?.data?.label || `Lane_${index + 1}`,
    );

    const parallelNode = {
      id: parallelId,
      type: "parallel",
      position: {
        x: minX - 30,
        y: minY - 30 - headerHeight,
      },
      ...(selectionParentId
        ? {
            parentId: selectionParentId,
            extent: "parent",
            expandParent: true,
          }
        : {}),
      style: { width: containerWidth, height: containerHeight },
      data: {
        label: parallelName,
        fullSkillName: parallelName,
        lanes: branchNames,
        events: [],
        onAddLane: handleAddLaneToParallel,
        onEntry: [],
        onExit: [],
      },
    };

    const horizontalGrowth = Math.max(0, parallelNode.position.x + containerWidth - maxX);
    const shiftX = horizontalGrowth > 0 ? horizontalGrowth + 50 : 0;
    const newLanes = [];
    const movedNodes = [];
    let currentLaneY = headerHeight;

    groups.forEach((group, index) => {
      const laneId = getNodeId();
      const laneHeight = laneHeights[index];
      newLanes.push({
        id: laneId,
        position: { x: 0, y: currentLaneY },
        parentId: parallelId,
        // Structural lane frames follow the parallel; parent extent would
        // prevent React Flow from shrinking around a full-width lane.
        expandParent: false,
        type: "parallelLane",
        draggable: false,
        selectable: true,
        style: {
          width: containerWidth,
          height: laneHeight,
          borderBottom: index < groups.length - 1 ? "1.5px solid #0284c7" : "none",
        },
        data: { label: branchNames[index], events: [] },
      });

      let currentX = PARALLEL_LANE_CHILD_LEFT_INSET;
      group.forEach((node) => {
        movedNodes.push({
          ...node,
          parentId: laneId,
          extent: "parent",
          expandParent: true,
          position: {
            x: currentX,
            y: PARALLEL_LANE_CHILD_TOP_INSET,
          },
          selected: false,
        });
        currentX += getNodeWidth(node) + PARALLEL_NODE_GAP;
      });
      currentLaneY += laneHeight;
    });

    let insertIndex = nodes.findIndex((node) => selectedIds.has(node.id));
    if (insertIndex < 0) insertIndex = 0;
    const remainingNodes = nodes
      .filter((node) => !selectedIds.has(node.id))
      .map((node) => {
        if ((node.parentId || null) !== selectionParentId) return node;
        const nodeX = Number(node.position?.x) || 0;
        if (shiftX > 0 && nodeX >= maxX) {
          return {
            ...node,
            position: { ...node.position, x: nodeX + shiftX },
          };
        }
        return node;
      });
    remainingNodes.splice(insertIndex, 0, parallelNode);

    const visuallyRoutedEdges = edges.map((edge) => {
      const semanticTarget =
        edge.data?.boundaryOriginalTarget ||
        edge.data?.compoundOriginalTarget ||
        edge.data?.parallelOriginalTarget ||
        edge.target;
      const semanticSource =
        edge.data?.boundaryOriginalSource ||
        edge.data?.compoundOriginalSource ||
        edge.data?.parallelOriginalSource ||
        edge.source;
      if (!selectedIds.has(semanticSource) && selectedIds.has(semanticTarget)) {
        return {
          ...edge,
          target: parallelId,
          targetHandle: "target",
          data: {
            ...(edge.data || {}),
            boundaryOriginalTarget: semanticTarget,
            parallelOriginalTarget: semanticTarget,
          },
        };
      }
      return edge;
    });

    const normalizedGraph = rebuildBoundaryTransitions(
      [...remainingNodes, ...newLanes, ...movedNodes],
      visuallyRoutedEdges,
    );
    updateGraph(() => ({ nodes: normalizedGraph.nodes, edges: normalizedGraph.edges }));
    setSelectedNodeId(parallelId);
    setActiveTab("allgemein");
    void syncWrappedContainerAfterCommit?.(parallelId);
  };

  return {
    selectedNodes,
    handleCreateEmptyCompound,
    handleAddLaneToParallel,
    handleRenameParallelLane,
    handleMoveParallelLane,
    handleDeleteParallelLane,
    handleUnwrapCompound,
    handleUnwrapParallel,
    handleCreateEmptyParallel,
    handleCreateCompoundFromSelected,
    handleCreateParallelFromSelected,
  };
}
