import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getExportFullSkillName, getSharedScxmlStateKey } from "../../utils/editorScxml.js";
import { isEditorCloneNode } from "../../utils/editorClones.js";
import { sameRuntimeDocumentIgnoringPositions } from "../../utils/runtimeDocumentCompatibility.js";
import { buildRuntimeTransitionEdgeIndex, findRuntimeTransitionEdgeIds } from "../../utils/runtimeTransitionMatching.js";
import { measureEditorTask } from "../../utils/editorPerf.js";
import { inspectedSubMachineSourceMatches, isRuntimeHistoryDebugEnabled, runtimeSubMachineFocusOffsetY, traceRuntimeHistory } from "../../utils/runtimeSnapshotNavigation.js";
import { useDerivedGraphSnapshot } from "../graph/useEditorGraphMaintenance.js";
import {
  getActiveParallelViews,
  getExitedParallelKeys,
  classifyConfirmedParallelExit,
  runtimeParallelKeysForState,
  runtimeParallelKeysForExplicitContainerExit,
  commonParallelKeysForEmittedSkillEvent,
  parallelOf,
  parallelCameraPlan,
  describeParallelLane,
  lastConfirmedParallelLaneTransitions,
  indexParallelTimelineByLane,
  retainParallelCameraPlan,
} from "../../utils/runtimeParallelContexts.js";

const EMPTY = [];
const MAX_CONTEXTS = 256;
const text = (value) => (typeof value === "string" ? value.trim() : "");

// StateID canonicalizes the skill, not the invocation/instance suffixes.
const runnerId = (value) => {
  const id = text(value);
  const hash = id.indexOf("#");
  const skill = hash < 0 ? id : id.slice(0, hash);
  return skill.slice(skill.lastIndexOf(".") + 1) + (hash < 0 ? "" : id.slice(hash));
};

// A wrapper-level entry is still an event in the parent SCXML. Wait until a
// descendant of that invocation is observed before navigating into its file.
// Never infer this from the transition event name or the wrapper's own entry.
function hasObservedChildRuntimeState(suffix, currentStates, enteredStates, exitedStates) {
  const exited = new Set((exitedStates || EMPTY).map(runnerId));
  return [...(currentStates || EMPTY), ...(enteredStates || EMPTY)].some((item) => {
    const state = runnerId(item);
    return state.length > suffix.length && state.endsWith(suffix) && !exited.has(state);
  });
}

const fingerprint = (tab) => tab?.fingerprint ?? (tab?.isModified ? null : tab?.savedFingerprint);

const contextValid = (context, validTabs) => {
  for (let current = context; current; current = current.parent) {
    if (!validTabs.has(current.document.tab.id)) return false;
  }
  return true;
};

function compileDocument(tab) {
  const nodes = tab.nodes || EMPTY;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const groups = new Map();
  const groupByNodeId = new Map();
  nodes.forEach((node) => {
    if (isEditorCloneNode(node) || !["custom", "submachine"].includes(node.type)) return;
    const identity = text(getExportFullSkillName(node) || node.data?.label);
    if (!identity) return; // Editor UUIDs are never runner aliases.
    const key = getSharedScxmlStateKey(node) || node.id;
    let group = groups.get(key);
    if (!group) {
      group = { id: node.id, identity, type: node.type, src: text(node.data?.src), visualIds: [] };
      groups.set(key, group);
    } else if (!node.parentId && byId.get(group.id)?.parentId) {
      group.id = node.id;
    }
    group.visualIds.push(node.id);
    groupByNodeId.set(node.id, group);
  });
  nodes.forEach((node) => {
    if (!isEditorCloneNode(node)) return;
    const group = groupByNodeId.get(node.data.cloneOfNodeId);
    if (group) group.visualIds.push(node.id);
  });
  return {
    tab,
    byId,
    groups: [...groups.values()],
    containers: nodes.filter((node) => ["parallel", "parallelLane", "compound"].includes(node.type)),
  };
}

function sourceMatchesFile(source, parent, child, includeMapping) {
  const normalize = (value) => {
    const path = text(value).replace(/\\/g, "/");
    const prefix = path.match(/^(?:[A-Za-z]:)?\//)?.[0];
    if (!prefix) return "";
    const parts = [];
    path
      .slice(prefix.length)
      .split("/")
      .forEach((part) => {
        if (part === "..") parts.pop();
        else if (part && part !== ".") parts.push(part);
      });
    return prefix + parts.join("/");
  };
  const symbolic = source.match(/^\$\{([^}]+)\}[\\/](.*)$/);
  let path = source;
  if (symbolic) {
    const base = text(includeMapping?.[symbolic[1]]);
    path = base ? `${base}/${symbolic[2]}` : "";
  } else if (!normalize(path)) {
    const parentPath = text(parent.filePath).replace(/\\/g, "/");
    path = normalize(parentPath)
      ? `${parentPath.slice(0, parentPath.lastIndexOf("/"))}/${path}`
      : "";
  }
  const expected = normalize(path);
  if (expected && expected === normalize(child.filePath)) return true;
  // An includeMapping entry may be unavailable to the editor even though
  // inspectWorkflowForEditorSource already resolved the child. Trust that
  // captured disk inspection only when it came from this exact parent and
  // source declaration; never associate tabs by their filename alone.
  return inspectedSubMachineSourceMatches(source, parent, child);
}

function compileContexts(workflow, tabsSnapshot) {
  if (!workflow?.id) return null;
  const documents = new Map([[workflow.id, compileDocument(workflow)]]);
  const duplicates = new Set();
  (tabsSnapshot || EMPTY).forEach((tab) => {
    if (!tab?.id || tab.id === workflow.id) return;
    // Only source-verified, semantically compatible child documents may join the
    // staged root. Geometry-only movement must not invalidate an invocation.
    // Newly opened sub-SM tabs are checkpointed with savedFingerprint but do
    // not necessarily carry a separate fingerprint field until their first
    // edit. Missing current fingerprint is not a modified document.
    if (!sameRuntimeDocumentIgnoringPositions(tab.savedFingerprint, tab.fingerprint ?? tab.savedFingerprint)) {
      if (isRuntimeHistoryDebugEnabled()) traceRuntimeHistory("resolve.context-rejected", {
        tabId: tab.id, reason: "semantic-fingerprint-mismatch",
        parentTabId: tab.parentTabId || null, sourcePath: tab.sourcePath || null,
        hasSavedFingerprint: typeof tab.savedFingerprint === "string",
        hasCurrentFingerprint: typeof tab.fingerprint === "string",
      });
      return;
    }
    if (documents.has(tab.id)) duplicates.add(tab.id);
    else documents.set(tab.id, compileDocument(tab));
  });
  duplicates.forEach((id) => documents.delete(id));
  const contexts = [{ document: documents.get(workflow.id), suffix: "", parent: null, wrapper: null }];
  const states = new Map();
  const containerStates = new Map();
  const wrappers = [];
  // An invocation is a context, not a tab: the same child file can be invoked
  // more than once. Exact source + parent links prove association, not titles.
  for (let index = 0; index < contexts.length; index += 1) {
    const context = contexts[index];
    context.document.containers.forEach((node) => {
      const identity = text(node.data?.scxmlStateId || node.data?.label || node.id);
      const id = runnerId(identity + context.suffix);
      if (!id) return;
      if (!containerStates.has(id)) containerStates.set(id, []);
      containerStates
        .get(id)
        .push({ context, group: { id: node.id, identity, type: node.type, visualIds: [node.id] } });
    });
    context.document.groups.forEach((group) => {
      if (group.type === "custom" && !group.src) {
        const id = runnerId(group.identity + context.suffix);
        if (!states.has(id)) states.set(id, []);
        states.get(id).push({ context, group });
      } else if (group.type === "submachine" && group.src) {
        const suffix = `#${group.identity}${context.suffix}`;
        wrappers.push({ context, group, suffix });
        const children = [...documents.values()].filter(
          ({ tab }) =>
            tab.parentTabId === context.document.tab.id &&
            text(tab.sourcePath) === group.src &&
            sourceMatchesFile(group.src, context.document.tab, tab, workflow.includeMapping),
        );
        const child = children.length === 1 ? children[0] : null;
        if (!child && isRuntimeHistoryDebugEnabled()) {
          traceRuntimeHistory("resolve.child-context-rejected", {
            parentTabId: context.document.tab.id, wrapper: group.identity, source: group.src,
            candidateCount: children.length,
            candidates: [...documents.values()]
              .filter(({ tab }) => tab.parentTabId === context.document.tab.id || tab.sourcePath === group.src)
              .map(({ tab }) => ({
                tabId: tab.id,
                parentMatches: tab.parentTabId === context.document.tab.id,
                sourceMatches: text(tab.sourcePath) === group.src,
                fileMatches: sourceMatchesFile(group.src, context.document.tab, tab, workflow.includeMapping),
                hasDiskSource: Boolean(tab.diskSource?.src && tab.diskSource?.currentFilePath),
              })),
          });
        }
        let ancestor = context;
        while (ancestor && ancestor.document !== child) ancestor = ancestor.parent;
        if (child && !ancestor && contexts.length < MAX_CONTEXTS) {
          contexts.push({ document: child, suffix, parent: context, wrapper: group });
        }
      }
    });
  }
  return { workflow, contexts, states, containerStates, wrappers };
}

/** Find the document that owns a selectable runtime snapshot. Runtime suffixes
 * are invocation identities, not display labels: `Wait` and `Wait#child`
 * must never be resolved against each other's tabs. If a child has not been
 * opened, return its verified wrapper so navigation can load it first. */
export function resolveRuntimeSnapshotLocation(workflow, tabsSnapshot, frame, focusTarget = null) {
  const model = compileContexts(workflow, tabsSnapshot || []);
  if (!model || !frame) {
    traceRuntimeHistory("resolve.unavailable", { hasWorkflow: Boolean(workflow?.id), hasFrame: Boolean(frame) });
    return null;
  }
  const report = (result, reason, candidates) => {
    if (isRuntimeHistoryDebugEnabled()) traceRuntimeHistory("resolve.snapshot", {
      reason, result, candidates,
      contexts: model.contexts.map((context) => ({
        tabId: context.document.tab.id, suffix: context.suffix,
        parentTabId: context.parent?.document.tab.id || null,
      })),
      wrappers: model.wrappers.map((wrapper) => ({
        parentTabId: wrapper.context.document.tab.id, suffix: wrapper.suffix,
        src: wrapper.group.src, identity: wrapper.group.identity,
        childLoaded: model.contexts.some((context) =>
          context.parent === wrapper.context && context.wrapper === wrapper.group),
      })),
      matches: candidates.map((id) => ({ id,
        state: (model.states.get(id) || []).map((entry) => entry.context.document.tab.id),
        container: (model.containerStates.get(id) || []).map((entry) => entry.context.document.tab.id),
      })),
    });
    return result;
  };
  let candidates = [
    frame.transition?.source,
    frame.state,
    frame.transition?.target,
  ].map(runnerId).filter(Boolean);
  // During historical lane following, the current frame may have been emitted
  // by a different lane. Focus the selected lane's *as-of* active skill,
  // never a sibling or a future entry. Overview resolves to the container.
  if (focusTarget?.parallelKey) {
    const view = getActiveParallelViews(model, (frame.activeStates || []).map(runnerId))
      .find((item) => !item.exiting && item.key === focusTarget.parallelKey);
    if (view) {
      if (!focusTarget.laneId) {
        return report({ tabId: view.context.document.tab.id, nodeId: view.node.id, state: null },
          "parallel-overview", [focusTarget.parallelKey]);
      }
      const lane = view.lanes.find((item) => item.id === focusTarget.laneId);
      if (lane) {
        if (!lane.states.length) {
          return report({ tabId: view.context.document.tab.id, nodeId: lane.id, state: null },
            "parallel-lane-without-state", [focusTarget.laneId]);
        }
        candidates = [...lane.states].reverse();
      }
    }
  }
  const unique = [...new Set(candidates)];
  const contexts = model.wrappers || EMPTY;
  // A transition INTO a sourced sub-SM and the wrapper's own entry snapshot
  // are events in the PARENT SCXML. They must never open the child tab, even
  // when that child is already inspected. Its first actual child state is a
  // separate, subsequent snapshot and resolves using the invocation suffix.
  const wrapperBoundaryState = frame.kind === "transition" && frame.transition
    ? runnerId(frame.transition.target)
    : !frame.transition && frame.state ? runnerId(frame.state) : "";
  if (wrapperBoundaryState) {
    const matching = contexts.filter((wrapper) =>
      runnerId(wrapper.group.identity + wrapper.context.suffix) === wrapperBoundaryState);
    if (matching.length === 1) {
      const wrapper = matching[0];
      return report({
        tabId: wrapper.context.document.tab.id,
        nodeId: wrapper.group.id,
        state: wrapperBoundaryState,
      }, "wrapper-boundary-in-parent", unique);
    }
  }
  const depth = (id) => Math.max(0, ...contexts.flatMap((wrapper) => {
    if (id.length > wrapper.suffix.length && id.endsWith(wrapper.suffix)) return [wrapper.suffix.length + 1];
    // A wrapper target is the entry into a child document, not an ordinary
    // root skill. Prefer it over an unrelated parent transition endpoint.
    if (runnerId(wrapper.group.identity + wrapper.context.suffix) === id)
      return [wrapper.context.suffix.length + 1];
    return [];
  }));
  // A transition crossing a document boundary belongs to its deeper endpoint;
  // for transitions at the same depth, retain the source-first behavior.
  unique.sort((a, b) => depth(b) - depth(a));
  for (const id of unique) {
    const matches = model.states.get(id) || model.containerStates.get(id) || EMPTY;
    if (matches.length === 1) {
      const entry = matches[0];
      return report({ tabId: entry.context.document.tab.id, nodeId: entry.group.id, state: id },
        "unique-state", unique);
    }
    const nested = contexts
      .filter((wrapper) => id.length > wrapper.suffix.length && id.endsWith(wrapper.suffix))
      .sort((a, b) => b.suffix.length - a.suffix.length);
    if (nested.length) {
      const wrapper = nested[0];
      const child = model.contexts.find((context) => context.parent === wrapper.context && context.wrapper === wrapper.group);
      if (child) return report({ tabId: child.document.tab.id, nodeId: null, state: id },
        "child-context-but-no-matching-node", unique);
      return report({
        state: id,
        openWrapper: {
          parentTabId: wrapper.context.document.tab.id,
          identity: wrapper.group.identity,
          src: wrapper.group.src,
          suffix: wrapper.suffix,
        },
      }, "child-context-not-loaded", unique);
    }
    const matchingWrappers = contexts.filter((wrapper) => runnerId(wrapper.group.identity + wrapper.context.suffix) === id);
    if (matchingWrappers.length === 1) {
      const wrapper = matchingWrappers[0];
      // A snapshot for the wrapper itself navigates to its child document.
      const child = model.contexts.find((context) => context.parent === wrapper.context && context.wrapper === wrapper.group);
      if (child) return report({ tabId: child.document.tab.id, nodeId: null, state: id },
        "wrapper-loaded", unique);
      return report({
        state: id,
        openWrapper: {
          parentTabId: wrapper.context.document.tab.id,
          identity: wrapper.group.identity,
          src: wrapper.group.src,
          suffix: wrapper.suffix,
        },
      }, "wrapper-not-loaded", unique);
    }
  }
  return report(null, "no-matching-state-or-wrapper", unique);
}

/** Resolve a runtime skill ID against the same proven invocation contexts
 * used by active-state highlighting. A child state can have an instance suffix. */
export function resolveRuntimeSkill(workflow, tabsSnapshot, stateId) {
  const model = compileContexts(workflow, tabsSnapshot || []);
  const matches = model?.states.get(String(stateId || "")) || [];
  if (matches.length !== 1) return null;
  const { context, group } = matches[0];
  const node = context.document.byId.get(group.id);
  return node ? { tab: context.document.tab, node } : null;
}

function projectEntry(entry, tabId, validTabs, visibleById) {
  let { context, group, contextual = false } = entry;
  while (context && (context.document.tab.id !== tabId || !contextValid(context, validTabs))) {
    group = context.wrapper;
    context = context.parent;
    contextual = true;
  }
  if (!context || !group) return { ids: EMPTY, cameraIds: EMPTY, contextual: true };
  const ids = group.visualIds.filter((id) => visibleById.has(id));
  if (ids.length) return { ids, cameraIds: ids.includes(group.id) ? [group.id] : ids, contextual };
  let node = context.document.byId.get(group.id);
  const visited = new Set();
  while (node?.parentId && !visited.has(node.parentId)) {
    visited.add(node.parentId);
    node = context.document.byId.get(node.parentId);
    const visible = visibleById.get(node?.id);
    if (visible && ["compound", "parallel"].includes(visible.type) && visible.data?.isCollapsed) {
      return { ids: [visible.id], cameraIds: [visible.id], contextual: true };
    }
  }
  return { ids: EMPTY, cameraIds: EMPTY, contextual: true };
}

function projectLive(previous, model, stateIds, validTabs, activeTabId, visibleNodes, enabled) {
  const unresolvedStates = [];
  const entries = [];
  stateIds.forEach((id) => {
    const matches = model?.states.get(id) || model?.containerStates.get(id) || EMPTY;
    const wrapperEntries = (model?.wrappers || EMPTY).filter(
      (wrapper) => runnerId(wrapper.group.identity + wrapper.context.suffix) === id,
    );
    if (matches.length === 1) entries.push(matches[0]);
    else if (wrapperEntries.length === 1) entries.push(wrapperEntries[0]);
    else {
      unresolvedStates.push(id);
      const candidates = (model?.wrappers || EMPTY).filter(
        (wrapper) => id.length > wrapper.suffix.length && id.endsWith(wrapper.suffix),
      );
      const longest = Math.max(0, ...candidates.map((wrapper) => wrapper.suffix.length));
      const closest = candidates.filter((wrapper) => wrapper.suffix.length === longest);
      if (closest.length === 1) entries.push({ ...closest[0], contextual: true });
    }
  });
  const visibleById = new Map(visibleNodes.filter((node) => !node.hidden).map((node) => [node.id, node]));
  const classes = new Map();
  const camera = new Set();
  if (enabled)
    entries.forEach((entry) => {
      const projected = projectEntry(entry, activeTabId, validTabs, visibleById);
      projected.ids.forEach((id) => {
        if (!classes.has(id) || !projected.contextual) {
          classes.set(id, projected.contextual ? "runtime-live-context-node" : "runtime-log-target-node");
        }
      });
      projected.cameraIds.forEach((id) => camera.add(id));
    });
  const painted = new Map();
  const nodes = classes.size
    ? visibleNodes.map((node) => {
        const extra = classes.get(node.id);
        if (!extra) return node;
        const className = [...new Set([...text(node.className).split(/\s+/).filter(Boolean), extra])].join(" ");
        if (className === node.className) return node;
        const cached = previous?.painted.get(node.id);
        const decorated =
          cached?.source === node && cached.node.className === className ? cached.node : { ...node, className };
        painted.set(node.id, { source: node, node: decorated });
        return decorated;
      })
    : visibleNodes;
  // A parallel set spanning invocation contexts stays at the root. Only one
  // proven invocation may pull the camera into an already-open child tab.
  const uniqueContext =
    entries.length === stateIds.length &&
    entries.length &&
    !entries.some((entry) => entry.contextual || entry.context !== entries[0].context);
  let target = uniqueContext ? entries[0].context : null;
  while (target && !contextValid(target, validTabs)) target = target.parent;
  // An active child view must not be pulled back to the root merely because
  // another Parallel lane is running in a different invocation context.
  const currentViewActive = entries.some((entry) => entry.context.document.tab.id === activeTabId);
  return {
    nodes,
    painted,
    cameraIds: [...camera].sort(),
    unresolvedStates,
    targetTabId: currentViewActive ? activeTabId : target?.document.tab.id || model?.workflow.id,
  };
}

/** Read-only, loaded-version-bound active-runner paint and optional camera follow.
 * Keep workflow/tabsSnapshot immutable and stable for one run; pass display nodes,
 * never this projection back into the editor's semantic document.
 */
export function useLiveExecution({
  liveExecution,
  runtimeTimeline,
  onOpenSubMachine,
  onExpandContainer,
  tabs = EMPTY,
  activeTabId,
  activeDocumentGeneration,
  activeFingerprint,
  visibleNodes = EMPTY,
  visibleEdges = EMPTY,
  fitView,
  getViewport,
  setViewport,
  switchTab,
  suspendFollow = false,
  getActiveDocumentIdentity,
  canvasReadyIdentity,
  isCanvasPlacementReady,
}) {
  const workflow = liveExecution?.workflow;
  const tabsSnapshot = liveExecution?.tabsSnapshot;
  // Newly opened child tabs may not have been open when the root workflow was
  // loaded. Include only pristine, source-verified tabs; compileContexts still
  // validates the invocation chain and the saved file path.
  const model = useMemo(() => {
    if (!workflow) return null;
    const atLoad = new Set((tabsSnapshot || EMPTY).map((tab) => tab.id));
    const available = [
      ...(tabsSnapshot || EMPTY),
      ...tabs.filter((tab) => !atLoad.has(tab.id)).map((tab) => ({
        ...tab,
        // `checkpointTab()` sets savedFingerprint but not fingerprint.
        // For the active document use the live semantic fingerprint, not an
        // optional/stale tab field. Position-only edits are compatible with
        // the running state machine; actual semantic edits are not.
        fingerprint: tab.id === activeTabId
          ? activeFingerprint
          : tab.fingerprint ?? tab.savedFingerprint,
      })),
    ];
    return compileContexts(workflow, available);
  }, [workflow, tabsSnapshot, tabs, activeTabId, activeFingerprint]);
  // Preserve WebSocket entry order for deterministic first-lane following.
  const orderedStates = [...new Set((liveExecution?.snapshot?.currentStates || EMPTY).map(runnerId).filter(Boolean))];
  // Snapshot ownership must remain visible when an entering/exiting child has
  // no active leaf left (e.g. the transition just exited its last skill).
  // This also paints the enclosing sub-SM node when viewing its parent tab.
  const snapshot = liveExecution?.snapshot;
  const contextualState = snapshot?.transition?.source ||
    (liveExecution?.watching === false || snapshot?.enteredStates?.length ? snapshot?.state : null);
  const highlightedStates = contextualState
    ? [...new Set([...orderedStates, runnerId(contextualState)].filter(Boolean))]
    : orderedStates;
  const statesKey = JSON.stringify(highlightedStates);
  const validTabs = useMemo(() => {
    const result = new Set();
    const currentTabs = new Map(tabs.map((tab) => [tab.id, tab]));
    model?.contexts.forEach(({ document: { tab } }) => {
      const current = currentTabs.get(tab.id);
      const generation = tab.id === activeTabId ? activeDocumentGeneration : current?.documentGeneration;
      const currentFingerprint = tab.id === activeTabId ? activeFingerprint : fingerprint(current);
      if (
        current &&
        current.filePath === tab.filePath &&
        current.parentTabId === tab.parentTabId &&
        text(current.sourcePath) === text(tab.sourcePath) &&
        tab.documentGeneration != null &&
        generation === tab.documentGeneration &&
        sameRuntimeDocumentIgnoringPositions(tab.fingerprint, currentFingerprint)
      )
        result.add(tab.id);
    });
    return result;
  }, [model, tabs, activeTabId, activeDocumentGeneration, activeFingerprint]);
  const status = liveExecution?.snapshot?.status;
  const following = Boolean(liveExecution?.following && liveExecution?.action !== "stop");
  const rootValid = Boolean(model && validTabs.has(workflow.id));
  const liveActive =
    rootValid &&
    Boolean(
      model?.contexts.some((context) => context.document.tab.id === activeTabId && contextValid(context, validTabs)),
    ) &&
    following &&
    (["RUNNING", "PAUSED"].includes(status) ||
      (liveExecution?.watching === false && Boolean(liveExecution?.snapshot)));
  const transition = liveExecution?.snapshot?.transition;
  const transitions = liveExecution?.snapshot?.transitions?.length
    ? liveExecution.snapshot.transitions
    : transition
      ? [transition]
      : EMPTY;
  const exitedParallelKeys = useMemo(
    () => getExitedParallelKeys(model, transitions),
    [model, transitions],
  );
  // The Run control receives actual raw transition events before React has
  // necessarily committed a new canvas frame. Classify parallel exits here,
  // using the same compiled, invocation-qualified SCXML model as highlighting.
  const classifyRuntimeParallelExit = useMemo(() => (transition, activeStates) =>
    classifyConfirmedParallelExit(model, transition, activeStates), [model]);
  const runtimeParallelKeysForPendingState = useMemo(() => (state, eventName, activeStates) =>
    state ? runtimeParallelKeysForState(model, state)
      : commonParallelKeysForEmittedSkillEvent(model, eventName, activeStates), [model]);
  const runtimeParallelKeysForContainerExit = useMemo(() => (state) =>
    runtimeParallelKeysForExplicitContainerExit(model, state), [model]);
  const parallelViews = useMemo(() => {
    const snapshot = liveExecution?.snapshot || {};
    return getActiveParallelViews(model, orderedStates, {
      exitingStates: snapshot.exitingStates,
      exitedParallelKeys,
    });
  }, [
    model,
    statesKey,
    liveExecution?.snapshot?.exitingStates,
    liveExecution?.snapshot?.transitions,
    exitedParallelKeys,
  ]);
  const presentedParallelViews = useMemo(() => parallelViews.map((view) => ({
    ...view,
    lanes: view.lanes.map((lane) => ({
      ...lane,
      ...describeParallelLane(lane, model),
      uncertain: Boolean(liveExecution?.snapshot?.partiallyUnknown),
    })),
  })), [parallelViews, model, liveExecution?.snapshot?.partiallyUnknown]);
  const runtimeLaneTimelineIndices = useMemo(
    () => runtimeTimeline?.watching === false
      ? indexParallelTimelineByLane(model, runtimeTimeline.frames)
      : new Map(),
    [model, runtimeTimeline?.frames, runtimeTimeline?.watching],
  );
  const perLaneTransitions = useMemo(() => lastConfirmedParallelLaneTransitions(
    model, parallelViews, runtimeTimeline?.frames, liveExecution?.snapshot,
  ), [model, parallelViews, runtimeTimeline?.frames, liveExecution?.snapshot]);
  const displayedTransitions = useMemo(() => {
    if (!perLaneTransitions.length) return transitions;
    const items = [...perLaneTransitions];
    for (const item of transitions) {
      if (!items.some((entry) => entry.source === item.source && entry.target === item.target && entry.event === item.event)) {
        items.push(item);
      }
    }
    return items;
  }, [perLaneTransitions, transitions]);
  const exitTargetCameraIds = useMemo(() => {
    if (!exitedParallelKeys.length || !model) return EMPTY;
    return [...new Set(transitions.flatMap((item) => {
      const matches = model.states.get(runnerId(item.target)) || model.containerStates?.get(runnerId(item.target)) || EMPTY;
      if (matches.length !== 1 || matches[0].context.document.tab.id !== activeTabId) return EMPTY;
      return matches[0].group.visualIds;
    }))];
  }, [exitedParallelKeys, transitions, model, activeTabId]);
  const visibleById = useMemo(
    () => new Map(visibleNodes.filter((node) => !node.hidden).map((node) => [node.id, node])),
    [visibleNodes],
  );
  const currentParallelPlan = useMemo(() => parallelCameraPlan(
    parallelViews, liveExecution?.parallelFocus, activeTabId, (state) => {
      const matches = model?.states.get(state) || model?.containerStates?.get(state) || EMPTY;
      if (matches.length !== 1) return EMPTY;
      return projectEntry(matches[0], activeTabId, validTabs, visibleById).cameraIds;
    },
  ), [parallelViews, liveExecution?.parallelFocus, activeTabId, model, validTabs, visibleById]);
  const lastParallelPlanRef = useRef({ workflow: null, plan: null });
  const previousParallelPlan = lastParallelPlanRef.current.workflow === workflow
    ? lastParallelPlanRef.current.plan : null;
  const parallelPlan = retainParallelCameraPlan(
    currentParallelPlan, previousParallelPlan, exitedParallelKeys, orderedStates, model, status,
  );
  useLayoutEffect(() => {
    lastParallelPlanRef.current = { workflow, plan: parallelPlan };
  }, [workflow, parallelPlan]);
  const transitionEdgeIndex = useMemo(
    () => liveActive && displayedTransitions.length > 0
      ? measureEditorTask(
          "Runtime transition edge index",
          () => buildRuntimeTransitionEdgeIndex(visibleEdges),
          { edgeCount: visibleEdges.length },
        )
      : null,
    [liveActive, displayedTransitions.length, visibleEdges],
  );
  const activeTransition = useMemo(() => {
    if (!displayedTransitions.length || !model || !liveActive) return null;
    const find = (state) => {
      const matches = model.states.get(runnerId(state)) || model.containerStates.get(runnerId(state)) || EMPTY;
      if (matches.length === 1) return matches[0];
      const stateId = runnerId(state);
      const context = model.contexts.find((entry) => entry.document.tab.id === activeTabId);
      const candidates = [...(context?.document.byId.values() || [])].filter((node) =>
        [node.data?.scxmlStateId, node.data?.fullSkillName, node.data?.label, node.id].some(
          (value) => runnerId(value) === stateId,
        ),
      );
      return candidates.length === 1 ? { context, group: { visualIds: [candidates[0].id] } } : null;
    };
    const ids = new Set();
    const currentIds = new Set();
    const sourceIds = new Set();
    const targetIds = new Set();
    for (const item of displayedTransitions) {
      const source = find(item.source);
      const target = find(item.target);
      if (!source || source.context.document.tab.id !== activeTabId) continue;
      const from = new Set(source.group.visualIds);
      // The transition may lead to a final state or a different invocation
      // context. In that case the source is still a valid focus target in
      // the currently opened child, but no cross-document edge can be drawn.
      from.forEach((id) => sourceIds.add(id));
      if (!target || target.context.document.tab.id !== activeTabId) continue;
      const to = new Set(target.group.visualIds);
      const isCurrentTransition = transitions.some((current) => current.source === item.source &&
        current.target === item.target && current.event === item.event);
      findRuntimeTransitionEdgeIds(visibleEdges, from, to, item, transitionEdgeIndex).forEach((id) => {
        ids.add(id);
        if (isCurrentTransition) currentIds.add(id);
      });
      to.forEach((id) => targetIds.add(id));
    }
    return sourceIds.size
      ? { ids, currentIds, cameraIds: [...new Set([...sourceIds, ...targetIds])], sourceIds, targetIds }
      : null;
  }, [displayedTransitions, transitions, model, liveActive, activeTabId, transitionEdgeIndex]);
  const runtimeEdges = useMemo(() => {
    if (!activeTransition?.ids.size) return visibleEdges;
    return visibleEdges.map((edge) =>
      activeTransition.ids.has(edge.id)
        ? {
            ...edge,
            className: [...new Set(`${edge.className || ""} runtime-live-active-edge${liveExecution?.snapshot?.partiallyUnknown && !activeTransition.currentIds.has(edge.id) ? " runtime-live-uncertain-edge" : ""}`.split(/\s+/))].join(" "),
            animated: false,
            markerEnd: edge.markerEnd ? { ...edge.markerEnd, color: "#eab308" } : edge.markerEnd,
          }
        : edge,
    );
  }, [visibleEdges, activeTransition, liveExecution?.snapshot?.partiallyUnknown]);
  const projection = useDerivedGraphSnapshot(
    [model, statesKey, validTabs, activeTabId, visibleNodes, liveActive],
    (previous) => projectLive(previous, model, JSON.parse(statesKey), validTabs, activeTabId, visibleNodes, liveActive),
  );
  useEffect(() => {
    if (!isRuntimeHistoryDebugEnabled() || liveExecution?.watching !== false) return;
    const resolved = highlightedStates.map((state) => {
      const matches = model?.states.get(state) || model?.containerStates.get(state) || EMPTY;
      return { state, matches: matches.map((entry) => ({
        tabId: entry.context.document.tab.id, nodeId: entry.group.id,
        contextValid: contextValid(entry.context, validTabs),
      })) };
    });
    traceRuntimeHistory("canvas.historical-projection", {
      activeTabId, frameState: liveExecution?.snapshot?.state || null,
      watching: liveExecution?.watching, status, following, liveActive, rootValid,
      validTabs: [...validTabs], contexts: (model?.contexts || []).map((context) => ({
        tabId: context.document.tab.id, suffix: context.suffix,
        parentTabId: context.parent?.document.tab.id || null,
      })),
      resolved, unresolvedStates: projection.unresolvedStates,
      paintedNodes: projection.nodes.filter((node) =>
        /runtime-log-target-node|runtime-live-context-node/.test(node.className || "")
      ).map((node) => ({ id: node.id, type: node.type })).slice(0, 40),
    });
  }, [liveExecution?.watching, liveExecution?.snapshot, activeTabId, validTabs,
    highlightedStates.join("|"), model, status, following, liveActive, rootValid, projection]);
  // The runtime still considers a skill active after it emits an exit event
  // while Manual Events is enabled. Its running ring must nevertheless stop.
  // Resolve by the same invocation-qualified state map as other highlights;
  // matching only "Wait" would stop the parent and the child together.
  const manualReadyNodeIds = useMemo(() => {
    if (!model || liveExecution?.watching === false) return new Set();
    const visibleById = new Map(visibleNodes.filter((node) => !node.hidden).map((node) => [node.id, node]));
    const ready = new Set((liveExecution?.snapshot?.manualReadyStates || EMPTY).map(runnerId));
    const visualIds = (state) => {
      const matches = model.states.get(state) || EMPTY;
      if (matches.length !== 1) return EMPTY;
      return projectEntry(matches[0], activeTabId, validTabs, visibleById).ids;
    };
    const finished = new Set([...ready].flatMap(visualIds));
    // If two concurrent skills project to a single collapsed/wrapper node,
    // keep that node animating while *any* represented skill is still running.
    orderedStates.filter((id) => !ready.has(id)).flatMap(visualIds).forEach((id) => finished.delete(id));
    return finished;
  }, [model, validTabs, activeTabId, visibleNodes, statesKey, liveExecution?.snapshot?.manualReadyStates, liveExecution?.watching]);
  const runtimeNodes = useMemo(() => {
    return projection.nodes.map((node) => {
      const existing = String(node.className || "").split(/\s+/).filter(Boolean);
      const active = existing.includes("runtime-log-target-node") || existing.includes("runtime-live-context-node");
      const readyForManualDispatch = manualReadyNodeIds.has(node.id) && active;
      const animate = liveActive && liveExecution?.watching !== false && status === "RUNNING" && active && !readyForManualDispatch;
      const transitionSource = activeTransition?.sourceIds.has(node.id);
      const transitionTarget = activeTransition?.targetIds.has(node.id);
      const selectedLane = liveExecution?.parallelFocus?.laneId === node.id &&
        presentedParallelViews.some((view) => view.key === liveExecution.parallelFocus.parallelKey &&
          view.context.document.tab.id === activeTabId && !view.exiting);
      if (!animate && !readyForManualDispatch && !transitionSource && !transitionTarget && !selectedLane) return node;
      if (animate) existing.push("runtime-live-running-node");
      if (readyForManualDispatch) existing.push("runtime-live-manual-ready-node");
      // Transition focus is a second overlay. Never remove the active
      // state highlight while decorating its incoming/outgoing edge.
      if (transitionSource) existing.push("runtime-live-transition-source");
      if (transitionTarget) existing.push("runtime-live-transition-target");
      if (selectedLane) existing.push("runtime-followed-lane");
      return { ...node, className: existing.join(" ") };
    });
  }, [projection.nodes, activeTransition, liveActive, status, liveExecution?.watching, manualReadyNodeIds, liveExecution?.parallelFocus, presentedParallelViews, activeTabId]);
  useEffect(() => {
    if (!isRuntimeHistoryDebugEnabled() || liveExecution?.watching !== false) return;
    traceRuntimeHistory("canvas.final-highlights", {
      activeTabId, liveActive,
      nodes: runtimeNodes.filter((node) => /runtime-(?:log-target-node|live-context-node|live-transition-source|live-transition-target|followed-lane)/
        .test(node.className || "")).slice(0, 40).map((node) => ({ id: node.id, className: node.className })),
      edges: runtimeEdges.filter((edge) => /runtime-live-active-edge/.test(edge.className || ""))
        .slice(0, 40).map((edge) => ({ id: edge.id, className: edge.className })),
    });
  }, [liveExecution?.watching, activeTabId, liveActive, runtimeNodes, runtimeEdges]);
  const historicalSnapshotCameraIds = useMemo(() => {
    if (liveExecution?.watching !== false || liveExecution?.parallelFocus?.laneId ||
        liveExecution?.historyOverviewKey || !model) return EMPTY;
    const state = runnerId(liveExecution?.snapshot?.transition?.source || liveExecution?.snapshot?.state);
    const matches = model.states.get(state) || model.containerStates?.get(state) || EMPTY;
    return matches.length === 1
      ? projectEntry(matches[0], activeTabId, validTabs, visibleById).cameraIds
      : EMPTY;
  }, [liveExecution?.watching, liveExecution?.parallelFocus?.laneId,
      liveExecution?.historyOverviewKey, liveExecution?.snapshot?.transition?.source, liveExecution?.snapshot?.state,
      model, activeTabId, validTabs, visibleById]);
  const explicitHistoricalCameraIds = useMemo(() => {
    const target = liveExecution?.historicalFocusTarget;
    if (liveExecution?.watching !== false || target?.tabId !== activeTabId) return EMPTY;
    return (target.nodeIds || []).filter((id) => visibleById.has(id));
  }, [liveExecution?.watching, liveExecution?.historicalFocusTarget, activeTabId, visibleById]);
  const followRef = useRef({ model: null, focusKey: null, enabled: false, pending: null });
  const explicitFocus = liveExecution?.focusRequest !== followRef.current.focusRequest;
  const wantsCamera = following && Boolean(liveExecution?.followCamera) &&
    ((status === "RUNNING" && liveExecution?.watching !== false) ||
      (["RUNNING", "PAUSED"].includes(status) && explicitFocus));
  const action = liveExecution?.action;
  const attemptedOpenRef = useRef({
    workflow: null,
    keys: new Set(),
    retryCounts: new Map(),
    parallelLocks: new Map(),
    manualTab: false,
    lastTab: null,
    expectedTab: null,
  });
  const [autoOpenRetryRevision, setAutoOpenRetryRevision] = useState(0);
  const autoOpenRetryTimersRef = useRef(new Set());
  useEffect(() => () => {
    for (const timer of autoOpenRetryTimersRef.current) clearTimeout(timer);
    autoOpenRetryTimersRef.current.clear();
  }, []);
  // Invocation suffixes are the authoritative context identifiers used by
  // Bonsai runtime IDs. Keep them available to the timeline even after a
  // child execution finishes, so only the sub-SM part becomes a display badge.
  const runtimeTabContexts = useMemo(
    () => (model?.contexts || []).filter((context) => contextValid(context, validTabs)).map((context) => ({
      tabId: context.document.tab.id,
      suffix: context.suffix,
    })),
    [model, validTabs],
  );
  // Runtime state IDs include the invoking sub-SM context. Map each unique
  // qualified state to a node in THIS tab; a parent `Wait` must not decorate
  // a child `Wait` merely because their visible names match.
  const runtimeParameterNodeIds = useMemo(() => {
    const owned = new Map();
    for (const [runtimeState, matches] of model?.states || EMPTY) {
      if (matches.length !== 1) continue;
      const { context, group } = matches[0];
      if (context.document.tab.id !== activeTabId || !contextValid(context, validTabs)) continue;
      owned.set(runtimeState, group.id);
    }
    return owned;
  }, [model, validTabs, activeTabId]);
  const snapshotInvocationSuffixes = useMemo(
    () => (model?.wrappers || []).map((wrapper) => {
      const names = [wrapper.group.identity];
      for (let context = wrapper.context; context?.wrapper; context = context.parent)
        names.push(context.wrapper.identity);
      return {
        suffix: wrapper.suffix,
        names: names.reverse().map((name) => runnerId(name)),
      };
    }),
    [model],
  );
  const activeSubMachines = useMemo(
    () =>
      model?.wrappers
        .map((wrapper) => {
          const matchingStates = orderedStates.filter(
            (state) => state.length > wrapper.suffix.length && state.endsWith(wrapper.suffix),
          );
          if (!matchingStates.length) return null;
          const parallel = parallelOf(wrapper.context, wrapper.group.id);
          return {
            key: `${wrapper.context.suffix}:${wrapper.group.id}`,
            src: wrapper.group.src,
            identity: wrapper.group.identity,
            name: wrapper.group.identity.split(".").at(-1),
            parallelKey: parallel?.key || null,
            parallelName: parallel?.node.data?.label || "",
            lane: parallel?.lane?.data?.label || "",
            activeStates: matchingStates,
          };
        })
        .filter(Boolean) || [],
    [model, statesKey],
  );

  useLayoutEffect(() => {
    const navigation = attemptedOpenRef.current;
    if (navigation.workflow !== workflow) {
      attemptedOpenRef.current = {
        workflow,
        keys: new Set(),
        retryCounts: new Map(),
        parallelLocks: new Map(),
        manualTab: false,
        lastTab: activeTabId,
        expectedTab: null,
      };
    }
    const nav = attemptedOpenRef.current;
    if (nav.lastTab !== null && nav.lastTab !== activeTabId) {
      // Switching tabs manually takes precedence until a new Parallel run.
      // Historical tab changes come from App's snapshot owner resolver.
      // They are not user tab selections and must not poison later live follow.
      if (liveExecution?.watching !== false && nav.expectedTab !== "*" && nav.expectedTab !== activeTabId)
        nav.manualTab = true;
      nav.expectedTab = null;
    }
    nav.lastTab = activeTabId;
    const currentStates = orderedStates;
    const activeKeys = new Set(parallelViews.map((view) => view.key));
    // An unresolved child state during tab hydration is not a Parallel exit.
    // Keep lane ownership until an explicit exit or a configuration of
    // entirely resolved states outside every active Parallel proves it ended.
    const allKnownOutside = currentStates.length > 0 && !activeKeys.size &&
      currentStates.every((state) => {
        const matches = model?.states.get(state) || model?.containerStates?.get(state) || EMPTY;
        return matches.length === 1;
      });
    for (const key of nav.parallelLocks.keys()) {
      if (exitedParallelKeys.includes(key) || allKnownOutside) nav.parallelLocks.delete(key);
    }
    if (allKnownOutside) nav.manualTab = false;
    // The default is always the whole Parallel. Only an explicitly selected
    // lane may claim automatic navigation into a sibling invocation.
    const choice = liveExecution?.parallelFocus;
    const choiceKey = choice ? `${choice.parallelKey}:${choice.laneId}` : "whole";
    if (nav.choiceKey !== choiceKey) {
      nav.parallelLocks.clear();
      nav.choiceKey = choiceKey;
      nav.manualTab = false;
    }
    if (!following || !["RUNNING", "PAUSED"].includes(status) || suspendFollow || !rootValid || !model) return;
    // Historical snapshot navigation is explicit. Never re-open a child or
    // return to a Parallel lane while the user is inspecting an older frame.
    const automaticNavigation = liveExecution?.watching !== false;

    // When the followed invocation has finished, return to its Parallel.
    // Do NOT jump to a different lane, and do not override manual tabs.
    for (const [key, suffix] of nav.parallelLocks) {
      const owner = parallelViews.find((view) => view.key === key);
      if (!automaticNavigation || !wantsCamera || nav.manualTab ||
          currentStates.some((state) => state.length > suffix.length && state.endsWith(suffix)))
        continue;
      if (owner && !owner.exiting && activeTabId !== owner.context.document.tab.id && switchTab) {
        nav.expectedTab = owner.context.document.tab.id;
        switchTab(nav.expectedTab);
        return;
      }
    }

    // Traverse only the explicitly followed lane. Sibling invocations must
    // never steal the editor tab or camera during parallel execution.
    // Opening nested documents is a navigation option, not a camera-follow option.
    if (automaticNavigation && wantsCamera && liveExecution?.autoOpenSubMachines && onOpenSubMachine && !nav.manualTab) {
      const history = liveExecution?.snapshot?.stateEntryHistory || [];
      for (const view of parallelViews) {
        if (nav.parallelLocks.has(view.key) || view.exiting) continue;
        // Restrict the history to the current entry of this Parallel:
        // earlier invocations must never claim the followed lane.
        const label =
          runnerId(view.node.data?.scxmlStateId || view.node.data?.label || view.node.id) + view.context.suffix;
        const index = history.findLastIndex((item) => runnerId(item.state) === label);
        const candidates = (index < 0 ? history : history.slice(index + 1)).map((item) => runnerId(item.state));
        if (choice?.parallelKey !== view.key) continue;
        // The first active invocation is not necessarily in the selected
        // lane; selecting another lane must never follow this one instead.
        const selected = (candidates.length ? candidates : currentStates).flatMap((state) =>
          model.wrappers.filter((wrapper) =>
            state.length > wrapper.suffix.length && state.endsWith(wrapper.suffix) &&
            parallelOf(wrapper.context, wrapper.group.id)?.key === view.key &&
            parallelOf(wrapper.context, wrapper.group.id)?.lane?.id === choice.laneId,
          ),
        )[0];
        if (selected) nav.parallelLocks.set(view.key, selected.suffix);
      }
      // Do not open a child on the transition into its wrapper or the
      // wrapper's own state_entered event. Those belong in the parent view.
      // Only a confirmed state *inside* that invocation may trigger entry
      // navigation. This also works when the child has not yet been inspected:
      // the runtime suffix proves the document boundary without guessing a
      // skill from a short name or an event label.
      const justEntered = (liveExecution?.snapshot?.enteredStates || []).map(runnerId);
      const exitedStates = liveExecution?.snapshot?.exitedStates || EMPTY;
      const wrapperIsActive = (wrapper) =>
        hasObservedChildRuntimeState(wrapper.suffix, currentStates, justEntered, exitedStates);
      // An explicitly clicked lane can still own a child invocation before
      // parallelViews resolves all its descendants. Never select a lane here.
      if (choice?.parallelKey && choice?.laneId && !nav.parallelLocks.has(choice.parallelKey)) {
        const selectedWrapper = model.wrappers.find((wrapper) => {
          const owner = parallelOf(wrapper.context, wrapper.group.id);
          return wrapperIsActive(wrapper) && owner?.key === choice.parallelKey && owner.lane?.id === choice.laneId;
        });
        if (selectedWrapper) nav.parallelLocks.set(choice.parallelKey, selectedWrapper.suffix);
      }
      // Allow the same wrapper to auto-open again on a later invocation.
      const activeWrapperKeys = new Set(model.wrappers.filter(wrapperIsActive)
        .map((wrapper) => `${wrapper.context.document.tab.id}:${wrapper.group.id}:${wrapper.suffix}`));
      for (const key of nav.keys) if (!activeWrapperKeys.has(key)) nav.keys.delete(key);
      const wrappers = model.wrappers.filter(
        (wrapper) =>
          wrapper.context.document.tab.id === activeTabId &&
          contextValid(wrapper.context, validTabs) &&
          wrapperIsActive(wrapper),
      );
      const eligible = wrappers.filter((wrapper) => {
        const owner = parallelOf(wrapper.context, wrapper.group.id);
        if (!owner) return true; // Outside Parallels, retain normal auto-open.
        const lock = nav.parallelLocks.get(owner.key);
        // A nested invocation in the chosen branch has the selected
        // suffix as its own suffix tail.
        return lock && wrapper.suffix.endsWith(lock);
      });
      // Chronological priority first, deeper invocation only on the
      // already-followed branch; never open two siblings simultaneously.
      eligible.sort((a, b) => {
        const order = (wrapper) =>
          currentStates.findIndex((state) => state.length > wrapper.suffix.length && state.endsWith(wrapper.suffix));
        return order(a) - order(b) || b.suffix.length - a.suffix.length;
      });
      const wrapper = eligible[0];
      if (wrapper) {
        const key = `${activeTabId}:${wrapper.group.id}:${wrapper.suffix}`;
        if (!nav.keys.has(key)) {
          nav.keys.add(key);
          // The child is opened by the existing navigation callback;
          // don't concurrently switch tabs based on other lanes.
          nav.expectedTab = "*";
          const releaseFailedAttempt = () => {
            nav.keys.delete(key);
            if (nav.expectedTab === "*") nav.expectedTab = null;
            // A transient inspection/hydration failure used to strand a
            // long-running Wait: no new event meant no new effect and thus
            // no retry. Make ONE bounded, delayed retry while the same
            // execution and automatic navigation still own this tab.
            const count = nav.retryCounts.get(key) || 0;
            if (count >= 1) return;
            nav.retryCounts.set(key, count + 1);
            const timer = setTimeout(() => {
              autoOpenRetryTimersRef.current.delete(timer);
              if (attemptedOpenRef.current === nav && !nav.manualTab) {
                setAutoOpenRetryRevision((revision) => revision + 1);
              }
            }, 500);
            autoOpenRetryTimersRef.current.add(timer);
          };
          void Promise.resolve(onOpenSubMachine(wrapper.group.src, wrapper.group.identity, { runtimeNavigation: true }))
            .then((opened) => {
              if (!opened) releaseFailedAttempt();
            })
            .catch((error) => {
              releaseFailedAttempt();
              console.warn("Runtime sub-SM auto-open failed:", error);
            });
        }
      }
    }

    // Reveal collapsed ancestors of the active states without changing the
    // editor document. The presentation graph restores the normal collapsed
    // appearance as soon as the live run ends.
    if (onExpandContainer && (liveExecution?.autoExpandCompounds || liveExecution?.autoExpandParallels)) {
      const toExpand = new Set();
      currentStates.forEach((state) => {
        const matches = model.states.get(state) || model.containerStates.get(state) || EMPTY;
        if (matches.length !== 1) return;
        const entry = matches[0];
        if (entry.context.document.tab.id !== activeTabId || !contextValid(entry.context, validTabs)) return;
        const byId = entry.context.document.byId;
        let node = byId.get(entry.group.id);
        const visited = new Set();
        while (node?.parentId && !visited.has(node.parentId)) {
          visited.add(node.parentId);
          node = byId.get(node.parentId);
          if (
            node?.data?.isCollapsed &&
            ((node.type === "compound" && liveExecution.autoExpandCompounds) ||
              (node.type === "parallel" && liveExecution.autoExpandParallels))
          ) {
            toExpand.add(node.id);
          }
        }
      });
      toExpand.forEach((id) => onExpandContainer(activeTabId, id));
    }
  }, [
    workflow,
    following,
    status,
    suspendFollow,
    rootValid,
    model,
    statesKey,
    wantsCamera,
    autoOpenRetryRevision,
    liveExecution?.autoOpenSubMachines,
    liveExecution?.parallelFocus,
    liveExecution?.watching,
    liveExecution?.snapshot?.enteredStates,
    liveExecution?.snapshot?.exitedStates,
    transitions,
    liveExecution?.autoExpandCompounds,
    liveExecution?.autoExpandParallels,
    activeTabId,
    validTabs,
    onOpenSubMachine,
    onExpandContainer,
    parallelViews,
    exitedParallelKeys,
    switchTab,
  ]);

  useLayoutEffect(() => {
    const follow = followRef.current;
    // Model identity can change when the editor graph moves or a tab updates;
    // that is not a state transition and must never recenter the viewport.
    // Parallel camera identity remains stable while sibling lanes execute.
    // Following a particular lane changes only when THAT lane changes.
    const focusKey = exitedParallelKeys.length
      ? `parallel-exit:${exitedParallelKeys.join("|")}:${statesKey}:${transitions.map((item) => item.target).join("|")}`
      : parallelPlan?.key || `states:${statesKey}`;
    const changed = follow.workflow !== workflow || follow.focusKey !== focusKey ||
      (follow.tabId !== activeTabId && activeTabId !== workflow?.id);
    // Explicit historical snapshot focus must also work when the active state
    // did not change (or when the editor camera was moved manually).
    const requested = follow.focusRequest !== liveExecution?.focusRequest;
    // Resume/toggling Run options must not recenter a manually moved viewport.
    follow.workflow = workflow;
    follow.tabId = activeTabId;
    follow.model = model;
    follow.focusKey = focusKey;
    follow.enabled = wantsCamera;
    follow.action = action;
    follow.focusRequest = liveExecution?.focusRequest;
    if (changed || requested) {
      follow.pending = {
        tabId: activeTabId,
        generation: activeDocumentGeneration,
        fingerprint: activeFingerprint,
        expectedTabId: null,
        identity: getActiveDocumentIdentity?.(),
      };
    }
    const request = follow.pending;
    if (!wantsCamera || !liveActive || !request || !rootValid) {
      if (liveExecution?.watching === false && requested) traceRuntimeHistory("camera.skipped", {
        activeTabId, status, wantsCamera, liveActive, hasRequest: Boolean(request), rootValid,
        focusRequest: liveExecution?.focusRequest,
      });
      follow.pending = null;
      return undefined;
    }
    const arrived = request.expectedTabId === activeTabId;
    const currentIdentity = getActiveDocumentIdentity?.();
    if (arrived) {
      request.identity = currentIdentity;
      request.expectedTabId = null;
      request.tabId = activeTabId;
      request.generation = activeDocumentGeneration;
      request.fingerprint = activeFingerprint;
    }
    if (
      !arrived &&
      (request.tabId !== activeTabId ||
        request.generation !== activeDocumentGeneration ||
        request.fingerprint !== activeFingerprint ||
        (getActiveDocumentIdentity && request.identity !== currentIdentity))
    ) {
      if (liveExecution?.watching === false) traceRuntimeHistory("camera.cancelled", {
        reason: "active-document-identity-changed", requestedTabId: request.tabId,
        activeTabId, requestedGeneration: request.generation, activeDocumentGeneration,
      });
      follow.pending = null; // Manual switch/edit must not be fought by a late frame.
      return undefined;
    }
    if (suspendFollow || typeof window === "undefined") {
      if (liveExecution?.watching === false) traceRuntimeHistory("camera.wait", { reason: "follow-suspended-or-no-window", activeTabId });
      return undefined;
    }
    const identity = getActiveDocumentIdentity?.();
    let cancelled = false;
    const frames = new Set();
    const owned = () =>
      !cancelled &&
      follow.pending === request &&
      (!getActiveDocumentIdentity || getActiveDocumentIdentity() === identity);
    const schedule = (callback) => {
      const frame = window.requestAnimationFrame(() => {
        frames.delete(frame);
        if (owned()) callback();
      });
      frames.add(frame);
    };
    // A transition can occur after the source skill exited, with no active
    // states remaining in the child. In that case projectLive() falls back
    // to the root, but the transition still belongs to the open sub-SM.
    // Focus its resolved source/target here instead of switching tabs.
    if (liveExecution?.watching !== false && !parallelPlan && !exitTargetCameraIds.length && !activeTransition?.cameraIds.length &&
        projection.targetTabId && projection.targetTabId !== activeTabId && switchTab) {
      schedule(() => {
        request.expectedTabId = projection.targetTabId;
        switchTab(projection.targetTabId);
      });
    } else if ((explicitHistoricalCameraIds.length || historicalSnapshotCameraIds.length || exitTargetCameraIds.length || parallelPlan?.cameraIds.length || (!parallelPlan && (activeTransition?.cameraIds.length || projection.cameraIds.length))) && fitView) {
      if (isCanvasPlacementReady && !isCanvasPlacementReady(identity)) {
        if (liveExecution?.watching === false) traceRuntimeHistory("camera.wait", { reason: "canvas-placement", activeTabId });
        return undefined;
      }
      let failedFits = 0;
      const fit = () => {
        const ids = explicitHistoricalCameraIds.length
          ? explicitHistoricalCameraIds
          : historicalSnapshotCameraIds.length
            ? historicalSnapshotCameraIds
          : exitTargetCameraIds.length
            ? exitTargetCameraIds
            : parallelPlan
              ? parallelPlan.cameraIds
          : activeTransition?.cameraIds.length
            ? activeTransition.cameraIds
            : projection.cameraIds;
        // Correct the screen-space center for focused sub-SM nodes, whether
        // this is a child tab or the wrapper/incoming transition in its parent.
        // Ordinary parent skill/parallel camera fits are unchanged.
        const childView = activeTabId !== workflow?.id &&
          model?.contexts.some((context) => context.parent && context.document.tab.id === activeTabId);
        const focusOffsetY = runtimeSubMachineFocusOffsetY(ids, visibleById, childView);
        if (liveExecution?.watching === false) traceRuntimeHistory("camera.fit-requested", {
          activeTabId, ids, explicit: Boolean(explicitHistoricalCameraIds.length),
          childView: Boolean(childView), offsetY: focusOffsetY,
          focusRequest: liveExecution?.focusRequest,
        });
        if (focusOffsetY && getViewport && setViewport) {
          // Keep the original fit's zoom/bounds, then move its screen-space
          // center below the top bar without altering the saved graph layout.
          void Promise.resolve(fitView({ nodes: ids.map((id) => ({ id })), padding: 0.55, duration: 0, maxZoom: 1.15 }))
            .then((applied) => {
              if (liveExecution?.watching === false) traceRuntimeHistory("camera.fit-result", {
                activeTabId, ids, applied, stillOwned: owned(), failedFits,
              });
              if (!owned()) return;
              if (applied === false) {
                if (++failedFits <= 3) schedule(fit);
                else {
                  follow.pending = null;
                  console.warn("Runtime sub-SM camera could not fit its measured target nodes:", ids);
                }
                return;
              }
              const viewport = getViewport();
              follow.pending = null;
              void setViewport({ ...viewport, y: viewport.y + focusOffsetY }, { duration: 300 });
            })
            .catch((error) => {
              traceRuntimeHistory("camera.fit-error", { activeTabId, message: String(error?.message || error) });
              if (owned()) follow.pending = null;
              console.warn("Runtime sub-SM focus failed:", error);
            });
        } else {
          follow.pending = null;
          const result = fitView({ nodes: ids.map((id) => ({ id })), padding: 0.55, duration: 300, maxZoom: 1.15 });
          if (liveExecution?.watching === false && isRuntimeHistoryDebugEnabled()) {
            void Promise.resolve(result)
              .then((applied) => traceRuntimeHistory("camera.fit-result", { activeTabId, ids, applied }))
              .catch((error) => traceRuntimeHistory("camera.fit-error", {
                activeTabId, message: String(error?.message || error),
              }));
          }
        }
      };
      schedule(fit);
    } else if (liveExecution?.watching === false && requested) {
      traceRuntimeHistory("camera.no-target", { activeTabId, explicitHistoricalCameraIds,
        historicalSnapshotCameraIds, projectionCameraIds: projection.cameraIds,
        parallelCameraIds: parallelPlan?.cameraIds || [],
      });
    }
    return () => {
      cancelled = true;
      frames.forEach((frame) => window.cancelAnimationFrame(frame));
    };
  }, [
    model,
    statesKey,
    wantsCamera,
    action,
    liveExecution?.focusRequest,
    liveExecution?.watching,
    liveActive,
    rootValid,
    activeTabId,
    activeDocumentGeneration,
    activeFingerprint,
    suspendFollow,
    projection,
    activeTransition,
    fitView,
    getViewport,
    setViewport,
    switchTab,
    getActiveDocumentIdentity,
    parallelPlan?.key,
    parallelPlan?.cameraIds,
    historicalSnapshotCameraIds,
    explicitHistoricalCameraIds,
    exitTargetCameraIds,
    exitedParallelKeys,
    transitions,
    canvasReadyIdentity,
    isCanvasPlacementReady,
  ]);

  return {
    liveVisibleNodes: runtimeNodes,
    liveVisibleEdges: runtimeEdges,
    liveActive,
    unresolvedStates: projection.unresolvedStates,
    runtimeParallelViews: presentedParallelViews,
    runtimeLaneTimelineIndices,
    runtimeExitedParallelKeys: exitedParallelKeys,
    classifyRuntimeParallelExit,
    runtimeParallelKeysForPendingState,
    runtimeParallelKeysForContainerExit,
    runtimeActiveSubMachines: activeSubMachines,
    snapshotInvocationSuffixes,
    runtimeTabContexts,
    runtimeParameterNodeIds,
  };
}
