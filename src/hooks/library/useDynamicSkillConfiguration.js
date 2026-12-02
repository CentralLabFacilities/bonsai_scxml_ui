import { useCallback, useLayoutEffect, useRef } from "react";

import { normalizeSlotType } from "../../utils/editorGraph.js";
import { fillMissingSharedSlotBindings } from "../../utils/sharedSlotBindings.js";
import { resolveSkillInspectionParams } from "../../utils/skillInspectionParams.js";
import { getConfiguredSkillParameters, reconcileRefreshedSkillEvents, reconcileRefreshedSkillParameters, reconcileRefreshedSlotRequests, removedSkillInterfaceKeys } from "../../utils/skillDefinitionRefresh.js";
import { getLogicalEdgeSourceHandle, getLogicalEdgeSourceId } from "../../utils/transitionSemantics.js";

const reconcileDynamicSlots = (currentSlots = [], requestedSlots = []) =>
  reconcileRefreshedSlotRequests(currentSlots, requestedSlots, normalizeSlotType);

const getParameterSnapshot = (params) =>
  new Map(
    Object.entries(params).map(([key, value]) => {
      // Match useSkillDefinitions' API normalization, not editor formatting.
      if (typeof value !== "string") return [key, value];
      const trimmed = value.trim();
      const first = trimmed[0];
      const last = trimmed[trimmed.length - 1];
      const normalized =
        trimmed.length >= 2 && (first === '"' || first === "'") && last === first
          ? trimmed.slice(1, -1).replace(/\\([\\'"])/g, "$1")
          : trimmed;
      return [key, normalized];
    }),
  );

const parametersMatch = (expected, parameterList) => {
  const current = getParameterSnapshot(getConfiguredSkillParameters(parameterList));
  return (
    expected.size === current.size &&
    [...expected].every(([key, value]) => current.has(key) && Object.is(current.get(key), value))
  );
};

const getNodeIdentity = (node) => [
  node.type,
  node.data?.fullSkillName,
  node.data?.src,
  node.data?.isSkillClone,
  node.data?.isStateClone,
  node.data?.cloneOfNodeId,
  node.data?.scxmlStateId,
];

/**
 * Keeps a skill node in sync with the parameterized Bonsai skill definition.
 *
 * Parameter changes can alter exit events, requested slots, parameters, and
 * sensor/actuator metadata. This hook owns that asynchronous reconciliation
 * and discards stale API responses when the user edits a skill repeatedly.
 */
export function useDynamicSkillConfiguration({
  getDocumentSnapshot,
  getActiveDocumentIdentity,
  setNodes,
  setEdges,
  fetchSkillData,
  checkSlotConnection,
  syncStateConfigurationAfterCommit,
  syncTransitionsForSource,
}) {
  const requestVersionsRef = useRef(new Map());
  const requestSequenceRef = useRef(0);
  const mountedRef = useRef(false);
  const pendingSlotsRef = useRef(new Map());
  const slotFrameRef = useRef(null);
  const callbacksRef = useRef(null);

  useLayoutEffect(() => {
    callbacksRef.current = { checkSlotConnection, syncStateConfigurationAfterCommit, syncTransitionsForSource };
  }, [checkSlotConnection, syncStateConfigurationAfterCommit, syncTransitionsForSource]);

  useLayoutEffect(() => {
    mountedRef.current = true;
    const requestVersions = requestVersionsRef.current;
    const pendingSlots = pendingSlotsRef.current;
    return () => {
      mountedRef.current = false;
      requestVersions.clear();
      pendingSlots.clear();
      const frame = slotFrameRef.current;
      slotFrameRef.current = null;
      if (frame) window.cancelAnimationFrame(frame.id);
      // Never reset the sequence: effect replay must not revive old requests.
    };
  }, []);

  const isCurrentRequest = useCallback(
    (request, node) =>
      mountedRef.current &&
      requestVersionsRef.current.get(request.nodeId) === request.version &&
      getActiveDocumentIdentity() === request.documentIdentity &&
      Boolean(node) &&
      getNodeIdentity(node).every((value, index) => Object.is(value, request.nodeIdentity[index])) &&
      parametersMatch(request.parameters, node.data?.params || []),
    [getActiveDocumentIdentity],
  );

  const scheduleSlotRebuild = useCallback(
    (request) => {
      pendingSlotsRef.current.set(request.nodeId, request);
      if (slotFrameRef.current) return;
      const frame = { id: null };
      slotFrameRef.current = frame;
      frame.id = window.requestAnimationFrame(() => {
        if (slotFrameRef.current !== frame) return;
        slotFrameRef.current = null;
        const pending = [...pendingSlotsRef.current.values()];
        pendingSlotsRef.current.clear();
        const current = getDocumentSnapshot();
        const nodeById = new Map();
        for (const node of current.nodes) {
          if (!nodeById.has(node.id)) nodeById.set(node.id, node);
        }
        const shouldRebuild = pending.some((work) => isCurrentRequest(work, nodeById.get(work.nodeId)));
        for (const work of pending) {
          if (requestVersionsRef.current.get(work.nodeId) === work.version)
            requestVersionsRef.current.delete(work.nodeId);
        }
        if (shouldRebuild) {
          callbacksRef.current.checkSlotConnection(
            current.nodes,
            current.manualSlots,
            current.slotNodes,
            current.slotEdges,
          );
        }
      });
    },
    [getDocumentSnapshot, isCurrentRequest],
  );

  const updateEventsFromParameters = useCallback(
    async (nodeId, parameterOverride = null, { removedParameter = false } = {}) => {
      if (!mountedRef.current) return;
      const documentIdentity = getActiveDocumentIdentity();
      const node = getDocumentSnapshot().nodes.find((candidate) => candidate.id === nodeId);
      if (!node) return;

      const fullSkillName = String(node.data?.fullSkillName || "").split("#")[0];
      if (!fullSkillName) return;

      const parameterList = Array.isArray(parameterOverride) ? parameterOverride : node.data?.params || [];

      const rawParams = getConfiguredSkillParameters(parameterList);
      const document = getDocumentSnapshot();
      const { params, unresolved } = resolveSkillInspectionParams(
        rawParams,
        [...(document.inheritedGlobalDataModel || []), ...(document.globalDataModel || [])],
        parameterList,
      );
      // The inspection endpoint accepts concrete Java configuration
      // values, not SCXML expressions. Never send @variable as a literal
      // or fall back to the no-parameter slot definition for an unknown
      // runtime value. The saved SCXML reference stays untouched.
      if (unresolved.length) {
        console.warn(
          `Cannot preview conditional slots for ${fullSkillName}: ` +
            `runtime variable values are unknown (${unresolved.join(", ")}).`,
        );
        // This is not a successful inspection; keep previous unused-key
        // findings, if any, rather than inventing new ones.
        return false;
      }

      const requestVersions = requestVersionsRef.current;
      const requestVersion = ++requestSequenceRef.current;
      requestVersions.set(nodeId, requestVersion);
      const request = {
        nodeId,
        version: requestVersion,
        documentIdentity,
        nodeIdentity: getNodeIdentity(node),
        parameters: getParameterSnapshot(rawParams),
      };

      try {
        const data = await fetchSkillData(fullSkillName, params, { fallbackToBase: false });
        const currentNodes = getDocumentSnapshot().nodes;
        const currentNode = currentNodes.find((candidate) => candidate.id === nodeId);
        if (!isCurrentRequest(request, currentNode)) return;

        if (!data || data.error) {
          // No successful inspection means we cannot assert that any key is
          // unused. Preserve configured values and all existing interfaces.
          setNodes(currentNodes.map((candidate) => candidate.id !== nodeId ? candidate : {
            ...candidate,
            data: {
              ...candidate.data,
              configurationError: data?.error || "Skill inspection unavailable",
              params: (candidate.data?.params || []).map((param) => param.manual
                ? { ...param, unused: null } : param),
            },
          }));
          return false;
        }

        // A deletion changes the dynamic interface only if the *new* complete
        // inspection no longer requests a previously exposed slot/event. Do
        // not infer dependencies from parameter names or touch semantic slots.
        const removedInputs = removedParameter
          ? removedSkillInterfaceKeys(currentNode.data?.inSlots || [], data.inSlots)
          : new Set();
        const removedOutputs = removedParameter
          ? removedSkillInterfaceKeys(currentNode.data?.outSlots || [], data.outSlots)
          : new Set();
        const removedEvents = removedParameter
          ? removedSkillInterfaceKeys(currentNode.data?.events || [], data.events)
          : new Set();
        const remainingIn = (currentNode.data?.inSlots || []).filter((entry) => !removedInputs.has(entry?.key));
        const remainingOut = (currentNode.data?.outSlots || []).filter((entry) => !removedOutputs.has(entry?.key));
        const remainingEvents = (currentNode.data?.events || []).filter((entry) => !removedEvents.has(entry?.id));
        let nextEvents = remainingEvents;
        if (Array.isArray(data.events)) {
          const linkedHandles = getDocumentSnapshot()
            .edges.filter((edge) => getLogicalEdgeSourceId(edge) === nodeId && !removedEvents.has(getLogicalEdgeSourceHandle(edge)))
            .map(getLogicalEdgeSourceHandle);
          nextEvents = reconcileRefreshedSkillEvents(remainingEvents, data.events, linkedHandles);
        }

        const nextInSlots = Array.isArray(data.inSlots)
          ? reconcileDynamicSlots(remainingIn, data.inSlots)
          : currentNode.data?.inSlots || [];
        const nextOutSlots = Array.isArray(data.outSlots)
          ? reconcileDynamicSlots(remainingOut, data.outSlots)
          : currentNode.data?.outSlots || [];
        const nextParams = Array.isArray(data.params)
          ? reconcileRefreshedSkillParameters(currentNode.data?.params || [], data.params)
          : (currentNode.data?.params || []).map((param) => param.manual ? { ...param, unused: null } : param);
        const updatedNodes = currentNodes.map((candidate) => {
          if (candidate.id !== nodeId) return candidate;
          return {
            ...candidate,
            data: {
              ...candidate.data,
              configurationError: null,
              events: nextEvents,
              sensors: data.sensors !== undefined ? data.sensors : candidate.data?.sensors || [],
              actuators:
                data.actuator !== undefined
                  ? data.actuator
                  : data.actuators !== undefined
                    ? data.actuators
                    : candidate.data?.actuators || [],
              ...fillMissingSharedSlotBindings({ inSlots: nextInSlots, outSlots: nextOutSlots }),
              params: nextParams,
            },
          };
        });

        // Rebase onto the live model, outside any replayable state updater.
        setNodes(updatedNodes);
        if (removedEvents.size) {
          setEdges((currentEdges) => currentEdges.filter((edge) =>
            getLogicalEdgeSourceId(edge) !== nodeId || !removedEvents.has(getLogicalEdgeSourceHandle(edge))));
        }
        scheduleSlotRebuild({ ...request, parameters: getParameterSnapshot(getConfiguredSkillParameters(nextParams)) });
        // Await persistence so an explicit multi-skill refresh can
        // serialize native SCXML updates and report failures.
        await callbacksRef.current.syncStateConfigurationAfterCommit(nodeId);
        if (removedEvents.size) await callbacksRef.current.syncTransitionsForSource(nodeId);
        return true;
      } catch (error) {
        if (
          mountedRef.current &&
          requestVersions.get(nodeId) === requestVersion &&
          getActiveDocumentIdentity() === documentIdentity
        )
          console.error("Error updating skill from parameters:", error);
        return false;
      } finally {
        if (
          requestVersions.get(nodeId) === requestVersion &&
          pendingSlotsRef.current.get(nodeId)?.version !== requestVersion
        )
          requestVersions.delete(nodeId);
      }
    },
    [getDocumentSnapshot, getActiveDocumentIdentity, setNodes, setEdges, fetchSkillData, isCurrentRequest, scheduleSlotRebuild],
  );

  return {
    updateEventsFromParameters,
  };
}
