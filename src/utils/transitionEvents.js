import { isEditorInternalEvent } from "./transitionEventValidation.js";

const MAIN_EXIT_TYPES = new Set(["success", "error", "fatal"]);

/**
 * Consistent, display-only identity for transition source/target references.
 * SCXML's fullSkillName is authoritative: node.data.label intentionally drops
 * the package and #instance for canvas captions. Never use React Flow node IDs
 * as a preferred visible name, or write this display name back to the model.
 */
export const getTransitionNodeDisplayName = (node, fallback = "Unknown skill") => {
  if (!node) return String(fallback ?? "");
  const fullName = String(node.data?.fullSkillName || "").trim();
  const scxmlStateId = String(node.data?.scxmlStateId || "").trim();
  const label = String(node.data?.label || "").trim();
  const name = fullName || scxmlStateId || label || String(node.id || fallback);
  // Shared/clone visual instances can carry an editor instance ID separately.
  // Keep a declared SCXML #id intact, rather than manufacturing a second one.
  const editorInstanceId = String(node.data?.editorInstanceId || "").trim().replace(/^#/, "");
  return editorInstanceId && !name.includes("#") ? `${name}#${editorInstanceId}` : name;
};

// Temporary diagnostics for imported nested-container events. Enable before
// loading the SCXML with:
// localStorage.setItem("BONSAI_TRACE_TRANSITIONS", "1"); location.reload();
// These traces deliberately omit condition expressions and assignment values.
const reportedTransitionAnomalies = new Set();
export const isSuspiciousTransitionEvent = (value) =>
  /(?:imported-skill-node-|edge-internal-boundary-|skill-node-[0-9a-f]{8}-)/i.test(String(value ?? ""));

export const isTransitionTraceEnabled = () => {
  try {
    return globalThis.BONSAI_TRACE_TRANSITIONS === true ||
      globalThis.localStorage?.getItem("BONSAI_TRACE_TRANSITIONS") === "1";
  } catch {
    return false;
  }
};

export const traceTransitionEvent = (stage, details = {}, suspicious = false) => {
  const enabled = isTransitionTraceEnabled();
  if (!enabled && !suspicious) return;
  if (!enabled) {
    // Anomalies are also visible without opting into the full trace, but
    // repeated React projections must not flood the developer console.
    const key = `${stage}:${details.edgeId || details.transitionId || details.containerId || ""}:${details.event || details.displayEvent || details.rawEvent || ""}`;
    if (reportedTransitionAnomalies.has(key) || reportedTransitionAnomalies.size >= 100) return;
    reportedTransitionAnomalies.add(key);
  }
  console[suspicious ? "warn" : "info"](`[Bonsai transition trace] ${stage}`, details);
};

const getSkillNameCandidates = (sourceSkillName) => {
  const rawName = String(sourceSkillName || "").trim();
  if (!rawName) return [];

  const withoutInstance = rawName.split("#")[0];
  const simpleName = withoutInstance.split(".").filter(Boolean).pop() || "";

  return Array.from(new Set([rawName, withoutInstance, simpleName].filter(Boolean))).sort(
    (a, b) => b.length - a.length,
  );
};

export const isWildcardTransitionEvent = (eventId) => String(eventId || "").includes("*");

export const isManagedBoundaryEvent = (nodeType, event) =>
  ["compound", "parallelLane"].includes(nodeType) && Boolean(event?.sourceNodeId && event?.transitionHandleId);

// Compare entire descriptor coverage: a specific child event does not shadow
// an ancestor wildcard's remaining event namespace.
export const transitionDescriptorCovers = (covering, covered) => {
  const tokens = (value) =>
    String(value || "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  const outer = tokens(covering);
  const inner = tokens(covered);
  return (
    inner.length > 0 &&
    inner.every((event) =>
      outer.some((descriptor) => {
        if (descriptor === "*" || descriptor === "**" || descriptor === event) return true;
        const wildcard = /\.\*{1,2}$/.test(descriptor);
        const prefix = wildcard ? descriptor.replace(/\.\*{1,2}$/, "") : descriptor;
        const eventPrefix = event.replace(/\.\*{1,2}$/, "");
        return eventPrefix.startsWith(`${prefix}.`) || eventPrefix === prefix;
      }),
    )
  );
};

const normalizeExitToken = (token) => {
  const value = String(token || "").trim();
  if (!value) return "success";
  // Wildcards are meaningful SCXML event descriptors. Preserve patterns
  // such as success.*, error.* and event.** exactly in the editor so saving
  // the graph does not silently narrow their matching semantics.
  return value;
};

/**
 * Convert an SCXML transition event into the exit-token id used by the UI.
 *
 * Examples:
 *   SetupPlanningScene.success       -> success
 *   SetupPlanningScene.*             -> *
 *   GraspEntity.success.maybe        -> success.maybe
 *   GraspEntity.error.not_grasped    -> error.not_grasped
 *   success.maybe                    -> success.maybe
 */
export const getTransitionExitToken = (rawEvent, sourceSkillName = "") => {
  const eventName = String(rawEvent || "").trim();
  if (!eventName) return "success";
  if (eventName === "*") return "*";

  // Prefer removing the known source prefix. This is important because exit
  // tokens themselves may contain dots (e.g. success.maybe).
  for (const sourceName of getSkillNameCandidates(sourceSkillName)) {
    const prefix = `${sourceName}.`;
    if (eventName.startsWith(prefix)) {
      return normalizeExitToken(eventName.slice(prefix.length));
    }
  }

  // Fallback for SCXML that uses a different/fully-qualified state prefix:
  // locate the first known main exit type and keep the complete subtype.
  const parts = eventName.split(".").filter(Boolean);
  const typeIndex = parts.findIndex((part) => MAIN_EXIT_TYPES.has(part));
  if (typeIndex !== -1) {
    return normalizeExitToken(parts.slice(typeIndex).join("."));
  }

  // Already-normalized/custom event ids and wildcard descriptors are kept
  // unchanged when no source prefix can be identified safely.
  return eventName;
};

/**
 * Resolve the event shown in inspectors/tooltips from the *logical source*.
 * Boundary handle IDs identify routing, not SCXML events. Never convert one
 * into a user-visible event descriptor or assume the first compound event
 * describes every underlying source.
 */
export const getTransitionEventDisplayName = (
  edge,
  nodeById = new Map(),
  sourceId = null,
  sourceHandle = null,
  { preferSource = false } = {},
) => {
  const readable = (value) => {
    const text = String(value ?? "").trim();
    return text && !isEditorInternalEvent(text) ? text : "";
  };
  const original = edge?.data || {};
  const logicalSource = sourceId || original.boundaryOriginalSource || original.compoundOriginalSource ||
    original.parallelOriginalSource || edge?.source;
  const logicalHandle = String(sourceHandle || original.boundaryOriginalSourceHandle ||
    original.compoundOriginalSourceHandle || original.parallelOriginalSourceHandle ||
    edge?.sourceHandle || "").trim();
  const sourceNode = nodeById.get(logicalSource);
  const event = (sourceNode?.data?.events || []).find(
    (item) => String(item?.id || "") === logicalHandle,
  );
  const sourceEvent = readable(event?.rawEvent) || readable(event?.name) || readable(event?.id);
  const importedEvent = readable(original.boundaryImportedRawEvent);
  const handleEvent = readable(logicalHandle);
  const display = (preferSource ? sourceEvent || handleEvent || importedEvent : importedEvent || sourceEvent || handleEvent) ||
    "(unresolved event)";
  const suspicious = isSuspiciousTransitionEvent(display);
  if (suspicious || isTransitionTraceEnabled()) {
    traceTransitionEvent("Inspector / resolve display event", {
      edgeId: edge?.id,
      sourceId: logicalSource,
      sourceHandle: logicalHandle,
      sourceEventId: event?.id || "",
      sourceRawEvent: event?.rawEvent || "",
      importedRawEvent: original.boundaryImportedRawEvent || "",
      edgeSourceHandle: edge?.sourceHandle || "",
      displayEvent: display,
      preferSource,
    }, suspicious);
  }
  return display;
};
