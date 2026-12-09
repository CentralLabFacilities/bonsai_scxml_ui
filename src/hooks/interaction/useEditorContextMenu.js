import { resolveCanonicalTransitionEdge } from "../../utils/transitionVisualOwnership.js";
import { useCallback, useEffect, useMemo } from "react";
import { isSlotDeletionProtected, isSlotEdge } from "../../utils/editorGraph";
import { getAbsoluteNodePosition, resizeStateContainerTree } from "../../utils/editorGeometry";
import { isCloneableEditorNode, isEditorCloneNode } from "../../utils/editorClones";
import { canMuteNodeConnections } from "../../utils/editorConnectionVisibility.js";

const getContextNodeLabel = (node) => {
  if (!node) return "Node";
  return node.data?.label || node.data?.fullSkillName || node.data?.path || node.id || "Node";
};

export function useEditorContextMenu({
  contextMenu,
  setContextMenu,
  nodes,
  edges,
  slotNodes,
  slotEdges,
  manualSlots,
  getDocumentSnapshot,
  selectedNodes,
  activeMode,
  behaviorDirectories,
  screenToFlowPosition,
  selectSlotEdge,
  selectTransitionEdge,
  selectEditorNode,
  setNodes,
  setSlotNodes,
  updateGraph,
  setSelectedNodeId,
  setRightPanelTab,
  setActiveTab,
  setNodeAsInitial,
  createEditorReference,
  captureGraphSelection,
  requestGraphPaste,
  handleOpenTransition,
  handleCreateCompoundFromSelected,
  handleCreateEmptyCompound,
  handleCreateParallelFromSelected,
  handleCreateEmptyParallel,
  setPendingSubMachineCreation,
  setIsCreateSlotModalOpen,
  addEmptyStateToContainer,
  handleAddLaneToParallel,
  handleNodesChange,
  onEdgeDoubleClick,
  openConditionDrawer,
  handleNavigateCloneSource,
  setControlPointInsertRequest,
  updatePersistentEdgeControlPoints,
  handleVisibleEdgesChange,
  handleOpenSlot,
  clearAllEdgeSelection,
  getNodes,
  setCenter,
  syncEditorStateAfterCommit,
  mutedConnectionNodeIds,
  setNodeConnectionVisibility,
}) {
  const selectedSlotNodes = useMemo(() => slotNodes.filter((node) => node.selected), [slotNodes]);

  const editorCloneSelection = useMemo(
    () => [...selectedNodes, ...selectedSlotNodes],
    [selectedNodes, selectedSlotNodes],
  );

  const handleContextMenuOpen = useCallback(
    (event, clickedNode = null, clickedEdge = null, contextSelection = null) => {
      event.preventDefault();
      event.stopPropagation();

      const flowPos = screenToFlowPosition({
        x: event.clientX,
        y: event.clientY,
      });

      if (clickedEdge) {
        if (clickedEdge.data?.compoundInitialEdge || clickedEdge.data?.parallelEntryEdge) {
          setContextMenu(null);
          return;
        }

        const slotConnection = isSlotEdge(clickedEdge);
        if (!slotConnection) {
          const canonical = resolveCanonicalTransitionEdge(clickedEdge, edges, nodes);
          if (!canonical) {
            setContextMenu(null);
            return;
          }
          clickedEdge = canonical;
        }
        if (slotConnection) {
          selectSlotEdge(clickedEdge.id);
        } else {
          selectTransitionEdge(clickedEdge.id);
        }

        const storedBoundarySources = Array.isArray(clickedEdge.data?.boundaryOriginalSources)
          ? clickedEdge.data.boundaryOriginalSources
          : [];
        const firstBoundarySource = storedBoundarySources.find(
          (entry) => entry?.sourceId || entry?.nodeId || entry?.id,
        );
        const logicalSourceId =
          firstBoundarySource?.sourceId ||
          firstBoundarySource?.nodeId ||
          firstBoundarySource?.id ||
          clickedEdge.data?.boundaryOriginalSource ||
          clickedEdge.data?.compoundOriginalSource ||
          clickedEdge.data?.parallelOriginalSource ||
          clickedEdge.source;
        const logicalSourceHandle = String(
          firstBoundarySource?.sourceHandle ||
            firstBoundarySource?.handle ||
            clickedEdge.data?.boundaryOriginalSourceHandle ||
            clickedEdge.data?.compoundOriginalSourceHandle ||
            clickedEdge.data?.parallelOriginalSourceHandle ||
            clickedEdge.sourceHandle ||
            clickedEdge.label ||
            "success",
        );
        const logicalTargetId =
          clickedEdge.data?.boundaryOriginalTarget ||
          clickedEdge.data?.compoundOriginalTarget ||
          clickedEdge.data?.parallelOriginalTarget ||
          clickedEdge.target;

        const allEditorNodes = [...nodes, ...slotNodes];
        const sourceNode = allEditorNodes.find((node) => node.id === logicalSourceId);
        const targetNode = allEditorNodes.find((node) => node.id === logicalTargetId);
        const slotSkillNodeId = clickedEdge.data?.skillNodeId || clickedEdge.source;
        const slotNodeId = clickedEdge.data?.slotNodeId || clickedEdge.target;

        setContextMenu({
          kind: "edge",
          x: event.clientX,
          y: event.clientY,
          flowPosition: flowPos,
          edgeId: clickedEdge.id,
          isSlotConnection: slotConnection,
          sourceNodeId: logicalSourceId || null,
          sourceHandle: logicalSourceHandle,
          targetNodeId: logicalTargetId || null,
          slotSkillNodeId: slotSkillNodeId || null,
          slotNodeId: slotNodeId || null,
          slotAccess: clickedEdge.data?.access || null,
          slotIndex: Number.isInteger(Number(clickedEdge.data?.slotIndex)) ? Number(clickedEdge.data.slotIndex) : null,
          title: slotConnection
            ? `${getContextNodeLabel(
                allEditorNodes.find((node) => node.id === slotSkillNodeId),
              )} ↔ ${getContextNodeLabel(allEditorNodes.find((node) => node.id === slotNodeId))}`
            : `${getContextNodeLabel(sourceNode)}.${logicalSourceHandle} → ${getContextNodeLabel(targetNode)}`,
        });
        return;
      }

      // React Flow renders a selection overlay above the selected nodes.
      // Its context menu event does NOT reach onNodeContextMenu. Always use
      // the current coherent sibling selection, not an arbitrary first node.
      const selectedSet = contextSelection?.length ? contextSelection : [...selectedNodes, ...selectedSlotNodes];
      const visibilitySelection = selectedSet.filter(canMuteNodeConnections);
      const eligibleSelection = selectedSet.length > 1 &&
        selectedSet.length === selectedNodes.length &&
        selectedSet.every((candidate) => selectedNodes.some((selected) => selected.id === candidate.id)) &&
        selectedSet.every((candidate) => candidate.parentId === selectedSet[0].parentId &&
          !["slot", "parallelLane"].includes(candidate.type) &&
          !candidate.data?.autoParallelLaneCompound && !isEditorCloneNode(candidate));
      if ((eligibleSelection || visibilitySelection.length > 1) && (!clickedNode || clickedNode.selected)) {
        setContextMenu({
          kind: "selection",
          x: event.clientX,
          y: event.clientY,
          flowPosition: flowPos,
          title: `${selectedSet.length} selected nodes`,
          canWrap: eligibleSelection,
          visibilityNodeIds: visibilitySelection.map((node) => node.id),
        });
        return;
      }

      if (clickedNode) {
        if (!clickedNode.selected) {
          if (clickedNode.type === "slot") {
            setNodes((currentNodes) =>
              currentNodes.map((node) => ({
                ...node,
                selected: false,
              })),
            );
            setSlotNodes((currentSlotNodes) =>
              currentSlotNodes.map((node) => ({
                ...node,
                selected: node.id === clickedNode.id,
              })),
            );
          } else {
            setNodes((currentNodes) =>
              currentNodes.map((node) => ({
                ...node,
                selected: node.id === clickedNode.id,
              })),
            );
            setSlotNodes((currentSlotNodes) =>
              currentSlotNodes.map((node) => ({
                ...node,
                selected: false,
              })),
            );
          }
          setSelectedNodeId(clickedNode.id);
        }

        const parentNode = clickedNode.parentId ? nodes.find((node) => node.id === clickedNode.parentId) : null;
        const isStructuralLane = clickedNode.type === "parallelLane";
        const siblingLaneCount = isStructuralLane
          ? nodes.filter((node) => node.type === "parallelLane" && node.parentId === clickedNode.parentId).length
          : 0;
        const isStructuralHelper = Boolean(clickedNode.data?.autoParallelLaneCompound);
        const isReference = isEditorCloneNode(clickedNode);
        const live = getDocumentSnapshot?.() || { nodes, slotNodes, manualSlots };
        const protectedSlot = isSlotDeletionProtected(
          live.slotNodes.find((node) => node.id === clickedNode.id) || clickedNode,
          live,
        );
        const canSetInitial = Boolean(
          clickedNode.parentId &&
          !isReference &&
          !isStructuralLane &&
          clickedNode.type !== "slot" &&
          !clickedNode.data?.isInitial &&
          ["compound", "parallelLane"].includes(parentNode?.type),
        );

        const addStateTargets =
          clickedNode.type === "parallel"
            ? nodes
                .filter((node) => node.parentId === clickedNode.id && node.type === "parallelLane")
                .sort((a, b) => Number(a.position?.y || 0) - Number(b.position?.y || 0))
                .map((lane) => ({
                  id: lane.id,
                  label: getContextNodeLabel(lane),
                }))
            : ["compound", "parallelLane"].includes(clickedNode.type)
              ? [
                  {
                    id: clickedNode.id,
                    label: getContextNodeLabel(clickedNode),
                  },
                ]
              : [];

        setContextMenu({
          kind: "node",
          x: event.clientX,
          y: event.clientY,
          flowPosition: flowPos,
          nodeId: clickedNode.id,
          nodeType: clickedNode.type,
          visibilityNodeIds: canMuteNodeConnections(clickedNode) ? [clickedNode.id] : [],
          connectionsMuted: Boolean(mutedConnectionNodeIds?.has(clickedNode.id)),
          title: getContextNodeLabel(clickedNode),
          isStructuralNode: isStructuralLane || isStructuralHelper,
          addStateTargets,
          canSetInitial: Boolean(canSetInitial && parentNode?.data?.initialChildId !== clickedNode.id),
          canOpenTransitions: !isReference && !isStructuralLane && clickedNode.type !== "slot",
          canCreateReference: isCloneableEditorNode(clickedNode),
          referenceLabel:
            clickedNode.type === "slot"
              ? "Create slot reference"
              : clickedNode.type === "compound"
                ? "Create compound reference"
                : clickedNode.type === "parallel"
                  ? "Create parallel reference"
                  : clickedNode.type === "submachine"
                    ? "Create sub-state-machine reference"
                    : "Create state reference",
          canWrap: !isReference && !isStructuralLane && !isStructuralHelper && clickedNode.type !== "slot",
          canAddState: addStateTargets.length > 0,
          canAddLane: clickedNode.type === "parallel",
          canResizeContainer:
            ["compound", "parallel"].includes(clickedNode.type) && !isReference && !isStructuralHelper,
          canDelete: !protectedSlot && !isStructuralHelper && (!isStructuralLane || siblingLaneCount > 1),
          slotDeletionProtected: protectedSlot,
        });
        return;
      }

      setContextMenu({
        kind: "pane",
        x: event.clientX,
        y: event.clientY,
        flowPosition: flowPos,
        title: "Create new element",
      });
    },
    [
      nodes,
      selectedNodes,
      screenToFlowPosition,
      selectSlotEdge,
      selectTransitionEdge,
      setContextMenu,
      setNodes,
      setSelectedNodeId,
      setSlotNodes,
      slotNodes,
      manualSlots,
      getDocumentSnapshot,
      selectedSlotNodes,
      mutedConnectionNodeIds,
    ],
  );

  const handleSelectAction = useCallback(
    (type, payload = null) => {
      const hasSelection = selectedNodes.length > 0;
      const contextNodeId = contextMenu?.nodeId || null;
      const contextEdgeId = contextMenu?.edgeId || null;

      if ((type === "hide-connections" || type === "show-connections") && contextMenu?.visibilityNodeIds?.length) {
        setNodeConnectionVisibility?.(contextMenu.visibilityNodeIds, type === "hide-connections");
        setContextMenu(null);
        return;
      }

      if (type === "copy" || type === "paste") {
        if (type === "copy") {
          captureGraphSelection();
        } else {
          requestGraphPaste(contextMenu?.flowPosition || null);
        }
        setContextMenu(null);
        return;
      }

      if (type === "resize-container" && contextNodeId) {
        updateGraph(({ nodes: currentNodes }) => ({
          nodes: resizeStateContainerTree(currentNodes, contextNodeId),
        }));
        // One document snapshot is published before Rust synchronization.
        // Node dimensions/positions are persistent editor geometry.
        syncEditorStateAfterCommit?.();
      } else if (type === "open-details" && contextNodeId) {
        selectEditorNode(contextNodeId);
      } else if (type === "open-transitions" && contextNodeId) {
        const node = nodes.find((candidate) => candidate.id === contextNodeId);
        const firstEventId = String(node?.data?.events?.[0]?.id || "");
        if (firstEventId) {
          handleOpenTransition(contextNodeId, firstEventId);
        } else {
          setSelectedNodeId(contextNodeId);
          setRightPanelTab("details");
          setActiveTab("allgemein");
        }
      } else if (type === "set-initial" && contextNodeId) {
        setNodeAsInitial(contextNodeId);
      } else if (type === "clone") {
        const sourceNode = editorCloneSelection.length === 1 ? editorCloneSelection[0] : null;
        if (contextMenu?.flowPosition && sourceNode) {
          createEditorReference(sourceNode, {
            x: Number(contextMenu.flowPosition.x || 0) + 220,
            y: Number(contextMenu.flowPosition.y || 0),
          });
        }
      } else if (type === "compound") {
        if (hasSelection && ["node", "selection"].includes(contextMenu?.kind)) {
          handleCreateCompoundFromSelected();
        } else {
          handleCreateEmptyCompound(contextMenu?.flowPosition);
        }
      } else if (type === "parallel") {
        if (hasSelection && ["node", "selection"].includes(contextMenu?.kind)) {
          handleCreateParallelFromSelected();
        } else {
          handleCreateEmptyParallel(contextMenu?.flowPosition);
        }
      } else if (type === "submachine") {
        const nextIndex = nodes.filter((node) => node.type === "submachine").length + 1;
        setPendingSubMachineCreation({
          fromSelection: hasSelection && ["node", "selection"].includes(contextMenu?.kind),
          flowPosition: contextMenu?.flowPosition,
          defaultDirectory: behaviorDirectories[0]?.path || "",
          defaultFileName: `SubMachine_${nextIndex}.xml`,
        });
      } else if (type === "slot") {
        if (activeMode === "slots" || activeMode === "overview") {
          setIsCreateSlotModalOpen(true);
        }
      } else if (type === "add-state") {
        const targetParentId = payload || contextNodeId;
        if (targetParentId) addEmptyStateToContainer(targetParentId);
      } else if (type === "add-lane" && contextNodeId) {
        handleAddLaneToParallel(contextNodeId);
      } else if (type === "delete-node" && contextNodeId) {
        const live = getDocumentSnapshot?.() || { nodes, slotNodes, manualSlots };
        if (
          isSlotDeletionProtected(
            live.slotNodes.find((node) => node.id === contextNodeId),
            live,
          )
        ) {
          setContextMenu(null);
          return;
        }
        const removalIds = new Set([contextNodeId]);
        let foundDescendant = true;
        while (foundDescendant) {
          foundDescendant = false;
          nodes.forEach((node) => {
            if (node.parentId && removalIds.has(node.parentId) && !removalIds.has(node.id)) {
              removalIds.add(node.id);
              foundDescendant = true;
            }
          });
        }

        const includesContainer = nodes.some((node) =>
          removalIds.has(node.id) && ["compound", "parallel", "parallelLane"].includes(node.type),
        );
        handleNodesChange([...removalIds].map((id) => ({ id, type: "remove" })));
        // Container deletion is pending confirmation. Cancelling must not
        // clear the current Details selection or mutate the editor state.
        if (!includesContainer) {
          setSelectedNodeId((current) => (current && removalIds.has(current) ? null : current));
        }
      } else if (type === "open-transition" && contextEdgeId) {
        const edge = edges.find((candidate) => candidate.id === contextEdgeId);
        if (edge) onEdgeDoubleClick(null, edge);
      } else if (type === "change-transition-target" && contextEdgeId) {
        const edge = edges.find((candidate) => candidate.id === contextEdgeId);
        if (edge && contextMenu?.sourceNodeId) {
          selectTransitionEdge(edge.id);
          openConditionDrawer(
            contextMenu.sourceNodeId,
            contextMenu.sourceHandle || "success",
            contextMenu.targetNodeId || edge.target,
            null,
            {
              targetOnly: true,
              edgeId: edge.id,
            },
          );
        }
      } else if (type === "go-source" && contextMenu?.sourceNodeId) {
        handleNavigateCloneSource(contextMenu.sourceNodeId);
      } else if (type === "go-target" && contextMenu?.targetNodeId) {
        handleNavigateCloneSource(contextMenu.targetNodeId);
      } else if (type === "create-control-point" && contextEdgeId) {
        const flowPosition = contextMenu?.flowPosition;
        const edgeKind = contextMenu?.isSlotConnection ? "slot" : "transition";
        const sourceEdges = edgeKind === "slot" ? slotEdges : edges;
        const edge = sourceEdges.find((candidate) => candidate.id === contextEdgeId);

        if (flowPosition && edge) {
          setControlPointInsertRequest({
            requestId: crypto.randomUUID(),
            edgeId: contextEdgeId,
            edgeKind,
            expectedControlPointCount: Array.isArray(edge.data?.controlPoints) ? edge.data.controlPoints.length : 0,
            flowPosition: {
              x: Number(flowPosition.x || 0),
              y: Number(flowPosition.y || 0),
            },
          });
        }
      } else if (type === "remove-control-point" && contextEdgeId) {
        const edgeKind = contextMenu?.edgeKind === "slot" ? "slot" : "transition";
        const sourceEdges = edgeKind === "slot" ? slotEdges : edges;
        const edge = sourceEdges.find((candidate) => candidate.id === contextEdgeId);
        const pointId = contextMenu?.pointId;

        if (edge && pointId) {
          const nextControlPoints = Array.isArray(edge.data?.controlPoints)
            ? edge.data.controlPoints.filter((point) => point.id !== pointId)
            : [];

          updatePersistentEdgeControlPoints(contextEdgeId, nextControlPoints, edgeKind);
        }
      } else if (type === "delete-transition" && contextEdgeId) {
        handleVisibleEdgesChange([{ id: contextEdgeId, type: "remove", explicit: true }]);
      } else if (type === "open-slot-connection") {
        const skillNode = nodes.find((node) => node.id === contextMenu?.slotSkillNodeId);
        const access = contextMenu?.slotAccess;
        const slotIndex = contextMenu?.slotIndex;
        const slotKey =
          access === "read"
            ? skillNode?.data?.inSlots?.[slotIndex]?.key
            : access === "write"
              ? skillNode?.data?.outSlots?.[slotIndex]?.key
              : null;

        if (skillNode && access && slotKey) {
          handleOpenSlot(skillNode.id, access, slotKey);
        } else if (skillNode) {
          setSelectedNodeId(skillNode.id);
          setRightPanelTab("details");
          setActiveTab("slots");
        }
      } else if (type === "go-slot-skill" && contextMenu?.slotSkillNodeId) {
        handleNavigateCloneSource(contextMenu.slotSkillNodeId);
        setActiveTab("slots");
      } else if (type === "go-slot-node" && contextMenu?.slotNodeId) {
        const slotNodeId = contextMenu.slotNodeId;
        clearAllEdgeSelection();
        selectEditorNode(slotNodeId, {
          kind: "slot",
          tab: "slots",
        });

        window.setTimeout(() => {
          const currentNodes = getNodes();
          const flowNode = currentNodes.find((node) => node.id === slotNodeId);
          if (!flowNode) return;
          const position = getAbsoluteNodePosition(flowNode, currentNodes);
          const width =
            Number(flowNode.measured?.width) || Number(flowNode.width) || Number(flowNode.style?.width) || 180;
          const height =
            Number(flowNode.measured?.height) || Number(flowNode.height) || Number(flowNode.style?.height) || 70;
          setCenter(position.x + width / 2, position.y + height / 2, {
            zoom: 1,
            duration: 300,
          });
        }, 30);
      } else if (type === "disconnect-slot" && contextEdgeId) {
        handleVisibleEdgesChange([{ id: contextEdgeId, type: "remove", explicit: true }]);
      }

      setContextMenu(null);
    },
    [
      activeMode,
      addEmptyStateToContainer,
      behaviorDirectories,
      captureGraphSelection,
      clearAllEdgeSelection,
      contextMenu,
      createEditorReference,
      edges,
      editorCloneSelection,
      selectedNodes.length,
      getNodes,
      handleAddLaneToParallel,
      handleCreateCompoundFromSelected,
      handleCreateEmptyCompound,
      handleCreateEmptyParallel,
      handleCreateParallelFromSelected,
      handleNavigateCloneSource,
      handleNodesChange,
      handleOpenSlot,
      handleOpenTransition,
      handleVisibleEdgesChange,
      nodes,
      onEdgeDoubleClick,
      openConditionDrawer,
      requestGraphPaste,
      selectEditorNode,
      selectTransitionEdge,
      setActiveTab,
      setCenter,
      setContextMenu,
      setControlPointInsertRequest,
      setIsCreateSlotModalOpen,
      setNodeAsInitial,
      setPendingSubMachineCreation,
      setRightPanelTab,
      setSelectedNodeId,
      slotEdges,
      slotNodes,
      manualSlots,
      getDocumentSnapshot,
      updatePersistentEdgeControlPoints,
      updateGraph,
      syncEditorStateAfterCommit,
      setNodeConnectionVisibility,
    ],
  );

  useEffect(() => {
    if (contextMenu?.kind !== "node" || contextMenu.nodeType !== "slot") return;
    const live = getDocumentSnapshot?.() || { nodes, slotNodes, manualSlots };
    const node = live.slotNodes.find((node) => node.id === contextMenu.nodeId);
    const protectedSlot = isSlotDeletionProtected(node, live);
    const canDelete = Boolean(node && !protectedSlot);
    if (contextMenu.canDelete === canDelete && contextMenu.slotDeletionProtected === protectedSlot) return;
    setContextMenu((menu) =>
      menu?.nodeId === contextMenu.nodeId ? { ...menu, canDelete, slotDeletionProtected: protectedSlot } : menu,
    );
  }, [contextMenu, nodes, slotNodes, manualSlots, getDocumentSnapshot, setContextMenu]);

  useEffect(() => {
    const handleClickOutside = () => {
      if (contextMenu) setContextMenu(null);
    };
    document.addEventListener("click", handleClickOutside);
    return () => document.removeEventListener("click", handleClickOutside);
  }, [contextMenu, setContextMenu]);

  return {
    handleContextMenuOpen,
    handleSelectAction,
  };
}
