import { isEditorInternalEvent, isValidScxmlEventDescriptor } from "../../../utils/transitionEventValidation.js";
import {
  getTransitionEventDisplayName,
  getTransitionNodeDisplayName,
  isSuspiciousTransitionEvent,
  traceTransitionEvent,
} from "../../../utils/transitionEvents.js";
import { isNodeInsideContainer } from "../../../utils/editorGeometry";
import { getTransitionScope } from "../../../utils/transitionScopes";
import { getSharedContainerExitsForSkill } from "../../../utils/transitionDrawerLiveSync.js";
import { getSkillPackageName, getStoredTransitionAssignments } from "../../../utils/editorScxml";
import {
  canTargetVisualNode,
  getLogicalEdgeSourceHandle,
  getLogicalEdgeSourceId,
} from "../../../utils/transitionSemantics";

export const createClosedConditionDrawerState = () => ({
  isOpen: false,
  sourceNodeId: null,
  sourceNodeName: "",
  sourceEventName: "",
  initialTargetId: null,
  initialTransitionId: null,
  initialFocusSection: null,
  candidateTransitions: [],
  availableEvents: [],
  availableTargets: [],
});

const toTargetOption = (node) => {
  const fullSkillName = node.data?.fullSkillName || "";
  const editorInstanceId = String(node.data?.editorInstanceId || "").trim();
  const stateName = editorInstanceId
    ? editorInstanceId
    : fullSkillName.includes("#")
      ? fullSkillName.split("#").pop()
      : "";
  const skillName = node.data?.label || fullSkillName.split(".").pop()?.split("#")[0] || node.id;
  const displayName = getTransitionNodeDisplayName(node);

  return {
    id: node.id,
    label: node.data?.label || node.id,
    displayName,
    skillName,
    stateName,
    fullSkillName,
    packageName: getSkillPackageName(fullSkillName),
  };
};

const buildContainerDrawerData = ({ sourceNode, currentEdges, nodes, options }) => {
  const suppliedTransitions = Array.isArray(options.containerTransitions) ? options.containerTransitions : [];
  const nodeById = new Map(nodes.map((node) => [node.id, node]));

  const isInsideContainer = (nodeId) => {
    if (!nodeId) return false;
    if (nodeId === sourceNode.id) return true;

    const candidate = nodeById.get(nodeId);
    return Boolean(candidate && isNodeInsideContainer(candidate, sourceNode.id, nodes));
  };

  const availableTargetMap = new Map();
  // Even an empty Parallel must offer external targets for new transitions.
  if (sourceNode.type === "parallel") {
    nodes
      .filter((node) => !isInsideContainer(node.id) && canTargetVisualNode(sourceNode, node, nodes))
      .forEach((node) => availableTargetMap.set(node.id, toTargetOption(node)));
  }
  const transitions = suppliedTransitions
    .map((transition, index) => {
      const logicalSourceNode = nodeById.get(transition.sourceNodeId);
      if (!logicalSourceNode) return null;

      const eventId = String(transition.eventId || "success").trim() || "success";
      const existingEdge = transition.edgeId ? currentEdges.find((edge) => edge.id === transition.edgeId) : null;
      const edgeCondition = String(existingEdge?.data?.cond || "");
      const matchingEvent =
        (logicalSourceNode.data?.events || []).find(
          (event) =>
            String(event?.id || "") === eventId &&
            String(event?.target || "") === String(transition.targetNodeId || "") &&
            String(event?.cond || "") === edgeCondition,
        ) ||
        (logicalSourceNode.data?.events || []).find(
          (event) =>
            String(event?.id || "") === eventId &&
            String(event?.target || "") === String(transition.targetNodeId || ""),
        );

      const availableTargetIds = nodes
        .filter((node) => !isInsideContainer(node.id) && canTargetVisualNode(logicalSourceNode, node, nodes))
        .map((node) => {
          if (!availableTargetMap.has(node.id)) {
            availableTargetMap.set(node.id, toTargetOption(node));
          }
          return node.id;
        });

      const sourceDisplayName = getTransitionNodeDisplayName(
        logicalSourceNode, transition.sourceDisplayName || logicalSourceNode.id,
      );
      // The target ID remains semantic; only its visible name is resolved.
      const targetNode = nodeById.get(transition.targetNodeId);
      const targetDisplayName = getTransitionNodeDisplayName(
        targetNode, transition.targetDisplayName || transition.targetNodeId || "",
      );
      const eventDisplayName = existingEdge
        ? getTransitionEventDisplayName(existingEdge, nodeById, logicalSourceNode.id, eventId)
        : String(transition.eventDisplayName || `${sourceDisplayName}.${eventId}`);

      return {
        transitionId: transition.edgeId || `container-transition-${sourceNode.id}-${index}`,
        edgeId: transition.edgeId || null,
        sourceNodeId: logicalSourceNode.id,
        sourceNodeName: sourceDisplayName,
        event: sourceNode.type === "parallel" ? eventDisplayName : eventId,
        eventDisplayName,
        target: transition.targetNodeId || "",
        originalTarget: transition.targetNodeId || "",
        targetLabel: targetDisplayName,
        cond: existingEdge?.data?.cond || matchingEvent?.cond || "",
        assignments: getStoredTransitionAssignments(existingEdge?.data, matchingEvent),
        availableTargetIds,
      };
    })
    .filter(Boolean);

  const initialTransition =
    transitions.find((transition) => options?.edgeId && transition.edgeId === options.edgeId) || transitions[0] || null;

  transitions.forEach((transition) => traceTransitionEvent("Transition window / container member", {
    containerId: sourceNode.id,
    containerType: sourceNode.type,
    edgeId: transition.edgeId,
    sourceId: transition.sourceNodeId,
    event: transition.event,
    displayEvent: transition.eventDisplayName,
    targetId: transition.target,
    importedRawEvent: currentEdges.find((edge) => edge.id === transition.edgeId)?.data?.boundaryImportedRawEvent || "",
  }, isSuspiciousTransitionEvent(transition.event) || isSuspiciousTransitionEvent(transition.eventDisplayName)));

  return {
    isOpen: true,
    sourceNodeId: sourceNode.id,
    sourceNodeName: getTransitionNodeDisplayName(sourceNode),
    sourceEventName: "",
    initialTargetId: initialTransition?.target || "",
    initialTransitionId: initialTransition?.transitionId || null,
    initialFocusSection: options?.focusSection || null,
    candidateTransitions: transitions,
    availableEvents:
      sourceNode.type === "parallel"
        ? [...new Set(transitions.map((t) => t.event))]
            .filter(isValidScxmlEventDescriptor)
            .map((id) => ({ id, description: "" }))
        : [],
    availableTargets: [...availableTargetMap.values()],
    targetOnlyMode: !options?.groupMemberMode,
    groupMemberMode: Boolean(options?.groupMemberMode),
    containerEventMode: sourceNode.type === "parallel" && !options?.groupMemberMode,
    containerNodeId: sourceNode.id,
    defaultScope: { id: sourceNode.id, label: sourceNode.data?.label || sourceNode.id, depth: 0 },
  };
};

export const buildConditionDrawerData = ({
  sourceId,
  sourceHandle = "",
  initialTargetId = null,
  customEdges = null,
  options = null,
  nodes,
  edges,
}) => {
  const sourceNode = nodes.find((node) => node.id === sourceId);
  if (!sourceNode) return null;

  const currentEdges = customEdges || edges;

  if (options?.containerMode && ["compound", "parallel", "parallelLane"].includes(sourceNode.type)) {
    return buildContainerDrawerData({
      sourceNode,
      currentEdges,
      nodes,
      options,
    });
  }

  const outgoingEdges = currentEdges.filter(
    (edge) =>
      !edge.data?.boundaryInternalEdge &&
      !edge.data?.compoundInternalEdge &&
      !edge.data?.parallelInternalEdge &&
      getLogicalEdgeSourceId(edge) === sourceId,
  );
  // Container/lane boundary handles are presentation anchors, not source
  // transitions. Imported nested exits store these handles in data.events with
  // a target, so the missing-edge fallback below used to invent extra
  // transitions named `imported-skill-node-...` (edgeId: null). Only real
  // user/SCXML events may contribute event-only fallback rows.
  const sourceEvents = (sourceNode.data?.events || []).filter(
    (event) =>
      !event?.editorBoundarySynthetic &&
      !event?.editorDirectParallelEvent &&
      !(event?.sourceNodeId && event?.transitionHandleId) &&
      !isEditorInternalEvent(event?.id),
  );
  const baseStateName = String(sourceNode.data?.fullSkillName || sourceNode.data?.label || "")
    .split("#")[0]
    .split(".")
    .pop()
    .toLowerCase();
  const exposesImplicitFatal =
    sourceNode.type === "custom" &&
    !sourceNode.data?.isFinal &&
    !sourceNode.data?.isBehaviorExit &&
    baseStateName !== "end" &&
    baseStateName !== "fatal";

  if (exposesImplicitFatal && !sourceEvents.some((event) => String(event?.id || "").trim() === "fatal")) {
    sourceEvents.push({ id: "fatal", description: "" });
  }

  // Edges preserve the SCXML transition order, so they are the primary
  // source for the ordered transition list shown in step 1.
  const transitions = outgoingEdges.map((edge) => {
    const matchingEvent =
      sourceEvents.find(
        (event) =>
          event.id === getLogicalEdgeSourceHandle(edge) &&
          event.target === edge.target &&
          String(event.cond || "") === String(edge.data?.cond || ""),
      ) || sourceEvents.find((event) => event.id === getLogicalEdgeSourceHandle(edge) && event.target === edge.target);

    const targetNode = nodes.find((node) => node.id === edge.target);

    const scope = getTransitionScope(sourceId, edge.target, nodes);
    return {
      scopeId: scope?.id || sourceId,
      scopeLabel: scope?.label || sourceNode.data?.label || sourceId,
      scopeDepth: scope?.depth || 0,
      transitionId: edge.id,
      edgeId: edge.id,
      event: getLogicalEdgeSourceHandle(edge) || matchingEvent?.id || "success",
      target: edge.target,
      targetLabel: getTransitionNodeDisplayName(targetNode, matchingEvent?.targetLabel || edge.target),
      cond: edge.data?.cond || matchingEvent?.cond || "",
      assignments: getStoredTransitionAssignments(edge.data, matchingEvent),
    };
  });

  // Keep transition data that may exist on the node even when an edge is
  // currently missing, without collapsing duplicate conditional paths.
  const representedCounts = new Map();
  transitions.forEach((transition) => {
    const key = `${transition.event}::${transition.target}`;
    representedCounts.set(key, (representedCounts.get(key) || 0) + 1);
  });

  const consumedCounts = new Map();
  sourceEvents
    .filter((event) => event.target && nodes.some((node) => node.id === event.target))
    .forEach((event, index) => {
      const key = `${event.id}::${event.target}`;
      const consumed = consumedCounts.get(key) || 0;
      const represented = representedCounts.get(key) || 0;

      if (consumed < represented) {
        consumedCounts.set(key, consumed + 1);
        return;
      }

      const targetNode = nodes.find((node) => node.id === event.target);
      const scope = getTransitionScope(sourceId, event.target, nodes);
      transitions.push({
        scopeId: scope?.id || sourceId,
        scopeLabel: scope?.label || sourceNode.data?.label || sourceId,
        scopeDepth: scope?.depth || 0,
        transitionId: `node-transition-${sourceId}-${index}`,
        edgeId: null,
        event: event.id,
        target: event.target,
        targetLabel: getTransitionNodeDisplayName(targetNode, event.target),
        cond: event.cond || "",
        assignments: getStoredTransitionAssignments(event),
      });
    });

  const eventMap = new Map();
  sourceEvents.forEach((event) => {
    if (
      !isValidScxmlEventDescriptor(event?.id) ||
      event.editorBoundarySynthetic ||
      event.editorImportedSynthetic ||
      event.sourceNodeId ||
      eventMap.has(event.id)
    )
      return;
    eventMap.set(event.id, {
      id: event.id,
      description: event.description || "",
    });
  });
  outgoingEdges.forEach((edge) => {
    const eventId = edge.sourceHandle || edge.label;
    if (!isValidScxmlEventDescriptor(eventId) || eventMap.has(eventId)) return;
    eventMap.set(eventId, { id: eventId, description: "" });
  });

  const availableTargets = nodes
    .filter((node) => canTargetVisualNode(sourceNode, node, nodes))
    .map((node) => {
      const scope = getTransitionScope(sourceId, node.id, nodes);
      return {
        ...toTargetOption(node),
        scopeId: scope?.id || sourceId,
        scopeLabel: scope?.label || sourceNode.data?.label || sourceId,
        scopeDepth: scope?.depth || 0,
      };
    });

  const targetOnlyMode = Boolean(options?.targetOnly);
  const targetOnlyEdgeId = options?.edgeId ? String(options.edgeId) : null;
  const availableTargetIds = availableTargets.map((target) => target.id);
  const drawerTransitions = targetOnlyMode
    ? transitions
        .filter(
          (transition) =>
            !targetOnlyEdgeId || String(transition.edgeId || transition.transitionId) === targetOnlyEdgeId,
        )
        .map((transition) => ({
          ...transition,
          sourceNodeId: sourceId,
          sourceNodeName: getTransitionNodeDisplayName(sourceNode),
          eventDisplayName: transition.event || sourceHandle || "success",
          originalTarget: transition.target || "",
          availableTargetIds,
        }))
    : transitions;

  drawerTransitions.forEach((transition) => {
    const edge = transition.edgeId ? currentEdges.find((candidate) => candidate.id === transition.edgeId) : null;
    traceTransitionEvent("Transition window / individual member", {
      sourceId,
      sourceType: sourceNode.type,
      requestedHandle: sourceHandle,
      edgeId: transition.edgeId,
      event: transition.event,
      displayEvent: transition.eventDisplayName || transition.event,
      targetId: transition.target,
      edgeSourceHandle: edge?.sourceHandle || "",
      boundaryOriginalSourceHandle: edge?.data?.boundaryOriginalSourceHandle || "",
      importedRawEvent: edge?.data?.boundaryImportedRawEvent || "",
    }, isSuspiciousTransitionEvent(transition.event) || isSuspiciousTransitionEvent(transition.eventDisplayName));
  });

  const initialTransition =
    drawerTransitions.find((transition) => options?.edgeId && transition.edgeId === options.edgeId) ||
    drawerTransitions.find(
      (transition) =>
        (!sourceHandle || transition.event === sourceHandle) &&
        (!initialTargetId || transition.target === initialTargetId),
    ) ||
    drawerTransitions.find((transition) => transition.event === sourceHandle) ||
    drawerTransitions[0];

  return {
    isOpen: true,
    sourceNodeId: sourceId,
    sourceNodeName: getTransitionNodeDisplayName(sourceNode),
    sourceEventName: sourceHandle,
    initialTargetId: initialTargetId || initialTransition?.target || "",
    initialTransitionId: initialTransition?.transitionId || null,
    initialFocusSection: options?.focusSection || null,
    candidateTransitions: drawerTransitions,
    sharedContainerExits: getSharedContainerExitsForSkill(sourceId, nodes, currentEdges),
    availableEvents: [...eventMap.values()],
    availableTargets,
    targetOnlyMode,
    containerNodeId: null,
    defaultScope: {
      id: sourceId,
      label: sourceNode.data?.label || sourceNode.id,
      depth: 0,
    },
  };
};
