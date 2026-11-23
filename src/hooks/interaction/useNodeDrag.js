import { useCallback, useEffect, useRef, useState } from "react";
import { resolveCollisionScope } from "../../utils/nodeCollisions";
import { rebuildBoundaryTransitions } from "../../utils/boundaryTransitions";
import {
  pruneTransitionEdgesForDeletedStates,
  pruneIncomingTransitionsForReparent,
} from "../../utils/transitionDeletion.js";
import {
  createEditorNodeIndex,
  reparentEditorNodeKeepingPosition,
  reconcileReparentedCompoundInitials,
} from "../../utils/editorGraph";
import {
  findParallelLaneSkillConflicts,
  describeParallelLaneSkillConflict,
} from "../../utils/parallelLaneSkillValidation.js";
import {
  NODE_COLLISION_OPTIONS,
  fitCompoundAndAncestorCompounds,
  getNodeSize,
  growParallelToLaneContents,
  isAutoParallelLaneCompound,
  findDropContainerAtPoint,
  growContainerForDraggedChild,
  shouldKeepDragInContainerNearBorder,
  orderNodesParentsFirst,
} from "../../utils/editorGeometry";

// A moved skill loses its own cross-lane routes, while unrelated sources
// of a legacy shared exit survive. Node deletion uses the same pruning rule.
const disconnectCrossLaneTransitions = (edges, stateId) =>
  pruneTransitionEdgesForDeletedStates(edges, new Set([stateId]));

export function useNodeDrag({
  updateGraph,
  activeMode,
  setNodes,
  setSelectedNodeId,
  setHoveredEditorEdgeId,
  screenToFlowPosition,
  getNodes,
  flushPendingNodeChanges,
  syncStatePosition,
  syncStateEditorPositions,
  syncSlotsAfterCommit,
  syncEditorStateAfterCommit,
  requestDeleteNodes,
  onParallelSkillConflict,
}) {
  const [parallelDropTargetId, setParallelDropTargetId] = useState(null);
  const [compoundDropTargetId, setCompoundDropTargetId] = useState(null);
  const [isDraggingNode, setIsDraggingNode] = useState(false);
  const [draggingNodeId, setDraggingNodeId] = useState(null);
  const [isOverTrash, setIsOverTrash] = useState(false);

  const dragFrameRef = useRef(null);
  const pendingNodeDragRef = useRef(null);

  useEffect(
    () => () => {
      if (dragFrameRef.current !== null) {
        cancelAnimationFrame(dragFrameRef.current);
        dragFrameRef.current = null;
      }
    },
    [],
  );

  const dragContainerIndexRef = useRef({
    lanes: [],
    compounds: [],
    allTargets: [],
    compoundTargets: [],
    byId: new Map(),
  });
  const dragTrashBoundsRef = useRef(null);
  const dragOriginParentIdRef = useRef(null);
  const dragOriginNodeRef = useRef(null);
  const dragOriginNodesRef = useRef(new Map());

  const buildDragContainerIndex = useCallback((currentNodes) => {
    const graphIndex = createEditorNodeIndex(currentNodes);

    const toBounds = (node) => {
      const absolute = graphIndex.getAbsolutePosition(node);
      const size =
        node.type === "parallelLane"
          ? {
              width: Number(node.style?.width) || 420,
              height: Number(node.style?.height) || 110,
            }
          : getNodeSize(node);
      const ancestorIds = graphIndex.getAncestorIds(node);

      return {
        id: node.id,
        type: node.type,
        x: absolute.x,
        y: absolute.y,
        width: size.width,
        height: size.height,
        depth: ancestorIds.size,
        ancestorIds,
      };
    };

    const lanes = [];
    const compounds = [];

    currentNodes.forEach((node) => {
      if (node.type === "parallelLane") {
        lanes.push(toBounds(node));
      } else if (node.type === "compound" && !isAutoParallelLaneCompound(node)) {
        compounds.push(toBounds(node));
      }
    });

    compounds.sort((a, b) => b.depth - a.depth);
    lanes.sort((a, b) => b.depth - a.depth);

    // Candidate ordering is static for the duration of a drag. Build it
    // once instead of allocating/filtering/sorting all containers on each
    // pointer frame. Deepest containers come first so the first hit is the
    // correct nested drop target.
    const allTargets = [...compounds, ...lanes].sort((a, b) => b.depth - a.depth);
    const byId = new Map([...compounds, ...lanes].map((entry) => [entry.id, entry]));

    return {
      lanes,
      compounds,
      allTargets,
      compoundTargets: compounds,
      byId,
    };
  }, []);

  const handleNodeDragStart = useCallback(
    (event, node, draggedNodes = []) => {
      if (dragFrameRef.current !== null) {
        cancelAnimationFrame(dragFrameRef.current);
        dragFrameRef.current = null;
      }
      pendingNodeDragRef.current = null;

      // Container bounds are static for the duration of a drag. Build the
      // hit-test index once here instead of deriving signatures from the
      // full nodes array on every pointer-driven position update.
      const currentNodes = getNodes();
      const draggedIds = new Set([node.id, ...(draggedNodes || []).map((candidate) => candidate.id)]);
      dragOriginNodesRef.current = new Map(currentNodes
        .filter((candidate) => draggedIds.has(candidate.id))
        .map((candidate) => [candidate.id, {
          parentId: candidate.parentId,
          position: { ...candidate.position },
          extent: candidate.extent,
          expandParent: candidate.expandParent,
        }]));
      dragContainerIndexRef.current = buildDragContainerIndex(currentNodes);

      // DOM hit-testing (elementFromPoint) can force browser style/layout
      // work. The trash zone does not move during a node drag, so snapshot
      // its viewport bounds once and use a numeric point-in-rect test later.
      const trashElement = document.querySelector(".trash-bin-dropzone");
      const trashRect = trashElement?.getBoundingClientRect?.();
      dragTrashBoundsRef.current = trashRect
        ? {
            left: trashRect.left,
            right: trashRect.right,
            top: trashRect.top,
            bottom: trashRect.bottom,
          }
        : null;

      dragOriginParentIdRef.current = node.parentId || null;
      dragOriginNodeRef.current = {
        id: node.id,
        parentId: node.parentId,
        position: { ...node.position },
        extent: node.extent,
        expandParent: node.expandParent,
      };
      setDraggingNodeId(node.id);
      setIsDraggingNode(true);
      setHoveredEditorEdgeId(null);

      // Nodes innerhalb einer Lane dürfen vorübergehend den
      // bisherigen Parent verlassen.
      if (node.parentId && node.type !== "parallelLane") {
        setNodes((allNodes) =>
          allNodes.map((candidate) =>
            draggedIds.has(candidate.id) && candidate.parentId
              ? {
                  ...candidate,
                  extent: undefined,
                  // React Flow's expandParent would otherwise resize
                  // the container live while this child is dragged.
                  expandParent: undefined,
                }
              : candidate,
          ),
        );
      }
    },
    [buildDragContainerIndex, getNodes, setNodes, setHoveredEditorEdgeId],
  );

  const processPendingNodeDrag = useCallback(() => {
    dragFrameRef.current = null;
    const pending = pendingNodeDragRef.current;
    if (!pending) return;

    const { clientX, clientY, flowX, flowY, nodeId, nodeType, isEditorClone } = pending;
    const trashBounds = dragTrashBoundsRef.current;
    const isOverTrash = Boolean(
      trashBounds &&
      clientX >= trashBounds.left &&
      clientX <= trashBounds.right &&
      clientY >= trashBounds.top &&
      clientY <= trashBounds.bottom,
    );

    setIsOverTrash(isOverTrash);

    // Parallel-lane helper nodes are layout-only. Editor references keep
    // the semantic scope of their original state, so generic container
    // drop highlighting does not apply to them.
    if (isOverTrash || nodeType === "parallelLane" || isEditorClone) {
      setParallelDropTargetId(null);
      setCompoundDropTargetId(null);
      return;
    }

    const containsPointer = (entry) =>
      flowX >= entry.x && flowX <= entry.x + entry.width && flowY >= entry.y && flowY <= entry.y + entry.height;
    const canUseTarget = (entry) => entry.id !== nodeId && !entry.ancestorIds.has(nodeId);

    const dragContainerIndex = dragContainerIndexRef.current;
    const candidates = nodeType === "parallel" ? dragContainerIndex.compoundTargets : dragContainerIndex.allTargets;
    let hoveredContainer = null;
    for (let index = 0; index < candidates.length; index += 1) {
      const entry = candidates[index];
      if (canUseTarget(entry) && containsPointer(entry)) {
        hoveredContainer = entry;
        break;
      }
    }

    let hoveredLane = hoveredContainer?.type === "parallelLane" ? hoveredContainer : null;
    let effectiveCompound = hoveredContainer?.type === "compound" ? hoveredContainer : null;

    setCompoundDropTargetId(effectiveCompound?.id || null);
    setParallelDropTargetId(hoveredLane?.id || null);
  }, []);

  const handleNodeDrag = useCallback(
    (event, draggedNode) => {
      // Convert coordinates once per pointer event. The previous path did
      // this here for sticky-container clamping and again in the RAF drop
      // target pass.
      const pointerPosition = screenToFlowPosition({
        x: event.clientX,
        y: event.clientY,
      });

      pendingNodeDragRef.current = {
        clientX: event.clientX,
        clientY: event.clientY,
        flowX: pointerPosition.x,
        flowY: pointerPosition.y,
        nodeId: draggedNode.id,
        nodeType: draggedNode.type,
        isEditorClone: Boolean(draggedNode.data?.isSkillClone || draggedNode.data?.isStateClone),
      };

      if (dragFrameRef.current === null) {
        dragFrameRef.current = requestAnimationFrame(processPendingNodeDrag);
      }
    },
    [processPendingNodeDrag, screenToFlowPosition],
  );

  const handleNodeDragStop = useCallback(
    (event, node, draggedNodes = []) => {
      flushPendingNodeChanges?.();
      if (dragFrameRef.current !== null) {
        cancelAnimationFrame(dragFrameRef.current);
        dragFrameRef.current = null;
      }
      pendingNodeDragRef.current = null;
      const dragOriginParentId = dragOriginParentIdRef.current;
      const dragOriginNode = dragOriginNodeRef.current;
      const dragOriginNodes = dragOriginNodesRef.current;
      dragOriginNodesRef.current = new Map();
      let needsStructuralSync = false;
      dragContainerIndexRef.current = {
        lanes: [],
        compounds: [],
        allTargets: [],
        compoundTargets: [],
        byId: new Map(),
      };
      dragTrashBoundsRef.current = null;
      dragOriginParentIdRef.current = null;
      dragOriginNodeRef.current = null;

      const element = document.elementFromPoint(event.clientX, event.clientY);

      if (element?.closest(".trash-bin-dropzone")) {
        // Trash is only another deletion gesture. The shared React Flow
        // deletion pipeline handles descendants, visual references, event
        // cleanup, slot bindings, parallel lanes, and Rust synchronization.
        // Keeping this path here caused divergent cleanup and stale SCXML.
        requestDeleteNodes?.([...new Set([node.id, ...(draggedNodes || []).map((candidate) => candidate.id)])]);
        setDraggingNodeId(null);
        setIsDraggingNode(false);
        setIsOverTrash(false);
        setParallelDropTargetId(null);
        setCompoundDropTargetId(null);
        return;
      }

      // Parallel-lane helper nodes themselves are not draggable between
      // containers. Compound and parallel states are intentionally allowed.
      if (node.type === "parallelLane") {
        setDraggingNodeId(null);
        setIsDraggingNode(false);
        setIsOverTrash(false);
        setParallelDropTargetId(null);
        setCompoundDropTargetId(null);
        return;
      }

      // Editor references are visual aliases only. Their semantic scope is
      // the scope of the original state. Keep/snap the reference into that
      // same parent instead of forcing it to the top level. This is important
      // for references to states in later Parallel lanes and also matches the
      // way reference metadata is reconstructed on SCXML import.
      if (node.data?.isSkillClone || node.data?.isStateClone) {
        const referenceSourceId = String(node.data?.cloneOfNodeId || "").trim();
        setNodes((currentNodes) => {
          const graphIndex = createEditorNodeIndex(currentNodes);
          const liveNode = graphIndex.byId.get(node.id);
          const sourceNode = liveNode?.data?.cloneOfNodeId ? graphIndex.byId.get(liveNode.data.cloneOfNodeId) : null;

          if (!liveNode) return currentNodes;

          const sourceParent = sourceNode?.parentId ? graphIndex.byId.get(sourceNode.parentId) : null;
          const relocated = reparentEditorNodeKeepingPosition(liveNode, sourceParent?.id || null, graphIndex, {
            extent: sourceParent ? "parent" : undefined,
            expandParent: sourceParent ? true : undefined,
          });
          if (!relocated) return currentNodes;
          let nextNodes = currentNodes.map((candidate) => candidate.id === liveNode.id ? relocated : candidate);

          if (sourceParent?.type === "compound") {
            nextNodes = fitCompoundAndAncestorCompounds(nextNodes, sourceParent.id);
          } else if (sourceParent?.type === "parallelLane" && sourceParent.parentId) {
            nextNodes = growParallelToLaneContents(nextNodes, sourceParent.parentId);
          }

          return nextNodes;
        });

        if (referenceSourceId) {
          void syncStateEditorPositions?.(referenceSourceId);
        }
        setDraggingNodeId(null);
        setIsDraggingNode(false);
        setIsOverTrash(false);
        setParallelDropTargetId(null);
        setCompoundDropTargetId(null);
        return;
      }

      const dropPoint = screenToFlowPosition({
        x: event.clientX,
        y: event.clientY,
      });

      // Slot nodes are editor-only visual objects, not Rust workflow states.
      // The old path called syncStatePosition for slots, which cannot find
      // them and falls back to a costly full-workflow replacement.
      if (node.type !== "slot") updateGraph(({ nodes: currentNodes, edges: currentEdges }) => {
        const graphIndex = createEditorNodeIndex(currentNodes);
        const draggedNode = graphIndex.byId.get(node.id);

        if (!draggedNode) {
          return null;
        }

        // Evaluate only once at drop, never during pointer movement.
        // Reject moves of an entire compound/parallel subtree as well as
        // individual skills into another region of the same parallel.
        const movedSkillIds = new Set([draggedNode.id, ...(draggedNodes || []).map((candidate) => candidate.id)]);
        currentNodes.forEach((candidate) => {
          if ([...graphIndex.getAncestorIds(candidate)].some((id) => movedSkillIds.has(id))) {
            movedSkillIds.add(candidate.id);
          }
        });
        const finishReparent = (nextNodes, nextEdges) => {
          const conflict = findParallelLaneSkillConflicts(nextNodes, {
            focusNodeIds: movedSkillIds,
          })[0];
          if (!conflict) return { nodes: nextNodes, edges: nextEdges };
          onParallelSkillConflict?.(describeParallelLaneSkillConflict(conflict));
          // React Flow has already rendered the pointer-position update.
          // Restore the exact original hierarchy and position, and do not
          // disconnect transitions or send an invalid lane move to Rust.
          return {
            nodes: currentNodes.map((candidate) => {
              const origin = dragOriginNodes.get(candidate.id) ||
                (candidate.id === dragOriginNode?.id ? dragOriginNode : null);
              return origin ? { ...candidate,
                parentId: origin.parentId, position: origin.position,
                extent: origin.extent, expandParent: origin.expandParent,
              } : candidate;
            }),
            edges: currentEdges,
          };
        };

        const draggedParent = draggedNode.parentId ? graphIndex.byId.get(draggedNode.parentId) : null;
        const sourceCompound = draggedParent?.type === "compound" ? draggedParent : null;

        const hoveredContainer = findDropContainerAtPoint(dropPoint, currentNodes, {
          excludeNodeId: draggedNode.id,
          allowParallelLanes: draggedNode.type !== "parallel",
          graphIndex,
        });

        // A skill can protrude over its current container border while
        // the pointer is only a few pixels outside it. Retain the old
        // membership and grow the container instead of accidentally
        // dropping the skill into the root or adjacent parallel lane.
        // Deliberate drops farther outside still reparent as before.
        const originDropParent = isAutoParallelLaneCompound(draggedParent)
          ? graphIndex.byId.get(draggedParent.parentId)
          : draggedParent;
        const nestedHoverInsideOrigin =
          hoveredContainer && originDropParent && graphIndex.getAncestorIds(hoveredContainer).has(originDropParent.id);
        const targetContainer =
          !nestedHoverInsideOrigin &&
          shouldKeepDragInContainerNearBorder(draggedNode, originDropParent, dropPoint, currentNodes, graphIndex)
            ? originDropParent
            : hoveredContainer;

        const targetCompoundCandidate = targetContainer?.type === "compound" ? targetContainer : null;
        let targetCompound = targetCompoundCandidate;
        let targetLaneAtDrop = targetContainer?.type === "parallelLane" ? targetContainer : null;

        // A lane with several semantic states may own an editor-managed
        // Compound wrapper. The lane is the conceptual hit target, but its
        // wrapper is the actual semantic parent for inserted/moved states.
        if (targetLaneAtDrop) {
          const laneWrapper = graphIndex
            .getChildren(targetLaneAtDrop.id)
            .find((candidate) => isAutoParallelLaneCompound(candidate));

          if (laneWrapper) {
            targetCompound = laneWrapper;
            targetLaneAtDrop = null;
          }
        }

        // The shared drop resolver already chooses the deepest real
        // user-facing container; automatic lane wrappers are mapped above.

        // A React Flow multi-node drag moves all selected nodes visually.
        // Commit their new parentage together rather than reparenting only
        // the primary node and fitting against one child's footprint.
        const draggedIds = new Set((draggedNodes || []).map((candidate) => candidate.id));
        draggedIds.add(draggedNode.id);
        const movedRoots = [...draggedIds]
          .map((id) => graphIndex.byId.get(id))
          .filter((candidate) => candidate && candidate.type !== "parallelLane" &&
            candidate.type !== "slot" && !candidate.data?.isStateClone && !candidate.data?.isSkillClone &&
            ![...graphIndex.getAncestorIds(candidate)].some((id) => draggedIds.has(id)));
        if (movedRoots.length > 1) {
          const nextParentId = targetCompound?.id || targetLaneAtDrop?.id || null;
          if (nextParentId && movedRoots.some((candidate) =>
            candidate.id === nextParentId || graphIndex.getAncestorIds(graphIndex.byId.get(nextParentId)).has(candidate.id))) {
            return finishReparent(currentNodes, currentEdges);
          }
          const replacements = new Map();
          for (const candidate of movedRoots) {
            const relocated = reparentEditorNodeKeepingPosition(candidate, nextParentId, graphIndex, {
              extent: undefined,
              expandParent: undefined,
            });
            if (!relocated) return null;
            replacements.set(candidate.id, relocated);
          }
          let nextNodes = currentNodes.map((candidate) => replacements.get(candidate.id) || candidate);
          const formerCompoundIds = new Set(movedRoots.map((candidate) => candidate.parentId)
            .filter((id) => graphIndex.byId.get(id)?.type === "compound"));
          for (const parentId of formerCompoundIds) {
            nextNodes = fitCompoundAndAncestorCompounds(nextNodes, parentId);
          }
          // A selection can extend outside the destination's left/top edge.
          // Grow/rebase for every selected child before the shared final fit;
          // absolute positions stay fixed throughout.
          if (nextParentId) {
            for (const candidate of movedRoots) {
              nextNodes = growContainerForDraggedChild(nextNodes, candidate.id);
            }
          }
          if (targetCompound) {
            nextNodes = fitCompoundAndAncestorCompounds(nextNodes, targetCompound.id);
          }
          nextNodes = reconcileReparentedCompoundInitials(nextNodes, [
            ...movedRoots.map((candidate) => candidate.parentId), nextParentId,
          ]);
          const affectedLaneIds = new Set();
          for (const candidate of movedRoots) {
            const originalLane = graphIndex.findAncestor(candidate, (parent) => parent.type === "parallelLane");
            if (originalLane) affectedLaneIds.add(originalLane.id);
          }
          const newIndex = createEditorNodeIndex(nextNodes);
          for (const candidate of movedRoots) {
            const updated = newIndex.byId.get(candidate.id);
            const lane = updated && newIndex.findAncestor(updated, (parent) => parent.type === "parallelLane");
            if (lane) affectedLaneIds.add(lane.id);
          }
          for (const laneId of affectedLaneIds) {
            const lane = newIndex.byId.get(laneId);
            if (lane?.parentId) nextNodes = growParallelToLaneContents(nextNodes, lane.parentId);
          }
          let nextEdges = currentEdges;
          for (const candidate of movedRoots) {
            const originalLane = graphIndex.findAncestor(candidate, (parent) => parent.type === "parallelLane");
            const updatedIndex = createEditorNodeIndex(nextNodes);
            const updated = updatedIndex.byId.get(candidate.id);
            const currentLane = updated && updatedIndex.findAncestor(updated, (parent) => parent.type === "parallelLane");
            if (originalLane && currentLane && originalLane.id !== currentLane.id) {
              nextEdges = disconnectCrossLaneTransitions(nextEdges, candidate.id);
            }
          }
          const changedRoots = movedRoots.filter((candidate) =>
            candidate.parentId !== nextParentId).map((candidate) => candidate.id);
          if (changedRoots.length) {
            const pruned = pruneIncomingTransitionsForReparent(nextNodes, nextEdges, changedRoots);
            nextNodes = pruned.nodes;
            nextEdges = pruned.edges;
          }
          const rebuilt = rebuildBoundaryTransitions(orderNodesParentsFirst(nextNodes), nextEdges);
          needsStructuralSync = true;
          return finishReparent(rebuilt.nodes, rebuilt.edges);
        }

        // Keep manual positioning authoritative (no collision packing),
        // but grow the containing tree when this child's new footprint
        // reaches across its border. This also works for nested compounds.
        if (sourceCompound?.id === targetCompound?.id && sourceCompound) {
          const unrestricted = currentNodes.map((candidate) =>
            candidate.id === draggedNode.id ? { ...candidate, extent: undefined, expandParent: undefined } : candidate,
          );
          return { nodes: growContainerForDraggedChild(unrestricted, draggedNode.id) };
        }

        if ((sourceCompound || targetCompound) && (targetCompound || !targetLaneAtDrop)) {
          // Reparent in one graph publication. The source and destination
          // positions are resolved against the same pre-mutation hierarchy.
          const relocated = reparentEditorNodeKeepingPosition(draggedNode, targetCompound?.id || null, graphIndex, {
            extent: undefined,
            ...(targetCompound ? { expandParent: undefined } : {}),
          });
          if (!relocated) return null;
          let next = currentNodes.map((candidate) => candidate.id === draggedNode.id ? relocated : candidate);

          // Reparenting preserves the dragged node's coordinates. Only
          // grow affected containers; collision auto-layout is reserved
          // for insertion, never a manual drag.
          if (sourceCompound?.id) {
            next = fitCompoundAndAncestorCompounds(next, sourceCompound.id);
          }
          if (targetCompound?.id) {
            next = fitCompoundAndAncestorCompounds(next, targetCompound.id);
          }

          next = reconcileReparentedCompoundInitials(next, [draggedNode.parentId, targetCompound?.id]);

          // Boundary helpers are a visual projection of the semantic
          // transition source/target plus the current containment tree.
          // Rebuild them once from the canonical logical-source metadata
          // instead of manually unwrapping/rewrapping Compound exits here.
          const oldLane = graphIndex.findAncestor(draggedNode, (candidate) => candidate.type === "parallelLane");
          const newLane = targetCompound
            ? graphIndex.findAncestor(targetCompound, (candidate) => candidate.type === "parallelLane")
            : null;
          const crossesLanes = Boolean(oldLane && newLane && oldLane.id !== newLane.id);
          const nextEdges = crossesLanes ? disconnectCrossLaneTransitions(currentEdges, draggedNode.id) : currentEdges;
          const pruned = draggedNode.parentId !== (targetCompound?.id || null)
            ? pruneIncomingTransitionsForReparent(next, nextEdges, [draggedNode.id])
            : { nodes: next, edges: nextEdges, removedCount: 0 };
          if (pruned.removedCount) needsStructuralSync = true;
          const rebuilt = rebuildBoundaryTransitions(orderNodesParentsFirst(pruned.nodes), pruned.edges);
          return finishReparent(rebuilt.nodes, rebuilt.edges);
        }

        const sourceLane = graphIndex.findAncestor(draggedNode, (candidate) => candidate.type === "parallelLane");

        let targetLane = targetLaneAtDrop;

        if (targetLane && sourceLane?.id === targetLane.id && draggedNode.parentId === targetLane.id) {
          // Preserve the exact dropped position and reflow the lane
          // frames only when the child requires more room.
          const unrestricted = currentNodes.map((candidate) =>
            candidate.id === draggedNode.id ? { ...candidate, extent: undefined, expandParent: undefined } : candidate,
          );
          return { nodes: growContainerForDraggedChild(unrestricted, draggedNode.id) };
        }

        const targetParallel = targetLane ? graphIndex.byId.get(targetLane.parentId) : null;

        let nextNodes = currentNodes.filter((candidate) => candidate.id !== draggedNode.id);

        const normalizeLane = (lane) => {
          if (!lane) return;
          const parallel = graphIndex.byId.get(lane.parentId);
          if (parallel) nextNodes = growParallelToLaneContents(nextNodes, parallel.id);
        };

        if (targetLane) {
          const relocated = reparentEditorNodeKeepingPosition(draggedNode, targetLane.id, graphIndex, {
            extent: undefined,
            expandParent: undefined,
            selected: false,
          });
          if (!relocated) return null;
          nextNodes.push(relocated);
        } else if (sourceLane) {
          const relocated = reparentEditorNodeKeepingPosition(draggedNode, null, graphIndex, {
            extent: undefined,
            selected: false,
          });
          if (!relocated) return null;
          nextNodes.push(relocated);
        } else {
          nextNodes.push({ ...draggedNode, extent: undefined });
        }

        if (sourceCompound?.id) {
          nextNodes = fitCompoundAndAncestorCompounds(nextNodes, sourceCompound.id);
          nextNodes = reconcileReparentedCompoundInitials(nextNodes, [sourceCompound.id]);
        }
        normalizeLane(sourceLane);

        // A new lane membership must not horizontally pack the node.
        // Grow the lane to fit the precise dropped coordinates instead.
        if (targetLane && targetLane.id !== sourceLane?.id) {
          normalizeLane(targetLane);
        }

        let nextEdges = currentEdges;
        const crossesParallelLanes = Boolean(sourceLane && targetLane && sourceLane.id !== targetLane.id);

        if (crossesParallelLanes) {
          // Parallel lanes are independent regions. Carrying an
          // incoming/outgoing transition to another lane changes its
          // semantics, so the move deliberately disconnects the state.
          // Rust applies the same rule transactionally; doing it here as
          // well keeps the optimistic editor graph in sync immediately.
          nextEdges = disconnectCrossLaneTransitions(nextEdges, draggedNode.id);
        }

        if (sourceLane && !crossesParallelLanes) {
          // Outgoing lane exits are reconstructed below from logical
          // boundary provenance. Only incoming transitions need an
          // explicit visual target restore when the state leaves the
          // Parallel; the generic boundary projector is source-side.
          nextEdges = nextEdges.map((edge) => {
            const logicalTarget = edge.data?.boundaryOriginalTarget || edge.data?.parallelOriginalTarget;
            if (logicalTarget !== draggedNode.id) {
              return edge;
            }

            const data = { ...(edge.data || {}) };
            delete data.parallelOriginalTarget;
            delete data.boundaryOriginalTarget;

            return {
              ...edge,
              target: draggedNode.id,
              targetHandle: null,
              data,
            };
          });
        }

        if (targetLane && targetParallel && !crossesParallelLanes) {
          // Source-side Parallel exits are rebuilt generically below.
          // Incoming transitions still render against the Parallel
          // boundary, while retaining the logical target state.
          nextEdges = nextEdges.map((edge) => {
            const targetsDraggedState =
              edge.target === draggedNode.id ||
              edge.data?.parallelOriginalTarget === draggedNode.id ||
              edge.data?.boundaryOriginalTarget === draggedNode.id;
            const logicalSourceId =
              edge.data?.boundaryOriginalSource ||
              edge.data?.compoundOriginalSource ||
              edge.data?.parallelOriginalSource ||
              edge.source;

            if (!targetsDraggedState || logicalSourceId === draggedNode.id) {
              return edge;
            }

            return {
              ...edge,
              target: targetParallel.id,
              targetHandle: "target",
              data: {
                ...(edge.data || {}),
                boundaryOriginalTarget: draggedNode.id,
                parallelOriginalTarget: draggedNode.id,
              },
            };
          });
        }

        // React Flow benötigt Parent-Nodes vor ihren Children. Rebuild
        // boundary exit points after the final parent/position is known so
        // dragging into/out of Compound/Parallel updates the border edges
        // immediately and keeps the original skill.event semantics.
        const pruned = draggedNode.parentId !== (targetLane?.id || null)
          ? pruneIncomingTransitionsForReparent(nextNodes, nextEdges, [draggedNode.id])
          : { nodes: nextNodes, edges: nextEdges, removedCount: 0 };
        if (pruned.removedCount) needsStructuralSync = true;
        const rebuilt = rebuildBoundaryTransitions(orderNodesParentsFirst(pruned.nodes), pruned.edges);
        return finishReparent(rebuilt.nodes, rebuilt.edges);
      });

      // Slot nodes live in a separate state array, but in Slot/Overview mode
      // they share the same React Flow canvas with root state nodes. Run one
      // final root-scope pass after React has committed the drag so a slot
      // cannot overlap a root skill (and vice versa). Nested states are still
      // handled only inside their own parent scope above.
      if (activeMode === "slots" || activeMode === "overview") {
        requestAnimationFrame(() => {
          const currentVisibleNodes = getNodes();
          const focusNode = currentVisibleNodes.find((candidate) => candidate.id === node.id);

          if (!focusNode || focusNode.parentId || focusNode.type === "parallelLane") {
            return;
          }

          const resolvedVisibleNodes = resolveCollisionScope(currentVisibleNodes, node.id, NODE_COLLISION_OPTIONS);
          const positionsById = new Map(resolvedVisibleNodes.map((candidate) => [candidate.id, candidate.position]));

          updateGraph(({ nodes: currentNodes, slotNodes: currentSlotNodes }) => {
            const relocateChanged = (items, ignoreNested) => {
              let changed = false;
              const updated = items.map((candidate) => {
                if (ignoreNested && candidate.parentId) return candidate;
                const position = positionsById.get(candidate.id);
                if (!position || (candidate.position?.x === position.x && candidate.position?.y === position.y)) {
                  return candidate;
                }
                changed = true;
                return { ...candidate, position };
              });
              return changed ? updated : items;
            };
            const nextNodes = relocateChanged(currentNodes, true);
            const nextSlotNodes = relocateChanged(currentSlotNodes, false);
            if (nextNodes === currentNodes && nextSlotNodes === currentSlotNodes) return null;
            return { nodes: nextNodes, slotNodes: nextSlotNodes };
          });
          // Run after the final collision pass has updated slot positions.
          // The slot bridge waits for the React commit before projecting
          // metadata into Rust; no full workflow replacement is necessary.
          if (node.type === "slot") void syncSlotsAfterCommit?.();
        });
      }

      if (node.type === "slot") {
        if (activeMode !== "slots" && activeMode !== "overview") void syncSlotsAfterCommit?.();
      } else if (needsStructuralSync) {
        // A multi-node move or deleted incoming route must be persisted as
        // ONE canonical document, not separate position-only commands.
        void syncEditorStateAfterCommit?.();
      } else {
        void syncStatePosition?.(node.id, dragOriginParentId);
      }

      setDraggingNodeId(null);
      setIsDraggingNode(false);
      setIsOverTrash(false);
      setParallelDropTargetId(null);
      setCompoundDropTargetId(null);
    },
    [
      activeMode,
      getNodes,
      flushPendingNodeChanges,
      screenToFlowPosition,
      setNodes,
      updateGraph,
      syncStatePosition,
      syncStateEditorPositions,
      syncSlotsAfterCommit,
      syncEditorStateAfterCommit,
      requestDeleteNodes,
      onParallelSkillConflict,
      setSelectedNodeId,
    ],
  );

  return {
    parallelDropTargetId,
    setParallelDropTargetId,
    compoundDropTargetId,
    setCompoundDropTargetId,
    isDraggingNode,
    draggingNodeId,
    isOverTrash,
    handleNodeDragStart,
    handleNodeDrag,
    handleNodeDragStop,
  };
}
