import { useCallback } from "react";
import { MarkerType } from "@xyflow/react";
import {
  SLOT_CONNECTION_COLORS,
  createEditorNodeIndex,
  getSlotEdgeEndpoints,
  isKnownSlotType,
  normalizeSlotPath,
} from "../../utils/editorGraph";
import { getAbsoluteNodePosition, getNodeSize } from "../../utils/editorGeometry";
import { measureEditorTask } from "../../utils/editorPerf.js";
import { slotDebug, isSlotDebugEnabled, summarizeSlotGraphState } from "../../utils/slotDebug.js";

const isSlotCloneNode = (node) =>
  Boolean(node?.type === "slot" && node?.data?.isSlotClone && node?.data?.cloneOfNodeId);

export function useSlotGraph({ updateGraph, getDocumentSnapshot }) {
  const checkSlotConnection = useCallback(
    (customNodes = null, customManualSlots = null, customSlotNodes = null, customSlotEdges = null) => {
      const metrics = {};
      return measureEditorTask("slot graph rebuild", () => {
      // Always read the live document. Capturing nodes/slots from React's
      // render would recreate this callback on every drag frame and cause
      // downstream hooks to rebind otherwise unchanged editor actions.
      const live = getDocumentSnapshot();
      const targetNodes = Array.isArray(customNodes) ? customNodes : live.nodes;
      const activeManualSlots = customManualSlots !== null ? customManualSlots : live.manualSlots;
      const activeSlotNodes = Array.isArray(customSlotNodes) ? customSlotNodes : live.slotNodes;
      const activeSlotEdges = Array.isArray(customSlotEdges) ? customSlotEdges : live.slotEdges;
      if (isSlotDebugEnabled()) {
        slotDebug("rebuild.inputs", {
          custom: { nodes: Array.isArray(customNodes), manualSlots: customManualSlots !== null,
            slotNodes: Array.isArray(customSlotNodes), slotEdges: Array.isArray(customSlotEdges) },
          live: summarizeSlotGraphState(live),
          effective: summarizeSlotGraphState({ nodes: targetNodes, manualSlots: activeManualSlots,
            slotNodes: activeSlotNodes, slotEdges: activeSlotEdges }),
        });
      }
      metrics.states = targetNodes?.length || 0;
      if (!targetNodes?.length && !activeManualSlots?.length) {
        slotDebug("rebuild.cleared-empty-input", {
          nodeCount: targetNodes?.length || 0, manualSlotCount: activeManualSlots?.length || 0,
        });
        updateGraph(({ slotNodes: currentSlotNodes, slotEdges: currentSlotEdges }) =>
          currentSlotNodes.length || currentSlotEdges.length ? { slotNodes: [], slotEdges: [] } : null,
        );
        return;
      }

      const usedPaths = new Map();
      const existingSlotNodeById = new Map((activeSlotNodes || []).map((node) => [node.id, node]));

      // The current machine's inheritance status must come from the current
      // SCXML's own #_SLOTS declarations. Child-machine inheritSlot metadata
      // must never make a normal parent <slot> look like an <inheritSlot>.
      const currentMachineDeclarations = new Map();
      (activeManualSlots || []).forEach((slot) => {
        const cleanPath = normalizeSlotPath(slot?.inherited?.xpath || slot?.path);
        if (!cleanPath) return;

        const existing = currentMachineDeclarations.get(cleanPath) || {
          declared: false,
          inherited: null,
        };
        const isInheritedDeclaration = slot?.slotKind === "inheritSlot" || Boolean(slot?.inherited);

        currentMachineDeclarations.set(cleanPath, {
          declared: true,
          inherited:
            existing.inherited ||
            (isInheritedDeclaration
              ? slot?.inherited || {
                  state: slot?.state || "",
                  xpath: `/${cleanPath}`,
                }
              : null),
        });
      });

      const registerSlotUsage = (s, options = {}) => {
        const cleanPath = normalizeSlotPath(s.path);
        if (!cleanPath) return;
        const existing = usedPaths.get(cleanPath) || {};
        // These collections are local to this rebuild; reuse them as accesses
        // arrive instead of copying all previous accessors for each skill.
        // A shared slot otherwise incurs quadratic work in its user count.
        const requiredByChildren = existing.requiredByChildren || [];

        if (options.requiredByChild) {
          const requirement = options.requiredByChild;
          const duplicate = requiredByChildren.some(
            (entry) =>
              entry?.childNodeId === requirement.childNodeId &&
              entry?.access === requirement.access &&
              entry?.slotKey === requirement.slotKey &&
              entry?.slotPath === requirement.slotPath &&
              entry?.skillNodeId === requirement.skillNodeId &&
              entry?.skillName === requirement.skillName &&
              JSON.stringify(entry?.subMachinePath || []) === JSON.stringify(requirement.subMachinePath || []),
          );

          if (!duplicate) {
            requiredByChildren.push(requirement);
          }
        }

        const declaration = currentMachineDeclarations.get(cleanPath);
        let currentMachineInherited = existing.currentMachineInherited || null;

        if (!options.requiredByChild) {
          if (declaration?.declared) {
            // Explicit current-machine declarations are authoritative.
            // A normal <slot> therefore stays normal even if a child
            // machine has an <inheritSlot> with the same xpath.
            currentMachineInherited = declaration.inherited || null;
          } else if (!currentMachineInherited && s.inherited) {
            // Backwards compatibility for editor-created/legacy slots
            // which may not yet have a separate declaration entry.
            currentMachineInherited = s.inherited;
          }
        }

        const accessNodeIds = existing.accessNodeIds || new Set();
        if (options.accessNodeId) {
          accessNodeIds.add(options.accessNodeId);
        }

        usedPaths.set(cleanPath, {
          // Known parent types win over child metadata. Resolved child
          // metadata can fill Unknown without rewriting the declaration
          // or enabling unresolved child/skill request handles.
          type: options.requiredByChild
            ? isKnownSlotType(existing.type)
              ? existing.type
              : isKnownSlotType(existingSlotNodeById.get(`slot-${cleanPath}`)?.data?.slotType)
                ? existingSlotNodeById.get(`slot-${cleanPath}`).data.slotType
                : isKnownSlotType(s.type)
                  ? s.type
                  : existing.type || s.type || "Unknown"
            : isKnownSlotType(existing.type)
              ? existing.type
              : s.type || existing.type || "Unknown",
          // Keep the two inheritance directions independent:
          // - currentMachineInherited: this workflow itself declares the
          //   path as <inheritSlot> and receives it from its own parent.
          // - requiredByChildren: one or more sourced child state machines
          //   declare the same path as <inheritSlot>.
          // A path may legitimately have BOTH properties at the same time.
          currentMachineInherited,
          // Keep the legacy field for older code / persisted state.
          inherited: currentMachineInherited,
          requiredByChildren,
          accessNodeIds,
        });
      };

      (activeManualSlots || []).forEach((slot) =>
        registerSlotUsage({
          ...slot,
          path: slot?.inherited?.xpath || slot?.path,
        }),
      );
      targetNodes.forEach((node) => {
        (node.data.inSlots || []).forEach((slot) => {
          if (slot?.definitionMissing) return;
          registerSlotUsage(slot, { accessNodeId: node.id });
        });
        (node.data.outSlots || []).forEach((slot) => {
          if (slot?.definitionMissing) return;
          registerSlotUsage(slot, { accessNodeId: node.id });
        });
      });

      targetNodes.forEach((node) => {
        if (node.type === "submachine") {
          (node.data.inheritedSlots || []).forEach((slot) => {
            const concreteSkillAccesses = Array.isArray(slot.skillAccesses) ? slot.skillAccesses : [];
            const requirements = concreteSkillAccesses.length > 0 ? concreteSkillAccesses : [null];

            requirements.forEach((skillAccess) => {
              registerSlotUsage(
                {
                  path: slot.path,
                  type: slot.type || "Unknown",
                },
                {
                  accessNodeId: node.id,
                  requiredByChild: {
                    childNodeId: node.id,
                    childLabel: node.data?.label || node.data?.fullSkillName || "Sub-state machine",
                    access: slot.access || "inherit",
                    slotKey: skillAccess?.key || slot.key || "",
                    slotPath: slot.path || "",
                    skillNodeId: skillAccess?.skillNodeId || null,
                    skillName: skillAccess?.skillName || null,
                    subMachinePath: Array.isArray(skillAccess?.subMachinePath)
                      ? skillAccess.subMachinePath
                      : Array.isArray(slot.subMachinePath) ? slot.subMachinePath : [],
                    description: skillAccess?.description || slot.description || "",
                    type: slot.type || "Unknown",
                  },
                },
              );
            });
          });
        }
      });

      metrics.slots = usedPaths.size;
      const generatedSlotNodes = [];
      let index = 0;
      // A binding's array index is also used by its React Flow handle, but it
      // is NOT its identity. Removing an earlier binding shifts the indices.
      // Match the surviving binding before reusing edge IDs, clone endpoints,
      // selection and control points; otherwise they can migrate to the wrong
      // slot after a delete/reorder. Keep index matching only as a legacy
      // fallback for edits that change a binding's XPath or key.
      const existingSlotEdgesByGroup = new Map();
      (activeSlotEdges || []).forEach((edge) => {
        if (edge.data?.edgeKind !== "slot") return;
        const isSubMachine = edge.data?.subMachineInherited === true;
        const ownerId = isSubMachine
          ? edge.data?.subMachineNodeId || edge.data?.skillNodeId ||
            (edge.data?.access === "read" ? edge.target : edge.source)
          : edge.data?.skillNodeId || (edge.data?.access === "read" ? edge.target : edge.source);
        const group = `${isSubMachine ? "sub" : "skill"}:${ownerId}:${edge.data?.access || ""}`;
        if (!existingSlotEdgesByGroup.has(group)) existingSlotEdgesByGroup.set(group, []);
        existingSlotEdgesByGroup.get(group).push(edge);
      });

      const matchExistingEdges = (group, bindings, indexField) => {
        const candidates = existingSlotEdgesByGroup.get(group) || [];
        const matches = new Array(bindings.length).fill(null);
        const used = new Set();
        const active = bindings
          .map((binding, index) => ({
            index,
            path: normalizeSlotPath(binding?.path),
            key: String(binding?.key || ""),
          }))
          .filter(({ path }) => Boolean(path));

        const match = (predicate, sameIndexOnly = false) => {
          active.forEach(({ index, path, key }) => {
            if (matches[index]) return;
            let chosen = null;
            for (const edge of candidates) {
              if (used.has(edge) || !predicate(edge, { path, key })) continue;
              if (Number(edge.data?.[indexField]) === index) {
                chosen = edge;
                break;
              }
              if (!sameIndexOnly && !chosen) chosen = edge;
            }
            if (!chosen) return;
            matches[index] = chosen;
            used.add(chosen);
          });
        };

        // Existing (new-format) edges retain the binding's skill key. Legacy
        // edges lack slotKey, so fall back to XPath and then the old index.
        match((edge, binding) =>
          Boolean(binding.key) && edge.data?.slotKey === binding.key &&
          normalizeSlotPath(edge.data?.path) === binding.path,
        );
        match((edge, binding) => Boolean(binding.key) && edge.data?.slotKey === binding.key);
        match((edge, binding) => normalizeSlotPath(edge.data?.path) === binding.path);
        // Index fallback is safe for legacy edges without a recorded key,
        // or for bindings whose key remained the same. Do not borrow the
        // visual layout of a deleted binding for an unrelated new key/path.
        match((edge, binding) =>
          !edge.data?.slotKey || !binding.key || edge.data.slotKey === binding.key,
        true);
        return matches;
      };

      // Reuse one hierarchy index across all slot placement calculations.
      // Nested graphs previously searched the entire node array once for
      // every ancestor of every slot accessor and every layout node.
      const graphIndex = createEditorNodeIndex(targetNodes);
      const targetNodeById = graphIndex.byId;
      const slotSpawnCountByAnchor = new Map();
      const getAccessAnchoredSlotPosition = (accessNodeIds = []) => {
        const accessors = accessNodeIds.map((nodeId) => targetNodeById.get(nodeId)).filter(Boolean);
        if (accessors.length === 0) return null;

        let minLeft = Infinity;
        let maxRight = -Infinity;
        let maxBottom = -Infinity;
        accessors.forEach((node) => {
          const absolute = getAbsoluteNodePosition(node, targetNodes, graphIndex);
          const size = getNodeSize(node);
          minLeft = Math.min(minLeft, absolute.x);
          maxRight = Math.max(maxRight, absolute.x + size.width);
          maxBottom = Math.max(maxBottom, absolute.y + size.height);
        });

        if (!Number.isFinite(minLeft) || !Number.isFinite(maxRight) || !Number.isFinite(maxBottom)) {
          return null;
        }

        const anchorKey = [...accessNodeIds].sort().join("|");
        const spawnIndex = slotSpawnCountByAnchor.get(anchorKey) || 0;
        slotSpawnCountByAnchor.set(anchorKey, spawnIndex + 1);
        const estimatedSlotWidth = 190;
        const groupCenterX = (minLeft + maxRight) / 2;

        return {
          x: groupCenterX - estimatedSlotWidth / 2 + (spawnIndex % 3) * 205,
          y: maxBottom + 320 + Math.floor(spawnIndex / 3) * 125,
        };
      };

      // Almost every rebuild reuses persisted slot positions. Only calculate
      // whole-workflow bounds when an unpositioned slot also has no skill
      // accessor to anchor it. This keeps expensive nested geometry out of
      // the common case, without changing initial placement.
      let fallbackBounds = null;
      const getFallbackPosition = (slotIndex) => {
        if (!fallbackBounds) {
          let minX = Infinity;
          let maxBottom = -Infinity;
          targetNodes.forEach((node) => {
            if (node.type === "parallelLane") return;
            const absolute = getAbsoluteNodePosition(node, targetNodes, graphIndex);
            const size = getNodeSize(node);
            minX = Math.min(minX, absolute.x);
            maxBottom = Math.max(maxBottom, absolute.y + size.height);
          });
          fallbackBounds = {
            x: Number.isFinite(minX) ? minX : 380,
            y: Number.isFinite(maxBottom) ? maxBottom + 340 : 120,
          };
        }
        return {
          x: fallbackBounds.x + (slotIndex % 3) * 220,
          y: fallbackBounds.y + Math.floor(slotIndex / 3) * 140,
        };
      };

      usedPaths.forEach(
        ({ type, inherited, currentMachineInherited, requiredByChildren = [], accessNodeIds = [] }, path) => {
          const slotNodeId = `slot-${path}`;
          const existingSlotNode = existingSlotNodeById.get(slotNodeId);

          const generated = {
            ...existingSlotNode,
            id: slotNodeId,
            position: existingSlotNode?.position ||
              getAccessAnchoredSlotPosition([...accessNodeIds]) || getFallbackPosition(index),
            type: "slot",
            data: {
              ...existingSlotNode?.data,
              path: `/${path}`,
              label: `/${path}`,
              slotType: type,
              currentMachineInherited: Boolean(currentMachineInherited || inherited),
              inherited: Boolean(currentMachineInherited || inherited),
              slotKind: currentMachineInherited || inherited ? "inheritSlot" : undefined,
              inheritedFrom: (currentMachineInherited || inherited)?.state || "",
              requiredByChild: requiredByChildren.length > 0,
              requiredByChildren,
            },
          };
          // These flags were derived from the same manual declarations and
          // child requirements checked by isSlotDeletionProtected(). Scanning
          // every skill/sub-SM again for each slot was O(slots × states).
          generated.deletable = !(
            currentMachineInherited || inherited || requiredByChildren.length > 0
          );
          generatedSlotNodes.push(generated);

          index++;
        },
      );

      // Slot clones are visual aliases of the same semantic slot. Keep them
      // whenever their canonical slot still exists and refresh their display
      // data from that canonical node so path/type/inheritance stay in sync.
      const canonicalSlotNodeById = new Map(generatedSlotNodes.map((node) => [node.id, node]));
      const existingSlotClones = (activeSlotNodes || []).filter(isSlotCloneNode);

      existingSlotClones.forEach((cloneNode) => {
        const canonicalNode = canonicalSlotNodeById.get(cloneNode.data?.cloneOfNodeId);
        if (!canonicalNode) return;

        generatedSlotNodes.push({
          ...cloneNode,
          type: "slot",
          deletable: true,
          data: {
            ...cloneNode.data,
            ...canonicalNode.data,
            isSlotClone: true,
            cloneOfNodeId: canonicalNode.id,
          },
        });
      });

      const resolveVisualSlotNodeId = (existingEdge, canonicalSlotNodeId) => {
        const existingTargetId =
          existingEdge?.data?.slotNodeId ||
          (existingEdge?.data?.access === "read" ? existingEdge?.source : existingEdge?.target);
        if (!existingTargetId || existingTargetId === canonicalSlotNodeId) {
          return canonicalSlotNodeId;
        }

        const existingTarget = existingSlotNodeById.get(existingTargetId);
        if (isSlotCloneNode(existingTarget) && existingTarget.data?.cloneOfNodeId === canonicalSlotNodeId) {
          return existingTargetId;
        }

        return canonicalSlotNodeId;
      };

      // Reuse unchanged slot-node objects instead of replacing the complete
      // slot graph every time one skill/parameter changes. React Flow can then
      // rerender only the paths whose declaration/type actually changed.
      const reconcileSlotNodes = (currentSlotNodes) => {
        const currentById = new Map(currentSlotNodes.map((node) => [node.id, node]));
        let changed = currentSlotNodes.length !== generatedSlotNodes.length;

        const next = generatedSlotNodes.map((generated) => {
          const current = currentById.get(generated.id);
          if (!current) {
            changed = true;
            return generated;
          }

          const currentRequirements = current.data?.requiredByChildren || [];
          const nextRequirements = generated.data?.requiredByChildren || [];
          const requirementsEqual =
            currentRequirements.length === nextRequirements.length &&
            currentRequirements.every((entry, index) => {
              const nextEntry = nextRequirements[index];
              return (
                entry?.childNodeId === nextEntry?.childNodeId &&
                entry?.childLabel === nextEntry?.childLabel &&
                entry?.access === nextEntry?.access &&
                entry?.slotKey === nextEntry?.slotKey &&
                entry?.slotPath === nextEntry?.slotPath &&
                entry?.skillNodeId === nextEntry?.skillNodeId &&
                entry?.skillName === nextEntry?.skillName &&
                entry?.description === nextEntry?.description &&
                entry?.type === nextEntry?.type &&
                JSON.stringify(entry?.subMachinePath || []) === JSON.stringify(nextEntry?.subMachinePath || [])
              );
            });

          const equivalent =
            current.type === generated.type &&
            current.deletable === generated.deletable &&
            current.position?.x === generated.position?.x &&
            current.position?.y === generated.position?.y &&
            current.data?.path === generated.data?.path &&
            current.data?.label === generated.data?.label &&
            current.data?.slotType === generated.data?.slotType &&
            Boolean(current.data?.currentMachineInherited) === Boolean(generated.data?.currentMachineInherited) &&
            Boolean(current.data?.inherited) === Boolean(generated.data?.inherited) &&
            current.data?.slotKind === generated.data?.slotKind &&
            current.data?.inheritedFrom === generated.data?.inheritedFrom &&
            Boolean(current.data?.requiredByChild) === Boolean(generated.data?.requiredByChild) &&
            Boolean(current.data?.isSlotClone) === Boolean(generated.data?.isSlotClone) &&
            current.data?.cloneOfNodeId === generated.data?.cloneOfNodeId &&
            requirementsEqual;

          if (equivalent) return current;
          changed = true;
          return generated;
        });

        return changed ? next : currentSlotNodes;
      };

      const newSlotEdges = [];
      // Old index-derived IDs may already belong to a surviving binding that
      // moved to another index. Reserve them before assigning IDs to new
      // bindings, including multiple keys referencing the same XPath.
      const reservedEdgeIds = new Set((activeSlotEdges || []).map((edge) => edge.id));
      const newEdgeIds = new Set();
      const allocateSlotEdgeId = (baseId) => {
        let id = baseId;
        let suffix = 1;
        while (reservedEdgeIds.has(id) || newEdgeIds.has(id)) {
          id = `${baseId}-${suffix++}`;
        }
        newEdgeIds.add(id);
        return id;
      };
      targetNodes.forEach((node) => {
        const readMatches = matchExistingEdges(`skill:${node.id}:read`, node.data.inSlots || [], "slotIndex");
        const writeMatches = matchExistingEdges(`skill:${node.id}:write`, node.data.outSlots || [], "slotIndex");
        (node.data.inSlots || []).forEach((inslot, inIndex) => {
          if (inslot.path && inslot.path.trim() !== "") {
            const cleanPath = normalizeSlotPath(inslot.path);
            const slotNodeId = `slot-${cleanPath}`;
            const existingReadEdge = readMatches[inIndex];

            const visualSlotNodeId = resolveVisualSlotNodeId(existingReadEdge, slotNodeId);

            newSlotEdges.push({
              ...existingReadEdge,
              id: existingReadEdge?.id || allocateSlotEdgeId(`edge-read-${slotNodeId}-${node.id}-${inIndex}`),
              ...getSlotEdgeEndpoints(node.id, visualSlotNodeId, "read", `slot-skill-read-${inIndex}`),
              type: "smartTransition",
              selected: Boolean(existingReadEdge?.selected),
              style: {
                stroke: SLOT_CONNECTION_COLORS.read,
                strokeWidth: 1.7,
                strokeDasharray: "5 5",
              },
              markerEnd: {
                type: MarkerType.ArrowClosed,
                color: SLOT_CONNECTION_COLORS.read,
              },
              data: {
                ...existingReadEdge?.data,
                edgeKind: "slot",
                access: "read",
                slotIndex: inIndex,
                slotKey: String(inslot.key || ""),
                path: cleanPath,
                skillNodeId: node.id,
                slotNodeId: visualSlotNodeId,
                canonicalSlotNodeId: slotNodeId,
                controlPoints: existingReadEdge?.data?.controlPoints || [],
              },
            });
          }
        });

        (node.data.outSlots || []).forEach((outslot, outIndex) => {
          if (outslot.path && outslot.path.trim() !== "") {
            const cleanPath = normalizeSlotPath(outslot.path);
            const slotNodeId = `slot-${cleanPath}`;
            const existingWriteEdge = writeMatches[outIndex];

            const visualSlotNodeId = resolveVisualSlotNodeId(existingWriteEdge, slotNodeId);

            newSlotEdges.push({
              ...existingWriteEdge,
              id: existingWriteEdge?.id || allocateSlotEdgeId(`edge-write-${node.id}-${slotNodeId}-${outIndex}`),
              ...getSlotEdgeEndpoints(node.id, visualSlotNodeId, "write", `slot-skill-write-${outIndex}`),
              type: "smartTransition",
              selected: Boolean(existingWriteEdge?.selected),
              style: {
                stroke: SLOT_CONNECTION_COLORS.write,
                strokeWidth: 1.7,
                strokeDasharray: "5 5",
              },
              markerEnd: {
                type: MarkerType.ArrowClosed,
                color: SLOT_CONNECTION_COLORS.write,
              },
              data: {
                ...existingWriteEdge?.data,
                edgeKind: "slot",
                access: "write",
                slotIndex: outIndex,
                slotKey: String(outslot.key || ""),
                path: cleanPath,
                skillNodeId: node.id,
                slotNodeId: visualSlotNodeId,
                canonicalSlotNodeId: slotNodeId,
                controlPoints: existingWriteEdge?.data?.controlPoints || [],
              },
            });
          }
        });

        if (node.type === "submachine") {
          const inheritedSlots = node.data.inheritedSlots || [];
          const readInheritedMatches = matchExistingEdges(
            `sub:${node.id}:read`,
            inheritedSlots.map((slot) => (slot?.access === "read" ? slot : null)),
            "inheritIndex",
          );
          const writeInheritedMatches = matchExistingEdges(
            `sub:${node.id}:write`,
            inheritedSlots.map((slot) => (slot?.access === "write" ? slot : null)),
            "inheritIndex",
          );
          inheritedSlots.forEach((slot, inheritIndex) => {
            if (!["read", "write"].includes(slot?.access) || !slot?.path || !String(slot.path).trim()) {
              return;
            }

            const access = slot.access;
            const cleanPath = normalizeSlotPath(slot.path);
            const slotNodeId = `slot-${cleanPath}`;
            const handleId = `slot-submachine-${access}-${inheritIndex}`;
            const existingInheritedEdge = (access === "read" ? readInheritedMatches : writeInheritedMatches)[inheritIndex];

            const visualSlotNodeId = resolveVisualSlotNodeId(existingInheritedEdge, slotNodeId);

            newSlotEdges.push({
              ...existingInheritedEdge,
              deletable: false,
              id: existingInheritedEdge?.id ||
                allocateSlotEdgeId(`edge-inherited-${access}-${node.id}-${inheritIndex}-${slotNodeId}`),
              ...getSlotEdgeEndpoints(node.id, visualSlotNodeId, access, handleId),
              type: "smartTransition",
              selected: Boolean(existingInheritedEdge?.selected),
              style: {
                stroke: SLOT_CONNECTION_COLORS[access],
                strokeWidth: 1.7,
                strokeDasharray: "5 5",
              },
              markerEnd: {
                type: MarkerType.ArrowClosed,
                color: SLOT_CONNECTION_COLORS[access],
              },
              data: {
                ...existingInheritedEdge?.data,
                edgeKind: "slot",
                access,
                path: cleanPath,
                slotNodeId: visualSlotNodeId,
                canonicalSlotNodeId: slotNodeId,
                subMachineInherited: true,
                subMachineNodeId: node.id,
                skillNodeId: node.id,
                inheritIndex,
                slotKey: String(slot.key || ""),
                controlPoints: existingInheritedEdge?.data?.controlPoints || [],
              },
            });
          });
        }
      });

      metrics.connections = newSlotEdges.length;
      // Same principle for slot edges: preserve object identity for every
      // unaffected skill-slot connection and completely skip the state update
      // when the rebuilt graph is equivalent. This makes parameter-driven
      // slot exposure/removal much cheaper on larger workflows.
      const reconcileSlotEdges = (currentSlotEdges) => {
        const currentById = new Map(currentSlotEdges.map((edge) => [edge.id, edge]));
        let changed = currentSlotEdges.length !== newSlotEdges.length;

        const next = newSlotEdges.map((generated) => {
          const current = currentById.get(generated.id);
          if (!current) {
            changed = true;
            return generated;
          }

          const currentPoints = current.data?.controlPoints || [];
          const nextPoints = generated.data?.controlPoints || [];
          const controlPointsEqual =
            currentPoints.length === nextPoints.length &&
            currentPoints.every((point, index) => {
              const nextPoint = nextPoints[index];
              return point?.x === nextPoint?.x && point?.y === nextPoint?.y;
            });

          const equivalent =
            current.source === generated.source &&
            current.deletable === generated.deletable &&
            current.target === generated.target &&
            current.sourceHandle === generated.sourceHandle &&
            current.targetHandle === generated.targetHandle &&
            current.type === generated.type &&
            Boolean(current.selected) === Boolean(generated.selected) &&
            current.data?.edgeKind === generated.data?.edgeKind &&
            current.data?.access === generated.data?.access &&
            current.data?.slotIndex === generated.data?.slotIndex &&
            current.data?.slotKey === generated.data?.slotKey &&
            current.data?.path === generated.data?.path &&
            current.data?.skillNodeId === generated.data?.skillNodeId &&
            current.data?.slotNodeId === generated.data?.slotNodeId &&
            current.data?.canonicalSlotNodeId === generated.data?.canonicalSlotNodeId &&
            Boolean(current.data?.subMachineInherited) === Boolean(generated.data?.subMachineInherited) &&
            current.data?.subMachineNodeId === generated.data?.subMachineNodeId &&
            current.data?.inheritIndex === generated.data?.inheritIndex &&
            controlPointsEqual;

          if (equivalent) return current;
          changed = true;
          return generated;
        });

        return changed ? next : currentSlotEdges;
      };

      // Publish the derived slot nodes and their edges as one document update.
      // The old two-setter path exposed intermediate snapshots in which a
      // removed slot still had an edge (or a new slot had no edge yet).
      // Compare against the latest document so a concurrent editor gesture
      // cannot be overwritten by the graph projection.
      if (isSlotDebugEnabled()) {
        slotDebug("rebuild.generated", {
          generatedSlotNodeCount: generatedSlotNodes.length,
          generatedSlotEdgeCount: newSlotEdges.length,
          generatedEdges: newSlotEdges.slice(0, 35).map((edge) => ({ id: edge.id,
            path: edge.data?.path, access: edge.data?.access, skillNodeId: edge.data?.skillNodeId,
            source: edge.source, target: edge.target })),
        });
      }
      updateGraph(({ slotNodes: currentSlotNodes, slotEdges: currentSlotEdges }) => {
        const nextSlotNodes = reconcileSlotNodes(currentSlotNodes);
        const nextSlotEdges = reconcileSlotEdges(currentSlotEdges);
        metrics.changedSlotNodes = nextSlotNodes === currentSlotNodes ? 0 : 1;
        metrics.changedSlotEdges = nextSlotEdges === currentSlotEdges ? 0 : 1;
        if (isSlotDebugEnabled()) {
          slotDebug("rebuild.reconciled", {
            previousNodeCount: currentSlotNodes.length,
            previousEdgeCount: currentSlotEdges.length,
            nextNodeCount: nextSlotNodes.length,
            nextEdgeCount: nextSlotEdges.length,
            changedSlotNodes: Boolean(metrics.changedSlotNodes),
            changedSlotEdges: Boolean(metrics.changedSlotEdges),
            removedEdgeIds: currentSlotEdges.filter((edge) => !nextSlotEdges.some((next) => next.id === edge.id)).slice(0, 35).map((edge) => edge.id),
          });
        }
        if (nextSlotNodes === currentSlotNodes && nextSlotEdges === currentSlotEdges) return null;
        return { slotNodes: nextSlotNodes, slotEdges: nextSlotEdges };
      });
      }, metrics);
    },
    [updateGraph, getDocumentSnapshot],
  );

  return { checkSlotConnection };
}
