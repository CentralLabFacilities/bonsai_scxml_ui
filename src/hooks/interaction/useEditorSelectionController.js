import { resolveBoundaryTransitionMembers, resolveCanonicalTransitionEdge } from "../../utils/transitionVisualOwnership.js";
import { useCallback } from "react";
import { isSlotEdge } from "../../utils/editorGraph";

export function useEditorSelectionController({
  nodes,
  edges,
  clearAllEdgeSelection,
  selectSlotEdge,
  selectTransitionEdge,
  onTransitionEdgeDoubleClick,
  onEditTransitionGroup,
  onSelectTransitionGroup,
  onClearTransitionGroup,
  setSelectedNodeId,
  setRightPanelTab,
  setActiveTab,
  setHoveredEditorNodeId,
  setHoveredEditorEdgeId,
  rightPanelTab,
}) {
  const handleEdgeClick = useCallback(
    (event, edge) => {
      if (edge.data?.compoundInitialEdge || edge.data?.parallelEntryEdge) return;

      if (edge.data?.editorGroupedTransition) {
        // Like selecting a skill, a single click displays the selected group
        // in the Details panel. The modal is reserved for double-click.
        clearAllEdgeSelection();
        setSelectedNodeId(null);
        onSelectTransitionGroup?.({
          kind: "inspect",
          contextId: edge.data.editorGroupContextId,
          targetId: edge.data.editorGroupTargetId,
          memberEdgeIds: edge.data.editorGroupMemberEdgeIds || [],
        });
        setRightPanelTab("details");
        return;
      }

      onClearTransitionGroup?.();
      if (isSlotEdge(edge)) {
        selectSlotEdge(edge.id);
        return;
      }

      const canonical = resolveCanonicalTransitionEdge(edge, edges, nodes);
      if (canonical) {
        selectTransitionEdge(canonical.id, Boolean(event?.ctrlKey || event?.metaKey));
        setRightPanelTab("details");
        return;
      }
      // Older imported nested boundary helpers may represent more than one
      // semantic transition. Selecting the helper must not silently fail or
      // guess which SCXML transition to edit.
      const members = resolveBoundaryTransitionMembers(edge, edges);
      if (members.length && members.every((member) => member.target === members[0].target)) {
        clearAllEdgeSelection();
        setSelectedNodeId(null);
        onSelectTransitionGroup?.({
          kind: "inspect",
          contextId: edge.target,
          targetId: members[0].target,
          memberEdgeIds: members.map((member) => member.id),
        });
        setRightPanelTab("details");
      }
    },
    [clearAllEdgeSelection, setSelectedNodeId, setRightPanelTab, onSelectTransitionGroup,
      onClearTransitionGroup, selectSlotEdge, selectTransitionEdge, edges, nodes],
  );

  const handleEdgeDoubleClick = useCallback(
    (event, edge) => {
      if (edge.data?.compoundInitialEdge || edge.data?.parallelEntryEdge) return;

      if (edge.data?.editorGroupedTransition) {
        const group = {
          kind: "inspect",
          contextId: edge.data.editorGroupContextId,
          targetId: edge.data.editorGroupTargetId,
          memberEdgeIds: edge.data.editorGroupMemberEdgeIds || [],
        };
        clearAllEdgeSelection();
        setSelectedNodeId(null);
        onSelectTransitionGroup?.(group);
        setRightPanelTab("details");
        onEditTransitionGroup?.(group);
        return;
      }

      onClearTransitionGroup?.();
      if (isSlotEdge(edge)) {
        selectSlotEdge(edge.id);
        return;
      }

      const canonical = resolveCanonicalTransitionEdge(edge, edges, nodes);
      if (canonical) {
        setRightPanelTab("details");
        onTransitionEdgeDoubleClick(event, canonical);
        return;
      }
      const members = resolveBoundaryTransitionMembers(edge, edges);
      if (members.length && members.every((member) => member.target === members[0].target)) {
        const group = {
          kind: "inspect",
          contextId: edge.target,
          targetId: members[0].target,
          memberEdgeIds: members.map((member) => member.id),
        };
        clearAllEdgeSelection();
        setSelectedNodeId(null);
        onSelectTransitionGroup?.(group);
        setRightPanelTab("details");
      }
    },
    [onTransitionEdgeDoubleClick, onEditTransitionGroup, onSelectTransitionGroup,
      onClearTransitionGroup, setRightPanelTab, selectSlotEdge, edges, nodes],
  );

  // Keep graph selection separate from opening the Details inspector. A
  // single click should only focus a node; double-click is the explicit
  // request to inspect it. Resolve editor-generated lane structures to their
  // semantic Parallel so neither interaction exposes an internal wrapper.
  const getInspectableNode = useCallback(
    (node) => {
      const isParallelLaneStructure =
        Boolean(node.data?.autoParallelLaneCompound) || node.className === "compound-in-lane";
      if (!isParallelLaneStructure) return node;

      let currentNode = node;
      const visited = new Set();
      while (currentNode?.parentId && !visited.has(currentNode.id)) {
        visited.add(currentNode.id);
        const parent = nodes.find((candidate) => candidate.id === currentNode.parentId);
        if (!parent) break;
        if (parent.type === "parallel") return parent;
        currentNode = parent;
      }
      return node;
    },
    [nodes],
  );

  const handleNodeClick = useCallback(
    (_, node) => {
      onClearTransitionGroup?.();
      clearAllEdgeSelection();
      setSelectedNodeId(getInspectableNode(node).id);
      if (rightPanelTab !== "problems") {
        setRightPanelTab("details");
      }
    },
    [onClearTransitionGroup, clearAllEdgeSelection, getInspectableNode, setSelectedNodeId, setRightPanelTab, rightPanelTab],
  );

  const handleNodeDoubleClick = useCallback(
    (_, node) => {
      onClearTransitionGroup?.();
      clearAllEdgeSelection();
      const inspectable = getInspectableNode(node);
      setSelectedNodeId(inspectable.id);
      // A double-click is an explicit request to open the node overview,
      // even when its Details panel currently shows Parameters or Slots.
      setActiveTab("allgemein");
      setRightPanelTab("details");
    },
    [onClearTransitionGroup, clearAllEdgeSelection, getInspectableNode, setActiveTab, setRightPanelTab, setSelectedNodeId],
  );

  const handlePaneClick = useCallback(() => {
    onClearTransitionGroup?.();
    clearAllEdgeSelection();
    setSelectedNodeId(null);
  }, [onClearTransitionGroup, clearAllEdgeSelection, setSelectedNodeId]);

  const handleNodeMouseEnter = useCallback(
    (_, node) => {
      setHoveredEditorEdgeId(null);
      setHoveredEditorNodeId(node.id);
    },
    [setHoveredEditorEdgeId, setHoveredEditorNodeId],
  );

  const handleNodeMouseLeave = useCallback(
    (_, node) => {
      setHoveredEditorNodeId((current) => (current === node.id ? null : current));
    },
    [setHoveredEditorNodeId],
  );

  const handleEdgeMouseEnter = useCallback(
    (_, edge) => {
      setHoveredEditorNodeId(null);
      setHoveredEditorEdgeId(edge.id);
    },
    [setHoveredEditorEdgeId, setHoveredEditorNodeId],
  );

  const handleEdgeMouseLeave = useCallback(
    (_, edge) => {
      setHoveredEditorEdgeId((current) => (current === edge.id ? null : current));
    },
    [setHoveredEditorEdgeId],
  );

  return {
    handleEdgeClick,
    handleEdgeDoubleClick,
    handleNodeClick,
    handleNodeDoubleClick,
    handlePaneClick,
    handleNodeMouseEnter,
    handleNodeMouseLeave,
    handleEdgeMouseEnter,
    handleEdgeMouseLeave,
  };
}
