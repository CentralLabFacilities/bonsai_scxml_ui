const mapSkillSlot = (slot) => ({
  key: String(slot?.key || ""),
  typeName: String(slot?.type || ""),
  description: String(slot?.description || ""),
  path: String(slot?.path || ""),
  inheritedPath: String(slot?.inherited?.xpath || ""),
  isInherited: Boolean(slot?.inherited),
});

const mapInheritedUsage = (slot) => ({
  key: String(slot?.key || ""),
  typeName: String(slot?.type || ""),
  description: String(slot?.description || ""),
  path: String(slot?.path || ""),
  access: String(slot?.access || ""),
});

const mapGraphNode = (node) => ({
  id: String(node?.id || ""),
  nodeType: String(node?.type || ""),
  label: String(node?.data?.label || ""),
  fullSkillName: String(node?.data?.fullSkillName || ""),
  inputSlots: (node?.data?.inSlots || []).map(mapSkillSlot),
  outputSlots: (node?.data?.outSlots || []).map(mapSkillSlot),
  inheritedSlots: (node?.data?.inheritedSlots || []).map(mapInheritedUsage),
});

const mapManualSlot = (slot) => ({
  key: String(slot?.key || ""),
  typeName: String(slot?.type || ""),
  description: String(slot?.description || ""),
  path: String(slot?.path || ""),
  inheritedPath: String(slot?.inherited?.xpath || ""),
  slotKind: String(slot?.slotKind || ""),
  isInherited: Boolean(slot?.inherited),
});

const mapCanvasSlotNode = (slotNode) => ({
  path: String(slotNode?.data?.path || ""),
  label: String(slotNode?.data?.label || ""),
  typeName: String(slotNode?.data?.slotType || ""),
  description: String(slotNode?.data?.description || ""),
  key: String(slotNode?.data?.key || ""),
  currentMachineInherited: Boolean(slotNode?.data?.currentMachineInherited),
  isSlotClone: Boolean(slotNode?.data?.isSlotClone),
});

const mapTab = (tab) => ({
  id: String(tab?.id || ""),
  title: String(tab?.title || ""),
  fileName: String(tab?.fileName || ""),
  parentTabId: tab?.parentTabId ? String(tab.parentTabId) : null,
  nodes: (tab?.nodes || []).map(mapGraphNode),
  manualSlots: (tab?.manualSlots || []).map(mapManualSlot),
  slotNodes: (tab?.slotNodes || []).map(mapCanvasSlotNode),
});

export const buildSlotAncestryRequest = ({
  tabs = [],
  activeTabId = null,
  nodes = [],
  manualSlots = [],
  slotNodes = [],
}) => {
  const tabsById = new Map((tabs || []).map((tab) => [tab?.id, tab]));
  const storedActiveTab = tabsById.get(activeTabId);
  const relevantTabs = [];
  const seen = new Set();
  let currentTab = storedActiveTab;

  // Only the active machine and its sourcing ancestors can contribute to an
  // inherited-slot chain. Avoid serializing unrelated open tabs over IPC.
  while (currentTab?.id && !seen.has(currentTab.id)) {
    seen.add(currentTab.id);
    relevantTabs.push(currentTab);
    currentTab = currentTab.parentTabId ? tabsById.get(currentTab.parentTabId) : null;
  }

  return {
    tabs: relevantTabs.map(mapTab),
    activeTabId: activeTabId ? String(activeTabId) : null,
    activeSnapshot: activeTabId
      ? {
          parentTabId: storedActiveTab?.parentTabId ? String(storedActiveTab.parentTabId) : null,
          nodes: nodes.map(mapGraphNode),
          manualSlots: manualSlots.map(mapManualSlot),
          slotNodes: slotNodes.map(mapCanvasSlotNode),
        }
      : null,
  };
};

/**
 * Convert the Rust response back to the historical Map/entry shape consumed
 * by Slot Details and editor validation. Keeping this adapter local means the
 * rest of the UI does not need to know about DTO field naming.
 */
export const slotAncestryResponseToMap = (response) => {
  const result = new Map();

  Object.entries(response?.byPath || {}).forEach(([path, entries]) => {
    result.set(
      path,
      (entries || []).map((entry) => ({
        nodeId: entry?.nodeId || null,
        skillName: String(entry?.skillName || ""),
        key: String(entry?.key || ""),
        type: String(entry?.typeName || "Unknown"),
        description: String(entry?.description || ""),
        access: String(entry?.access || ""),
        slotIndex: entry?.slotIndex === null || entry?.slotIndex === undefined ? null : Number(entry.slotIndex),
        sourceKind: String(entry?.sourceKind || ""),
        hierarchyKind: String(entry?.hierarchyKind || ""),
        path: String(entry?.path || ""),
        parentTabId: String(entry?.parentTabId || ""),
        parentMachineName: String(entry?.parentMachineName || ""),
        ancestorDepth: Number(entry?.ancestorDepth || 0),
      })),
    );
  });

  return result;
};

/**
 * Build the compact ancestry query used with the Rust-owned active workflow.
 * The active tab itself is metadata-only; its semantic nodes/slots are read
 * directly from WorkflowDocumentStore. Only parent state machines still cross
 * IPC because they are separate open documents.
 */
export const buildActiveSlotAncestryRequest = ({ tabs = [], activeTabId = null }) => {
  const tabsById = new Map((tabs || []).map((tab) => [tab?.id, tab]));
  const relevantTabs = [];
  const seen = new Set();
  let currentTab = tabsById.get(activeTabId);
  let isActive = true;

  while (currentTab?.id && !seen.has(currentTab.id)) {
    seen.add(currentTab.id);
    if (isActive) {
      relevantTabs.push({
        id: String(currentTab.id || ""),
        title: String(currentTab.title || ""),
        fileName: String(currentTab.fileName || ""),
        parentTabId: currentTab.parentTabId ? String(currentTab.parentTabId) : null,
        nodes: [],
        manualSlots: [],
        slotNodes: [],
      });
      isActive = false;
    } else {
      relevantTabs.push(mapTab(currentTab));
    }

    currentTab = currentTab.parentTabId ? tabsById.get(currentTab.parentTabId) : null;
  }

  return {
    tabs: relevantTabs,
    activeTabId: activeTabId ? String(activeTabId) : null,
    activeSnapshot: null,
  };
};

/**
 * Find concrete users of an inherited slot in other sub-state machines sourced
 * by the same parent (or by an ancestor that continues to inherit that path).
 *
 * These are peer consumers, not writers belonging to the parent itself.
 * Read the already-hydrated source interface rather than loading sibling files
 * or treating the submachine node as a skill with an output slot.
 */
export const collectPeerSubMachineSlotAccesses = ({
  tabs = [], activeTabId = null, path = "", ancestorSlotAccesses = [],
}) => {
  const cleanPath = String(path || "").trim().replace(/^\/+/, "");
  if (!cleanPath) return [];

  const tabsById = new Map((tabs || []).map((tab) => [tab?.id, tab]));
  const accesses = [];
  const seenAccesses = new Set();
  const visitedTabs = new Set();
  let childTab = tabsById.get(activeTabId);

  while (childTab?.parentTabId && !visitedTabs.has(childTab.id)) {
    visitedTabs.add(childTab.id);
    const parentTab = tabsById.get(childTab.parentTabId);
    if (!parentTab) break;

    // The child tab remembers the source used by its parent. Prefer the node
    // matching both source and label when the same file is sourced twice.
    const childSource = String(childTab.sourcePath || childTab.diskSource?.src || "");
    const sourceNodes = (parentTab.nodes || []).filter(
      (node) => node?.type === "submachine" && childSource && node.data?.src === childSource,
    );
    const currentChildNode = sourceNodes.find(
      (node) => String(node.data?.label || node.data?.fullSkillName || "") === String(childTab.title || ""),
    ) || (sourceNodes.length === 1 ? sourceNodes[0] : null);

    for (const node of parentTab.nodes || []) {
      if (node?.type !== "submachine" || node === currentChildNode || !node.data?.src) continue;

      const childLabel = String(node.data.label || node.data.fullSkillName || node.data.src);
      for (const slot of node.data?.inheritedSlots || []) {
        if (String(slot?.path || "").trim().replace(/^\/+/, "") !== cleanPath) continue;

        const subMachinePath = [
          childLabel,
          ...(Array.isArray(slot.subMachinePath) ? slot.subMachinePath.filter(Boolean) : []),
        ];
        const skillAccesses = Array.isArray(slot.skillAccesses) ? slot.skillAccesses : [];
        const concrete = skillAccesses.filter((skill) => String(skill?.skillName || "").trim());

        // A sourced machine may declare the inherited path without any
        // available skill metadata. Report its requirement, not a fake skill.
        const entries = concrete.length > 0 ? concrete : [null];
        for (const skill of entries) {
          const skillName = String(skill?.skillName || "").trim();
          const access = String(skill?.access || slot?.access || "inherit");
          const key = String(skill?.key || slot?.key || "");
          const identity = [parentTab.id, node.id, subMachinePath.join("/"),
            skill?.skillNodeId || skillName, access, key].join("|");
          if (seenAccesses.has(identity)) continue;
          seenAccesses.add(identity);

          accesses.push({
            nodeId: skill?.skillNodeId || null,
            skillName,
            key,
            type: skill?.type || slot?.type || "Unknown",
            description: skill?.description || slot?.description || "",
            access,
            slotPath: `/${cleanPath}`,
            childNodeId: node.id,
            childLabel,
            subMachinePath,
            displayHierarchyPath: [parentTab.title || parentTab.fileName || "Parent", ...subMachinePath],
            navigateFromTabId: parentTab.id,
            sourceKind: skillName ? "descendant-skill" : "peer-requirement",
            hierarchyKind: "peer",
          });
        }
      }
    }

    // Beyond the immediate parent the same runtime address is accessible
    // only if every intermediate SCXML explicitly inherits it. The Rust
    // ancestry result provides this boundary information.
    const parentInherits = (ancestorSlotAccesses || []).some(
      (entry) => entry?.parentTabId === parentTab.id && entry?.hierarchyKind === "inherit",
    );
    if (!parentInherits) break;
    childTab = parentTab;
  }

  return accesses;
};
