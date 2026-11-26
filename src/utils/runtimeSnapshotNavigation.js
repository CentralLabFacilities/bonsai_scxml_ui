/** Focus the actual historical owner after opening a sourced sub-SM.
 * Never infer a child skill from a same-named node in another document. */

// Opt-in, bounded history-navigation diagnostics. Keep these separate from the
// runtime event timeline: tracing must neither change event provenance nor
// cause a React render. No slot contents, SCXML text or memory values are kept.
const HISTORY_DEBUG_KEY = "bonsai:historyDebug";
const HISTORY_TRACE_LIMIT = 400;
const historyTrace = { next: 0, entries: [], lastByStage: new Map() };

export function isRuntimeHistoryDebugEnabled() {
  if (typeof window === "undefined") return false;
  try {
    return window.BONSAI_HISTORY_DEBUG === true || window.localStorage?.getItem(HISTORY_DEBUG_KEY) === "1";
  } catch {
    return window.BONSAI_HISTORY_DEBUG === true;
  }
}

export function traceRuntimeHistory(stage, details = {}) {
  if (!isRuntimeHistoryDebugEnabled()) return;
  let signature;
  try {
    signature = JSON.stringify(details);
  } catch {
    // Diagnostic instrumentation must never interrupt live execution or an
    // in-flight historical navigation when a host object is not serializable.
    return;
  }
  // Effects can rerun while React Flow measures nodes. Report changing wait
  // conditions, not hundreds of identical messages for one stalled request.
  if (historyTrace.lastByStage.get(stage) === signature) return;
  historyTrace.lastByStage.set(stage, signature);
  const entry = {
    id: ++historyTrace.next,
    at: new Date().toISOString(),
    stage,
    ...details,
  };
  historyTrace.entries.push(entry);
  if (historyTrace.entries.length > HISTORY_TRACE_LIMIT) historyTrace.entries.shift();
  window.__BONSAI_HISTORY_TRACE__ = {
    json: () => JSON.stringify(historyTrace.entries, null, 2),
    clear: () => {
      historyTrace.entries.length = 0;
      historyTrace.lastByStage.clear();
    },
    download: () => {
      const blob = new Blob([JSON.stringify(historyTrace.entries, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "bonsai-history-navigation-trace.json";
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    },
  };
  console.info(`[Bonsai history #${entry.id}] ${stage}`, details);
}

export function historicalSnapshotCameraNodeIds(owner, frame, focusTarget, resolveState) {
  if (!owner?.tabId || !owner.nodeId) return [];
  // A selected lane/Overview owns the camera even when another lane emitted
  // the selected event. Do not pull in that event's transition endpoints.
  if (focusTarget?.parallelKey || frame?.kind !== "transition" || !frame.transition) {
    return [owner.nodeId];
  }
  const endpoints = [frame.transition.source, frame.transition.target]
    .filter(Boolean)
    .map((state) => resolveState(state))
    .filter((location) => location?.tabId === owner.tabId && location.nodeId)
    .map((location) => location.nodeId);
  // Keep the resolved owner when only one side of the transition has a
  // selectable state; never borrow a different document's endpoint.
  return [...new Set(endpoints.length ? endpoints : [owner.nodeId])];
}

/** React Flow fitView centers on the canvas geometry, but the runtime UI
 * occupies part of the upper viewport. Apply the existing child-document
 * correction when focusing a sourced sub-SM wrapper from its parent as well.
 * Ordinary parent skills/containers keep their previous centered fit. */
export function runtimeSubMachineFocusOffsetY(targetNodeIds, visibleById, childView = false) {
  if (childView) return 76;
  return (targetNodeIds || []).some((id) => visibleById?.get(id)?.type === "submachine") ? 76 : 0;
}

/** Wait for the owning graph to be rendered, not merely for the tab to exist.
 * Hidden nodes (collapsed ancestors) must be expanded before camera fitting. */
export function historicalCameraNodesVisible(ids, renderedNodes) {
  if (!ids?.length) return false;
  const visible = new Set((renderedNodes || []).filter((node) => !node.hidden).map((node) => node.id));
  return ids.every((id) => visible.has(id));
}

/** Source provenance recorded by inspectWorkflowForEditorSource. This is a
 * fallback only when the runtime includeMapping cannot be resolved locally. */
export function inspectedSubMachineSourceMatches(source, parent, child) {
  const trim = (value) => String(value ?? "").trim();
  return Boolean(
    trim(child?.filePath) &&
    child?.parentTabId === parent?.id &&
    trim(child?.sourcePath) === trim(source) &&
    trim(child?.diskSource?.src) === trim(source) &&
    trim(child?.diskSource?.currentFilePath) === trim(parent?.filePath),
  );
}

/** A saved tab viewport can become "ready" before an off-screen skill has
 * been measured by React Flow. A fit request for an unmeasured node fails. */
export function historicalCameraNodesMeasured(ids, nodeLookup) {
  if (!ids?.length || !nodeLookup) return false;
  return ids.every((id) => {
    const node = nodeLookup.get(id);
    return Number(node?.measured?.width) > 0 && Number(node?.measured?.height) > 0;
  });
}
