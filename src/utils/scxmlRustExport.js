import {
  prepareGraphForScxml,
  prepareNodesForScxml,
  prepareStateEditorPositionsForScxml,
  normalizeSharedScxmlStateIdentity,
  getSharedScxmlStateKey,
  getExportFullSkillName,
} from "./editorScxml.js";
import { createEditorNodeIndex } from "./editorGraph.js";
import { getConfiguredAssignments } from "./stateActions.js";
import {
  serializeEditorConditionForScxml,
  serializeEditorAssignmentForScxml,
  serializeEditorValueForScxml,
} from "./valueTypes.js";
import { serializeEditorWorkflow } from "../tauri-client.js";

const normalizeAssignment = (assignment, serialize = serializeEditorValueForScxml) => ({
  location: String(assignment?.location || "")
    .trim()
    .replace(/^@/, ""),
  expression: serialize(assignment?.expr ?? ""),
});

const normalizeAssignments = (assignments) =>
  getConfiguredAssignments(assignments || []).map((assignment) =>
    normalizeAssignment(assignment, serializeEditorAssignmentForScxml),
  );

// Transition assignments historically allow an explicitly empty expression;
// state on-entry/on-exit actions do not. Preserve that distinction during the
// Rust migration so save behavior stays identical.
const normalizeTransitionAssignments = (assignments) =>
  (Array.isArray(assignments) ? assignments : [])
    .filter((assignment) => String(assignment?.location || "").trim() !== "" && assignment?.expr !== undefined)
    .map((assignment) => normalizeAssignment(assignment, serializeEditorAssignmentForScxml));

const normalizeSlot = (slot) => ({
  key: String(slot?.key || ""),
  typeName: String(slot?.type || ""),
  description: String(slot?.description || ""),
  path: String(slot?.path || ""),
  inheritedState: String(slot?.inherited?.state || ""),
  inheritedXpath: String(slot?.inherited?.xpath || ""),
  inherited: Boolean(slot?.inherited),
});

const normalizeEvent = (event) => ({
  id: String(event?.id || ""),
  name: String(event?.name || ""),
  rawEvent: String(event?.rawEvent || ""),
  target: String(event?.target || ""),
  condition: serializeEditorConditionForScxml(event?.cond || ""),
  assignments: Array.isArray(event?.assignments)
    ? normalizeTransitionAssignments(event.assignments)
    : event?.assignLocation
      ? normalizeTransitionAssignments([
          {
            location: event.assignLocation,
            expr: event.assignExpr || "",
          },
        ])
      : [],
  sourceNodeId: String(event?.sourceNodeId || ""),
  transitionHandleId: String(event?.transitionHandleId || ""),
});

const normalizeParameter = (parameter) => {
  const explicit = String(parameter?.expr ?? "");
  const rawExpression = explicit.trim() ? explicit : String(parameter?.default ?? "");
  const trimmed = rawExpression.trim();
  const canonicalString =
    trimmed.length >= 2 &&
    ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"')));
  return {
    key: String(parameter?.key || ""),
    // Typed editors already escape canonical quoted literals. Re-escaping
    // them would change the value on every save/configuration sync.
    expression: canonicalString
      ? trimmed
      : /^@[A-Za-z_#][\w:.-]*$/.test(trimmed)
        ? `'${trimmed}'`
        : serializeEditorValueForScxml(rawExpression, {
            preserveReferenceMarker: true,
          }),
  };
};

const normalizeEditorPosition = (position) => ({
  x: Number(position?.x || 0),
  y: Number(position?.y || 0),
  instanceId: position?.instanceId ? String(position.instanceId) : null,
  cloneType: position?.cloneType ? String(position.cloneType) : position?.isSkillClone ? "skill" : null,
});

const normalizeNode = (node) => {
  const legacyOnEntry = (node?.data?.params || []).filter((parameter) => parameter?.location && parameter?.expr);
  const onEntry = Array.isArray(node?.data?.onEntry) ? node.data.onEntry : legacyOnEntry;
  const onExit = Array.isArray(node?.data?.onExit) ? node.data.onExit : [];

  return {
    id: String(node?.id || ""),
    nodeType: String(node?.type || ""),
    parentId: node?.parentId ? String(node.parentId) : null,
    label: String(node?.data?.label || ""),
    fullSkillName: String(node?.data?.fullSkillName || ""),
    source: String(node?.data?.src || ""),
    isInitial: Boolean(node?.data?.isInitial),
    isFinal: Boolean(node?.data?.isFinal),
    initialChildId: node?.data?.initialChildId ? String(node.data.initialChildId) : null,
    initialSubState: String(node?.data?.initialSubState || ""),
    parameters: buildRustStateParameters(node?.data?.params || []),
    inputSlots: (node?.data?.inSlots || []).map(normalizeSlot),
    outputSlots: (node?.data?.outSlots || []).map(normalizeSlot),
    onEntry: normalizeAssignments(onEntry),
    onExit: normalizeAssignments(onExit),
    events: (node?.data?.events || [])
      .filter((event) => node?.type !== "submachine" || event?.target)
      .map(normalizeEvent),
    isBehaviorExit: Boolean(node?.data?.isBehaviorExit),
    behaviorExitEvents: (node?.data?.behaviorExitEvents || []).filter(Boolean).map(String),
    behaviorExitTransitions: (node?.data?.behaviorExitTransitions || []).map((transition) => ({
      triggerEvent: String(transition?.triggerEvent || ""),
      sendEvents: (transition?.sendEvents || []).filter(Boolean).map(String),
    })),
    containerTransitionOrder: (node?.data?.containerTransitionOrder || []).map(String),
    x: Number(node?.position?.x || 0),
    y: Number(node?.position?.y || 0),
    // Store the expanded frame size, not the small collapsed presentation box.
    editorWidth: ["compound", "parallel"].includes(node?.type)
      ? Number(node?.data?.expandedContainerSize?.width || node?.style?.width || node?.width || 0) || null
      : null,
    editorHeight: ["compound", "parallel"].includes(node?.type)
      ? Number(node?.data?.expandedContainerSize?.height || node?.style?.height || node?.height || 0) || null
      : null,
    editorPositions: (node?.data?.editorClonePositions || []).map(normalizeEditorPosition),
  };
};

const normalizeLogicalTransitionSources = (edge) => {
  const stored = Array.isArray(edge?.data?.boundaryOriginalSources)
    ? edge.data.boundaryOriginalSources
        .map((source) => ({
          stateId: String(source?.sourceId || source?.nodeId || source?.id || ""),
          handle: String(source?.sourceHandle || source?.handle || ""),
        }))
        .filter((source) => source.stateId && source.handle)
    : [];

  if (stored.length > 0) return stored;

  const stateId = String(
    edge?.data?.boundaryOriginalSource ||
      edge?.data?.compoundOriginalSource ||
      edge?.data?.parallelOriginalSource ||
      edge?.source ||
      "",
  );
  const handle = String(
    edge?.data?.boundaryOriginalSourceHandle ||
      edge?.data?.compoundOriginalSourceHandle ||
      edge?.data?.parallelOriginalSourceHandle ||
      edge?.sourceHandle ||
      edge?.label ||
      "success",
  );

  return stateId ? [{ stateId, handle }] : [];
};

const normalizeEdge = (edge) => ({
  id: String(edge?.id || ""),
  source: String(edge?.source || ""),
  target: String(edge?.target || ""),
  sourceHandle: String(edge?.sourceHandle || ""),
  label: String(edge?.label || ""),
  condition: serializeEditorConditionForScxml(edge?.data?.cond || ""),
  assignments: Array.isArray(edge?.data?.assignments)
    ? normalizeTransitionAssignments(edge.data.assignments)
    : edge?.data?.assign?.location
      ? normalizeTransitionAssignments([edge.data.assign])
      : [],
  importedRawEvent: String(edge?.data?.boundaryImportedRawEvent || ""),
  editorTargetInstanceId: String(edge?.data?.editorTargetInstanceId || ""),
  logicalSources: normalizeLogicalTransitionSources(edge),
});
// Reuse preparedGraph only for the same immutable node/edge snapshot.
export const buildRustStateEditorPositions = ({ nodes = [], stateId, preparedGraph = null } = {}) => {
  const canonicalId = String(stateId || "").trim();
  if (!canonicalId) return null;

  let positions;
  if (preparedGraph) {
    const state = preparedGraph.nodes.find((node) => node.id === canonicalId);
    if (!state) return null;
    const clonePositions = state.data?.editorClonePositions;
    positions =
      Array.isArray(clonePositions) && clonePositions.length > 0
        ? clonePositions
        : [{ x: state.position?.x, y: state.position?.y }];
  } else {
    positions = prepareStateEditorPositionsForScxml(nodes || [], canonicalId);
  }

  return positions ? positions.map(normalizeEditorPosition) : null;
};

// Every SCXML document needs the skill package prefix, including imported
// workflows that originally omitted it. Preserve an explicitly supplied
// prefix (which may point at a different skill package) without duplication.
export const buildRustDataModelEntries = (globalDataModel = []) => {
  const entries = (Array.isArray(globalDataModel) ? globalDataModel : []).map((entry) => ({
    id: String(entry?.id || ""),
    expression: serializeEditorValueForScxml(entry?.expr ?? ""),
  }));
  if (!entries.some((entry) => entry.id.trim() === "#_STATE_PREFIX")) {
    entries.unshift({ id: "#_STATE_PREFIX", expression: "'de.unibi.citec.clf.bonsai.skills.'" });
  }
  return entries;
};

export const buildRustStateParameters = (parameters = []) =>
  (Array.isArray(parameters) ? parameters : [])
    .filter(
      (parameter) => Boolean(parameter?.manual) || String(parameter?.expr ?? "").trim() !== "" || String(parameter?.default ?? "").trim() !== "",
    )
    .map(normalizeParameter);

// Explicit declarations belong to the parent document, even without a current
// binding. Dependency-derived requirements never participate in this projection.
// Keyless entries stay visual-only: Bonsai cannot load <slot> without key/state.
const buildManualSlotDeclarations = (manualSlots = []) =>
  (manualSlots || [])
    .map((slot) => ({
      key: String(slot?.key || "").trim(),
      state: String(slot?.inherited?.state || slot?.state || "").trim(),
      xpath: String(slot?.inherited?.xpath || slot?.path || ""),
      inherited: slot?.slotKind === "inheritSlot" || Boolean(slot?.inherited),
    }))
    .filter((slot) => slot.key && slot.state);

// XPath is unique within each source SCXML. Bindings are separate; empty
// definitions and their visual clones are saved only in editor metadata.
export const buildRustSlotDefinitions = ({ nodes = [], manualSlots = [], slotNodes = [] } = {}, slotStateCache = null) => {
  const byPath = new Map();
  const add = (path, properties = {}) => {
    const normalized = String(path || "").trim();
    if (!normalized) return;
    const xpath = normalized.startsWith("/") ? normalized : `/${normalized}`;
    const existing = byPath.get(xpath) || { xpath, typeName: "", inherited: false, positions: [] };
    existing.inherited ||= Boolean(properties.inherited);
    if (!existing.typeName || existing.typeName === "Unknown") {
      existing.typeName = String(properties.type || existing.typeName || "");
    }
    byPath.set(xpath, existing);
    return existing;
  };
  for (const declaration of manualSlots || []) {
    add(declaration?.inherited?.xpath || declaration?.path, {
      inherited: declaration?.slotKind === "inheritSlot" || Boolean(declaration?.inherited),
      type: declaration?.type,
    });
  }
  for (const node of nodes || []) {
    if (node?.data?.isSkillClone || node?.data?.isStateClone) continue;
    // The state projector has already identified unchanged React Flow node data.
    // Reuse its per-node slot contributions, but still merge every contribution
    // in document order: XPath inheritance/type priority must remain unchanged.
    const record = slotStateCache?.entries?.get(node.id);
    const matches = record && record.data === node.data && record.type === node.type &&
      record.parentId === node.parentId;
    let definitions = matches ? record.definitionSlots : null;
    if (!definitions) {
      definitions = [...(node?.data?.inSlots || []), ...(node?.data?.outSlots || [])].map((slot) => ({
        path: slot?.inherited?.xpath || slot?.path,
        inherited: Boolean(slot?.inherited),
        type: slot?.type,
      }));
      if (matches) record.definitionSlots = definitions;
    }
    for (const definition of definitions) {
      add(definition.path, definition);
    }
  }
  for (const visual of slotNodes || []) {
    if (visual?.type !== "slot") continue;
    const definition = add(visual?.data?.path, {
      inherited: Boolean(visual?.data?.currentMachineInherited),
      type: visual?.data?.slotType,
    });
    if (!definition) continue;
    definition.positions.push({
      x: Number(visual?.position?.x || 0), y: Number(visual?.position?.y || 0),
      instanceId: visual?.data?.isSlotClone ? String(visual.id) : null,
      cloneType: visual?.data?.isSlotClone ? "slot" : null,
    });
  }
  return [...byPath.values()];
};

// The SCXML exporter prepares expressions, transitions and absolute clone
// geometry for every state. Slot synchronization needs none of those. Project
// only canonical semantic states, using the *same* shared-state and skill-clone
// selection rules as prepareNodesForScxml. A dangling clone retains the legacy
// exporter behavior (it remains a state until its original is restored).
// Cache ONLY the normalized semantic projection of unchanged editor nodes.
// The graph still gets scanned on each call so that clone references and the
// preferred representative of a shared End/Fatal/Nop state are recalculated.
// A cache belongs to one document bridge, never to the global module.
export const buildRustSlotStateSnapshots = (nodes = [], cache = null) => {
  const prior = cache?.entries;
  const next = cache ? new Map() : null;
  const records = (nodes || []).map((source) => {
    const old = prior?.get(source.id);
    // React Flow may replace a node for a position change while preserving its
    // semantic data. Parent changes must invalidate the cached representative.
    const unchanged = old && old.data === source.data && old.type === source.type &&
      old.parentId === source.parentId;
    const node = unchanged ? old.node : normalizeSharedScxmlStateIdentity(source);
    const sharedKey = unchanged ? old.sharedKey : getSharedScxmlStateKey(node);
    const record = {
      node,
      sharedKey,
      data: source.data,
      type: source.type,
      parentId: source.parentId,
      // Slot arrays are normalized only when this semantic state changes.
      snapshot: unchanged ? old.snapshot : null,
      definitionSlots: unchanged ? old.definitionSlots : null,
    };
    next?.set(source.id, record);
    return record;
  });
  const nodeIds = new Set(records.map(({ node }) => node.id));
  const cloneIds = new Set(records
    .filter(({ node }) => (node.data?.isSkillClone || node.data?.isStateClone) &&
      node.data?.cloneOfNodeId && nodeIds.has(node.data.cloneOfNodeId))
    .map(({ node }) => node.id));

  // For End/Fatal/forwarding Nop, several editor instances represent one
  // semantic state. Prefer a root-level instance, as the SCXML exporter does.
  const canonicalShared = new Map();
  for (const { node, sharedKey } of records) {
    if (cloneIds.has(node.id) || !sharedKey) continue;
    const previous = canonicalShared.get(sharedKey);
    if (!previous || (previous.parentId && !node.parentId)) canonicalShared.set(sharedKey, node);
  }

  const states = [];
  for (const record of records) {
    const { node, sharedKey } = record;
    if (cloneIds.has(node.id)) continue;
    if (sharedKey && canonicalShared.get(sharedKey) !== node) continue;
    if (!record.snapshot) {
      const stateId = String(node.id || "");
      const stateName = getExportFullSkillName(node) || String(node.data?.label || "") || stateId;
      record.snapshot = {
        stateId,
        stateName,
        inputSlots: (node.data?.inSlots || []).map(normalizeSlot),
        outputSlots: (node.data?.outSlots || []).map(normalizeSlot),
      };
    }
    states.push(record.snapshot);
  }
  if (cache) cache.entries = next;
  return states;
};

export const buildRustSlotsSnapshot = (
  { nodes = [], manualSlots = [], slotNodes = [], preparedGraph = null } = {},
  slotStateCache = null,
) => {
  // A supplied preparedGraph is already canonical and is reused directly.
  const states = preparedGraph
    ? preparedGraph.nodes.map((node) => {
        const stateId = String(node?.id || "");
        return {
          stateId,
          stateName: String(node?.data?.fullSkillName || node?.data?.label || stateId),
          inputSlots: (node?.data?.inSlots || []).map(normalizeSlot),
          outputSlots: (node?.data?.outSlots || []).map(normalizeSlot),
        };
      })
    : buildRustSlotStateSnapshots(nodes, slotStateCache);

  return {
    states,
    extraSlotDeclarations: buildManualSlotDeclarations(manualSlots),
    slotDefinitions: buildRustSlotDefinitions({ nodes, manualSlots, slotNodes }, preparedGraph ? null : slotStateCache),
  };
};

// One canonical declaration per (key, state, XPath). The delta command sends
// declarations explicitly because State.inputSlots/outputSlots do not retain
// both inheritedState and inheritedXpath needed for exact SCXML reconstruction.
// Keep the same declaration order as replaceSlotsSnapshot: states first, then
// explicit/manual bindings. Per-document inherited mode wins for each XPath.
export const buildRustSlotDeclarationsSnapshot = ({ states = [], extraSlotDeclarations = [], slotDefinitions = [] } = {}) => {
  const normalizePath = (value) => {
    const path = String(value || "").trim();
    return path && !path.startsWith("/") ? `/${path}` : path;
  };
  const declarations = [];
  const push = (keyValue, stateValue, pathValue, inherited) => {
    const key = String(keyValue || "").trim();
    const state = String(stateValue || "").trim();
    const xpath = normalizePath(pathValue);
    if (key && state && xpath) declarations.push({ key, state, xpath, inherited: Boolean(inherited) });
  };
  for (const state of states) {
    for (const slot of [...(state.inputSlots || []), ...(state.outputSlots || [])]) {
      // The full Rust snapshot ignores unbound/empty-path editor slots.
      if (!String(slot.path || "").trim()) continue;
      const inherited = Boolean(slot.inherited);
      push(
        slot.key,
        inherited && String(slot.inheritedState || "").trim() ? slot.inheritedState : state.stateName,
        inherited && String(slot.inheritedXpath || "").trim() ? slot.inheritedXpath : slot.path,
        inherited,
      );
    }
  }
  for (const slot of extraSlotDeclarations) push(slot.key, slot.state, slot.xpath, slot.inherited);
  const inheritedPaths = new Set([
    ...declarations.filter((slot) => slot.inherited).map((slot) => slot.xpath),
    ...slotDefinitions.filter((slot) => slot.inherited).map((slot) => normalizePath(slot.xpath)),
  ]);
  const seen = new Set();
  return declarations.filter((declaration) => {
    declaration.inherited ||= inheritedPaths.has(declaration.xpath);
    const identity = JSON.stringify([declaration.key, declaration.state, declaration.xpath]);
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
};

export const buildRustParallelLaneMoveContext = ({ nodes = [], laneId } = {}) => {
  const id = String(laneId || "").trim();
  if (!id) return null;

  const lane = (nodes || []).find((candidate) => candidate?.id === id && candidate?.type === "parallelLane");
  if (!lane?.parentId) return null;

  const wrapper = (nodes || []).find(
    (candidate) =>
      candidate?.parentId === id &&
      candidate?.type === "compound" &&
      (candidate?.data?.autoParallelLaneCompound || candidate?.className === "compound-in-lane"),
  );
  const semanticParentId = wrapper?.id || id;
  const memberStateIds = (nodes || [])
    .filter(
      (candidate) =>
        candidate?.parentId === semanticParentId &&
        candidate?.type !== "slot" &&
        candidate?.type !== "parallelLane" &&
        !candidate?.data?.isSkillClone &&
        !candidate?.data?.isStateClone &&
        !candidate?.data?.isSlotClone,
    )
    .map((candidate) => String(candidate.id || "").trim())
    .filter(Boolean);

  return {
    lane: normalizeNode(lane),
    wrapper: wrapper ? normalizeNode(wrapper) : null,
    memberStateIds,
  };
};

export const buildRustEditorNodeSnapshots = ({ nodes = [], stateIds = [], preparedGraph = null } = {}) => {
  const requestedIds = (Array.isArray(stateIds) ? stateIds : [stateIds])
    .map((id) => String(id || "").trim())
    .filter(Boolean);
  if (requestedIds.length === 0) return [];

  const exportNodes = preparedGraph?.nodes || prepareNodesForScxml(nodes || [], requestedIds);
  const { byId } = createEditorNodeIndex(exportNodes);

  return requestedIds
    .map((stateId) => byId.get(stateId))
    .filter(Boolean)
    .map(normalizeNode);
};

export const buildRustEditorStructureSnapshot = ({ nodes = [], edges = [], preparedGraph = null } = {}) => {
  const exportGraph = preparedGraph || prepareGraphForScxml(nodes || [], edges || []);
  return {
    nodes: exportGraph.nodes.map(normalizeNode),
    edges: exportGraph.edges.map(normalizeEdge),
  };
};

export const buildRustEditorExportRequest = ({ nodes, edges, globalDataModel, manualSlots, slotNodes }) => {
  const structure = buildRustEditorStructureSnapshot({ nodes, edges });

  return {
    ...structure,
    dataModel: buildRustDataModelEntries(globalDataModel),
    extraSlotDeclarations: buildManualSlotDeclarations(manualSlots),
    slotDefinitions: buildRustSlotDefinitions({ nodes, manualSlots, slotNodes }),
  };
};

// Compare saveable content, not presentation state or XML/IPC output. The export
// request already excludes routes, collapse/dimensions and the derived slot graph.
export const getWorkflowDocumentFingerprint = ({
  nodes = [],
  edges = [],
  globalDataModel = [],
  manualSlots = [],
  slotNodes = [],
} = {}) => {
  const request = buildRustEditorExportRequest({ nodes, edges, globalDataModel, manualSlots, slotNodes });
  const normalizeBindings = (slots) =>
    slots.map(({ key, state, xpath, inherited }) => {
      const path = xpath.trim();
      return {
        key: key.trim(),
        state: state.trim(),
        xpath: path && !path.startsWith("/") ? `/${path}` : path,
        inherited,
      };
    });
  const boundNodeSlots = (slots, node) =>
    normalizeBindings(
      slots
        // Rust only declares slots with a binding; API type/description are not saved.
        .filter((slot) => slot.path.trim())
        .map((slot) => ({
          key: slot.key,
          state:
            (slot.inherited && slot.inheritedState.trim()) || node.fullSkillName.trim() || node.label.trim() || node.id,
          xpath: (slot.inherited && slot.inheritedXpath.trim()) || slot.path,
          inherited: slot.inherited,
        })),
    ).filter((slot) => slot.key && slot.state && slot.xpath);

  return JSON.stringify({
    ...request,
    nodes: request.nodes.map((node) => ({
      ...node,
      events: node.events.filter((event) => event.target.trim()),
      inputSlots: boundNodeSlots(node.inputSlots, node),
      outputSlots: boundNodeSlots(node.outputSlots, node),
    })),
    extraSlotDeclarations: normalizeBindings(request.extraSlotDeclarations).filter(
      (slot) => slot.xpath && (!slot.inherited || (slot.key && slot.state)),
    ),
  });
};

export const serializeEditorGraphWithRust = async (editorState) =>
  serializeEditorWorkflow(buildRustEditorExportRequest(editorState));

const escapeFallbackXmlAttribute = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

const sanitizeFallbackXmlComment = (value) =>
  String(value ?? "Unknown serializer error")
    .replace(/--+/g, "—")
    .replace(/-$/g, "–")
    .replace(/[\r\n]+/g, " ")
    .trim();

// Code View is also a recovery surface for malformed/legacy editor state. If
// the canonical Rust serializer rejects that state, keep Code View useful by
// emitting a minimal, transition-free SCXML snapshot instead of an error-only
// comment. The fallback intentionally uses editor ids because they are unique
// even when semantic names/transition ids are not.
const buildFallbackEditorScxmlUnsafe = (editorState = {}, error = null) => {
  let sourceNodes = Array.isArray(editorState.nodes) ? editorState.nodes : [];

  try {
    const prepared = prepareGraphForScxml(sourceNodes, Array.isArray(editorState.edges) ? editorState.edges : []);
    if (Array.isArray(prepared?.nodes)) {
      sourceNodes = prepared.nodes;
    }
  } catch (prepareError) {
    // The emergency serializer must not depend on graph normalization
    // succeeding. Raw editor nodes still provide a useful recovery view.
    console.warn("Could not normalize graph for fallback SCXML:", prepareError);
  }

  const allById = new Map(sourceNodes.map((node) => [node.id, node]));
  const isStructuralNode = (node) =>
    node?.type === "parallelLane" ||
    Boolean(node?.data?.autoParallelLaneCompound) ||
    Boolean(node?.data?.isSkillClone) ||
    Boolean(node?.data?.isStateClone) ||
    Boolean(node?.data?.isSlotClone) ||
    node?.type === "slot";
  const semanticNodes = sourceNodes.filter((node) => !isStructuralNode(node));
  const semanticIds = new Set(semanticNodes.map((node) => node.id));

  const resolveSemanticParentId = (node) => {
    let parentId = node?.parentId || null;
    const visited = new Set();

    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      if (semanticIds.has(parentId)) return parentId;
      parentId = allById.get(parentId)?.parentId || null;
    }

    return null;
  };

  const childrenByParent = new Map();
  semanticNodes.forEach((node) => {
    const parentId = resolveSemanticParentId(node);
    if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
    childrenByParent.get(parentId).push(node);
  });

  childrenByParent.forEach((children) => {
    children.sort(
      (left, right) =>
        Number(left.position?.y || 0) - Number(right.position?.y || 0) ||
        Number(left.position?.x || 0) - Number(right.position?.x || 0) ||
        String(left.id).localeCompare(String(right.id)),
    );
  });

  const renderNode = (node, depth) => {
    const indent = "  ".repeat(depth);
    const children = childrenByParent.get(node.id) || [];
    const tag = node.type === "parallel" ? "parallel" : "state";
    const id = escapeFallbackXmlAttribute(node.id || "state");
    const initialChild =
      children.find((child) => child.id === node.data?.initialChildId) ||
      children.find((child) => child.data?.isInitial) ||
      null;
    const initialAttribute =
      tag === "state" && initialChild ? ` initial="${escapeFallbackXmlAttribute(initialChild.id)}"` : "";

    if (children.length === 0) {
      return `${indent}<${tag} id="${id}"${initialAttribute}/>`;
    }

    return [
      `${indent}<${tag} id="${id}"${initialAttribute}>`,
      ...children.map((child) => renderNode(child, depth + 1)),
      `${indent}</${tag}>`,
    ].join("\n");
  };

  const roots = childrenByParent.get(null) || [];
  const initialRoot = roots.find((node) => node.data?.isInitial) || roots[0] || null;
  const initialAttribute = initialRoot ? ` initial="${escapeFallbackXmlAttribute(initialRoot.id)}"` : "";
  const reason = sanitizeFallbackXmlComment(error?.message || error || "Canonical Rust serialization unavailable");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<scxml xmlns="http://www.w3.org/2005/07/scxml" version="1.0"${initialAttribute}>`,
    `  <!-- Recovery SCXML: transitions were omitted because canonical serialization failed: ${reason} -->`,
    ...roots.map((node) => renderNode(node, 1)),
    "</scxml>",
  ].join("\n");
};

export const buildFallbackEditorScxml = (editorState = {}, error = null) => {
  try {
    return buildFallbackEditorScxmlUnsafe(editorState, error);
  } catch (fallbackError) {
    console.error("Emergency SCXML fallback also failed:", fallbackError);
    const reason = sanitizeFallbackXmlComment(
      error?.message || error || fallbackError?.message || fallbackError || "Canonical serialization unavailable",
    );
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<scxml xmlns="http://www.w3.org/2005/07/scxml" version="1.0">',
      `  <!-- Recovery SCXML: editor structure could not be recovered: ${reason} -->`,
      "</scxml>",
    ].join("\n");
  }
};
