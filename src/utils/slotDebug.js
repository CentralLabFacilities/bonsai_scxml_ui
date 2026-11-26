const SLOT_DEBUG_FLAG = "BONSAI_SLOT_DEBUG";
const SLOT_DEBUG_BUFFER = "__BONSAI_SLOT_DEBUG_BUFFER__";
const SLOT_DEBUG_SEQUENCE = "__BONSAI_SLOT_DEBUG_SEQUENCE__";
const SLOT_DEBUG_MAX_ENTRIES = 500;

const getWindow = () => (typeof window !== "undefined" ? window : null);

export const isSlotDebugEnabled = () => {
  const target = getWindow();
  return Boolean(target?.[SLOT_DEBUG_FLAG]);
};

const sanitize = (value, depth = 0) => {
  if (depth > 5) return "[depth-limit]";
  if (value === null || value === undefined) return value;
  if (["string", "number", "boolean"].includes(typeof value)) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 80).map((entry) => sanitize(entry, depth + 1));
  }
  if (typeof value === "object") {
    const next = {};
    Object.entries(value)
      .slice(0, 80)
      .forEach(([key, entry]) => {
        next[key] = sanitize(entry, depth + 1);
      });
    return next;
  }
  return String(value);
};

const installDebugHelpers = (target) => {
  if (!target || target.BONSAI_SLOT_DEBUG_DUMP) return;

  target.BONSAI_SLOT_DEBUG_DUMP = () => {
    const entries = Array.isArray(target[SLOT_DEBUG_BUFFER]) ? target[SLOT_DEBUG_BUFFER] : [];
    return JSON.stringify(entries, null, 2);
  };
  target.BONSAI_SLOT_DEBUG_CLEAR = () => {
    target[SLOT_DEBUG_BUFFER] = [];
    target[SLOT_DEBUG_SEQUENCE] = 0;
    console.info("[Bonsai Slot Debug] trace cleared");
  };
  target.BONSAI_SLOT_DEBUG_DOWNLOAD = () => {
    const blob = new Blob([target.BONSAI_SLOT_DEBUG_DUMP()], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = target.document.createElement("a");
    link.href = url;
    link.download = `bonsai-slot-save-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    target.document.body.append(link);
    try { link.click(); } finally {
      link.remove();
      // Keep the object URL alive until the browser has accepted the download.
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  };
};

export const slotDebug = (event, details = {}) => {
  const target = getWindow();
  if (!target || !target[SLOT_DEBUG_FLAG]) return;

  installDebugHelpers(target);
  const sequence = Number(target[SLOT_DEBUG_SEQUENCE] || 0) + 1;
  target[SLOT_DEBUG_SEQUENCE] = sequence;

  const entry = {
    sequence,
    time: new Date().toISOString(),
    event: String(event || "unknown"),
    details: sanitize(details),
  };

  const buffer = Array.isArray(target[SLOT_DEBUG_BUFFER]) ? target[SLOT_DEBUG_BUFFER] : [];
  buffer.push(entry);
  if (buffer.length > SLOT_DEBUG_MAX_ENTRIES) {
    buffer.splice(0, buffer.length - SLOT_DEBUG_MAX_ENTRIES);
  }
  target[SLOT_DEBUG_BUFFER] = buffer;

  console.debug(`[Bonsai Slot Debug #${sequence}] ${entry.event}`, entry.details);
};

export const summarizeSkillSlots = (nodes = [], stateId = null) => {
  const source = Array.isArray(nodes) ? nodes : [];
  const candidates = stateId
    ? source.filter((node) => String(node?.id || "") === String(stateId))
    : source.filter((node) => Array.isArray(node?.data?.inSlots) || Array.isArray(node?.data?.outSlots));

  return candidates.map((node) => ({
    stateId: String(node?.id || ""),
    label: String(node?.data?.label || node?.data?.fullSkillName || node?.id || ""),
    inputSlots: (node?.data?.inSlots || []).map((slot, index) => ({
      index,
      key: String(slot?.key || slot?.name || ""),
      path: String(slot?.path || ""),
      type: String(slot?.type || ""),
    })),
    outputSlots: (node?.data?.outSlots || []).map((slot, index) => ({
      index,
      key: String(slot?.key || slot?.name || ""),
      path: String(slot?.path || ""),
      type: String(slot?.type || ""),
    })),
  }));
};

export const summarizeRustSlotSnapshot = (snapshot = {}) => ({
  states: (snapshot?.states || []).map((state) => ({
    stateId: String(state?.stateId || ""),
    stateName: String(state?.stateName || ""),
    inputSlots: (state?.inputSlots || []).map((slot, index) => ({
      index,
      key: String(slot?.key || slot?.name || ""),
      path: String(slot?.path || slot?.xpath || ""),
    })),
    outputSlots: (state?.outputSlots || []).map((slot, index) => ({
      index,
      key: String(slot?.key || slot?.name || ""),
      path: String(slot?.path || slot?.xpath || ""),
    })),
  })),
  extraSlotDeclarations: (snapshot?.extraSlotDeclarations || []).map((slot) => ({
    key: String(slot?.key || ""),
    state: String(slot?.state || ""),
    xpath: String(slot?.xpath || ""),
    inherited: Boolean(slot?.inherited),
  })),
});

export const summarizeProblems = (problems = []) =>
  (Array.isArray(problems) ? problems : []).map((problem) => ({
    id: String(problem?.id || ""),
    severity: String(problem?.severity || ""),
    category: String(problem?.category || ""),
    title: String(problem?.title || ""),
    message: String(problem?.message || ""),
    nodeId: String(problem?.nodeId || problem?.stateId || problem?.sourceNodeId || ""),
  }));

/** Editor-only save diagnostics: binding identities and visual edge endpoints, never slot values. */
export const summarizeSlotGraphState = (state = {}) => {
  const nodes = Array.isArray(state?.nodes) ? state.nodes : [];
  const slotNodes = Array.isArray(state?.slotNodes) ? state.slotNodes : [];
  const slotEdges = Array.isArray(state?.slotEdges) ? state.slotEdges : [];
  const manualSlots = Array.isArray(state?.manualSlots) ? state.manualSlots : [];
  const bindings = [];
  for (const node of nodes) {
    for (const [field, access] of [["inSlots", "read"], ["outSlots", "write"]]) {
      for (const slot of node?.data?.[field] || []) {
        bindings.push({
          nodeId: node.id,
          state: node?.data?.fullSkillName || node?.data?.label || "",
          access,
          key: slot?.key || "",
          path: slot?.path || "",
          definitionMissing: Boolean(slot?.definitionMissing),
        });
      }
    }
  }
  return {
    nodeCount: nodes.length,
    bindingCount: bindings.length,
    bindings: bindings.slice(0, 35),
    bindingSampleTruncated: bindings.length > 35,
    slotNodeCount: slotNodes.length,
    slotNodes: slotNodes.slice(0, 25).map((node) => ({
      id: node?.id,
      path: node?.data?.path || node?.data?.slotPath || "",
      clone: Boolean(node?.data?.isSlotClone),
    })),
    slotEdgeCount: slotEdges.length,
    slotEdges: slotEdges.slice(0, 35).map((edge) => ({
      id: edge?.id,
      source: edge?.source,
      target: edge?.target,
      sourceHandle: edge?.sourceHandle,
      targetHandle: edge?.targetHandle,
      access: edge?.data?.access,
      path: edge?.data?.path,
      key: edge?.data?.slotKey,
      semanticSkillId: edge?.data?.skillNodeId,
      inheritedChild: Boolean(edge?.data?.subMachineInherited),
    })),
    slotEdgeSampleTruncated: slotEdges.length > 35,
    manualSlotCount: manualSlots.length,
    manualSlots: manualSlots.slice(0, 25).map((slot) => ({
      key: slot?.key,
      state: slot?.state,
      path: slot?.path || slot?.inherited?.xpath,
      kind: slot?.slotKind,
      inherited: Boolean(slot?.inherited),
    })),
  };
};

export const summarizeSavedSlotXml = (xml) => {
  // Capture exactly what the serializer handed to the native Save command,
  // without logging the entire SCXML (which may include private expressions).
  const declarations = [...String(xml || "").matchAll(/<(inheritSlot|slot)\b([^>]*)\/?\s*>/g)].map((match) => {
    const attribute = (key) => match[2].match(new RegExp(`\\b${key}\\s*=\\s*["']([^"']*)["']`))?.[1] || "";
    return { kind: match[1], state: attribute("state"), key: attribute("key"), xpath: attribute("xpath") };
  });
  return {
    xmlLength: String(xml || "").length,
    declarationCount: declarations.length,
    declarations: declarations.slice(0, 35),
    truncated: declarations.length > 35,
  };
};

// Only diagnose actual slot graph mutations. Dragging nodes without touching
// their binding arrays must not flood or slow down the trace.
const bindingSignature = (nodes = []) =>
  (nodes || []).map((node) => [
    node?.id,
    ...(node?.data?.inSlots || []).map((slot) => `r:${slot?.key}:${slot?.path}:${Boolean(slot?.definitionMissing)}`),
    "/",
    ...(node?.data?.outSlots || []).map((slot) => `w:${slot?.key}:${slot?.path}:${Boolean(slot?.definitionMissing)}`),
  ].join("|")).join(";");

export const traceSlotGraphMutation = (source, before, after) => {
  if (!isSlotDebugEnabled()) return;
  const changed = ["slotNodes", "slotEdges", "manualSlots"].filter((field) => before?.[field] !== after?.[field]);
  if (before?.nodes !== after?.nodes && bindingSignature(before?.nodes) !== bindingSignature(after?.nodes)) {
    changed.push("nodeBindings");
  }
  if (!changed.length) return;
  slotDebug("graph.mutation", {
    source, changed,
    before: summarizeSlotGraphState(before),
    after: summarizeSlotGraphState(after),
    caller: new Error().stack?.split("\n").slice(2, 9).join("\n"),
  });
};
