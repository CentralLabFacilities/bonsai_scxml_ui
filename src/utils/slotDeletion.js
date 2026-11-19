import { normalizeSlotPath } from "./editorGraph.js";

/**
 * An imported #_SLOTS entry is also stored in manualSlots. Removing a skill
 * without removing its declarations lets the next slot snapshot resurrect them
 * in the SCXML, even when the skill's visual edges are already gone.
 *
 * Only remove declarations owned by deleted *semantic* states. A declaration
 * for a shared/base state name remains while another instance uses that name;
 * wildcard declarations remain independent, workflow-wide configuration.
 */
export function withoutDeletedSkillDeclarations(manualSlots = [], nodes = [], removedNodeIds = new Set()) {
  const removedIds = removedNodeIds instanceof Set ? removedNodeIds : new Set(removedNodeIds);
  const isSemantic = (node) => !node?.data?.isSkillClone && !node?.data?.isStateClone;
  const removed = nodes.filter((node) => removedIds.has(node.id) && isSemantic(node));
  if (removed.length === 0 || manualSlots.length === 0) return manualSlots;

  const remaining = nodes.filter((node) => !removedIds.has(node.id) && isSemantic(node));
  const matchesState = (node, state) => {
    const name = String(node?.data?.fullSkillName || "").trim();
    const label = String(node?.data?.label || "").trim();
    const id = String(node?.id || "").trim();
    return state === name || state === label || state === id || (name.includes("#") && state === name.split("#")[0]);
  };
  const matchesBinding = (node, key, path) =>
    [...(node?.data?.inSlots || []), ...(node?.data?.outSlots || [])].some(
      (slot) => String(slot?.key || "").trim() === key &&
        normalizeSlotPath(slot?.inherited?.xpath || slot?.path) === path,
    );

  const filtered = manualSlots.filter((declaration) => {
    const state = String(declaration?.state || declaration?.inherited?.state || "").trim();
    if (!state || state === "*") return true;

    const remainingOwner = remaining.some((node) => matchesState(node, state));
    if (removed.some((node) => matchesState(node, state))) return remainingOwner;

    // Legacy inherited bindings sometimes persist the ancestor's state name,
    // rather than the skill's own ID. Remove such a mapping only if its exact
    // key/path was used by a deleted skill and no surviving skill or state
    // claims it. Never delete a shared or unrelated inheritance declaration.
    if (declaration?.slotKind !== "inheritSlot" && !declaration?.inherited) return true;
    const key = String(declaration?.key || "").trim();
    const path = normalizeSlotPath(declaration?.inherited?.xpath || declaration?.path);
    if (!key || !path || remainingOwner) return true;
    return !removed.some((node) => matchesBinding(node, key, path)) ||
      remaining.some((node) => matchesBinding(node, key, path));
  });
  return filtered.length === manualSlots.length ? manualSlots : filtered;
}
