import { useCallback } from "react";
import { updateSharedSlotBinding, resolveSlotInheritanceOwner } from "../../../utils/sharedSlotBindings.js";
import { getSlotPathFromNode, normalizeSlotPath } from "../../../utils/editorGraph";

/**
 * Slot/declaration mutations that must update skills and the workflow-level
 * #_SLOTS declarations together.
 */
export function useEditorSlotActions({
  nodes,
  slotNodes,
  manualSlots,
  setNodes,
  setManualSlots,
  setSelectedNodeId,
  checkSlotConnection,
  syncSlotsAfterCommit,
}) {
  const updateSlotPath = useCallback(
    (slotNode, nextPath) => {
      if (!slotNode || slotNode.type !== "slot") return false;

      const oldPath = getSlotPathFromNode(slotNode);
      const newPath = normalizeSlotPath(nextPath);
      if (!oldPath || !newPath || oldPath === newPath) return false;
      if (slotNodes.some((node) => normalizeSlotPath(node.data?.path) === newPath &&
        normalizeSlotPath(node.data?.path) !== oldPath)) return false;

      const formattedPath = `/${newPath}`;
      const updateSlotReference = (slot) => {
        if (normalizeSlotPath(slot?.path) !== oldPath) return slot;

        return {
          ...slot,
          path: formattedPath,
          inherited: slot?.inherited
            ? {
                ...slot.inherited,
                xpath: formattedPath,
              }
            : slot?.inherited,
        };
      };

      const updatedNodes = nodes.map((node) => ({
        ...node,
        data: {
          ...node.data,
          inSlots: (node.data?.inSlots || []).map(updateSlotReference),
          outSlots: (node.data?.outSlots || []).map(updateSlotReference),
        },
      }));

      const updatedManualSlots = (manualSlots || []).map((slot) => {
        const declarationPath = normalizeSlotPath(slot?.inherited?.xpath || slot?.path);
        if (declarationPath !== oldPath) return slot;

        return {
          ...slot,
          path: formattedPath,
          inherited: slot?.inherited
            ? {
                ...slot.inherited,
                xpath: formattedPath,
              }
            : slot?.inherited,
        };
      });

      const oldCanonicalSlotNodeId = `slot-${oldPath}`;
      const newCanonicalSlotNodeId = `slot-${newPath}`;
      const updatedSlotNodes = slotNodes.map((candidate) => {
        const isCanonical = candidate.id === oldCanonicalSlotNodeId;
        const isClone = candidate.data?.isSlotClone && candidate.data?.cloneOfNodeId === oldCanonicalSlotNodeId;

        if (!isCanonical && !isClone) return candidate;

        return {
          ...candidate,
          ...(isCanonical ? { id: newCanonicalSlotNodeId } : {}),
          data: {
            ...(candidate.data || {}),
            path: formattedPath,
            label: formattedPath,
            ...(isClone ? { cloneOfNodeId: newCanonicalSlotNodeId } : {}),
          },
        };
      });

      setNodes(updatedNodes);
      setManualSlots(updatedManualSlots);
      setSelectedNodeId(slotNode.data?.isSlotClone ? slotNode.id : newCanonicalSlotNodeId);
      checkSlotConnection(updatedNodes, updatedManualSlots, updatedSlotNodes);
      void syncSlotsAfterCommit?.();
      return true;
    },
    [
      nodes,
      slotNodes,
      manualSlots,
      setNodes,
      setManualSlots,
      setSelectedNodeId,
      checkSlotConnection,
      syncSlotsAfterCommit,
    ],
  );

  const updateSlotInherited = useCallback(
    (slotNode, shouldInherit) => {
      if (!slotNode || slotNode.type !== "slot") return false;

      const path = getSlotPathFromNode(slotNode);
      if (!path) return false;
      const formattedPath = `/${path}`;
      const owner = shouldInherit ? resolveSlotInheritanceOwner(nodes, path) : null;
      const matchingDeclarations = (manualSlots || []).filter(
        (slot) => normalizeSlotPath(slot?.inherited?.xpath || slot?.path) === path,
      );
      const hasDeclaration = matchingDeclarations.length > 0;
      // Inheritance is a property of the XPath. Unbound inherited slots are
      // editor-only metadata; a missing parent declaration is a warning, not
      // a reason to reject the edit or manufacture a fake skill binding.

      const updatedNodes = nodes.map((node) => {
        const stateName = node.data?.fullSkillName || node.data?.label || node.id;

        const updateSlotReference = (slot) => {
          if (normalizeSlotPath(slot?.path) !== path) return slot;

          return {
            ...slot,
            inherited: shouldInherit
              ? {
                  ...(slot?.inherited || {}),
                  state: slot?.inherited?.state || stateName,
                  xpath: formattedPath,
                }
              : null,
          };
        };

        return {
          ...node,
          data: {
            ...node.data,
            inSlots: (node.data?.inSlots || []).map(updateSlotReference),
            outSlots: (node.data?.outSlots || []).map(updateSlotReference),
          },
        };
      });

      const updatedManualSlots = (manualSlots || []).map((slot) => {
        const declarationPath = normalizeSlotPath(slot?.inherited?.xpath || slot?.path);
        if (declarationPath !== path) return slot;

        return {
          ...slot,
          path: formattedPath,
          key: slot?.key || owner?.key || "",
          state: slot?.state || owner?.state || "",
          slotKind: shouldInherit ? "inheritSlot" : "slot",
          inherited: shouldInherit
            ? {
                ...(slot?.inherited || {}),
                state: slot?.inherited?.state || slot?.state || owner?.state || "",
                xpath: formattedPath,
              }
            : null,
        };
      });

      // Only the current workflow's declarations govern its inheritance.
      // A slot derived solely from child requirements still needs a
      // persisted declaration if the user enables inheritSlot here.
      if (shouldInherit && !hasDeclaration) {
        updatedManualSlots.push({
          id: `manual-${crypto.randomUUID()}`,
          path: formattedPath,
          key: "",
          state: "",
          slotKind: "inheritSlot",
          inherited: { xpath: formattedPath },
        });
      }

      setNodes(updatedNodes);
      setManualSlots(updatedManualSlots);
      checkSlotConnection(updatedNodes, updatedManualSlots);
      void syncSlotsAfterCommit?.();
      return true;
    },
    [nodes, manualSlots, setNodes, setManualSlots, checkSlotConnection, syncSlotsAfterCommit],
  );

  const createManualSlot = useCallback(
    (slotData) => {
      const path = normalizeSlotPath(slotData?.path);
      if (!path) return null;
      // Paths name semantic slot definitions, never individual connections.
      if ((manualSlots || []).some((slot) => normalizeSlotPath(slot?.inherited?.xpath || slot?.path) === path) ||
          slotNodes.some((slot) => normalizeSlotPath(slot?.data?.path) === path) ||
          nodes.some((node) => [...(node.data?.inSlots || []), ...(node.data?.outSlots || [])]
            .some((slot) => normalizeSlotPath(slot?.path) === path))) return null;
      const linked = slotData?.linkedSkillSlot;
      const owner = nodes.find((node) => node.id === linked?.nodeId && node.type === "custom");
      const requests = linked?.access === "read" ? owner?.data?.inSlots :
        linked?.access === "write" ? owner?.data?.outSlots : null;
      const index = Number(linked?.slotIndex);
      const request = Number.isInteger(index) && index >= 0 ? requests?.[index] : null;
      if (linked && (!request || owner?.data?.isSkillClone ||
          String(request.type || "").trim() !== String(slotData?.type || "").trim())) return null;
      const formattedPath = `/${path}`;
      const newSlot = {
        id: `unused-slot-${path}`, path: formattedPath,
        key: "", state: "", type: request?.type || slotData?.type || "Unknown",
        slotKind: slotData.isInherited ? "inheritSlot" : "slot",
        inherited: slotData.isInherited ? { xpath: formattedPath } : null,
      };
      const nextManualSlots = [...manualSlots, newSlot];
      let updatedNodes = nodes;
      if (linked) {
        updatedNodes = nodes.map((node) => node.id !== linked.nodeId ? node : {
          ...node,
          data: updateSharedSlotBinding(node.data, linked.access, index, {
            path: formattedPath,
            inherited: slotData.isInherited ? {
              state: node.data?.fullSkillName || node.data?.label || node.id,
              xpath: formattedPath,
            } : null,
          }),
        });
        setNodes(updatedNodes);
      }
      setManualSlots(nextManualSlots);
      checkSlotConnection(updatedNodes, nextManualSlots);
      void syncSlotsAfterCommit?.();
      return newSlot;
    },
    [nodes, slotNodes, manualSlots, setNodes, setManualSlots, checkSlotConnection, syncSlotsAfterCommit],
  );

  return {
    updateSlotPath,
    updateSlotInherited,
    createManualSlot,
  };
}
