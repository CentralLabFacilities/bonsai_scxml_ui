import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getSlotPathFromNode, normalizeSlotPath } from "../../utils/editorGraph";
import { buildOfflineParallelFrames } from "../../utils/runtimeParallelContexts";
import { buildRuntimeReplayContexts } from "../../utils/runtimeReplayContexts";
import { parseRuntimeLogForReplay, prepareRuntimeReplayCacheForReplay, replayContextSignature } from "../../utils/runtimeRust";

const EMPTY_RUNTIME_SET = new Set();
const EMPTY_RUNTIME_STEPS = [];
const EMPTY_RUNTIME_VALUES = {};
const EMPTY_REPLAY_CONTEXTS = [];

const yieldRuntimePreparationFrame = () =>
  new Promise((resolve) => {
    if (typeof window === "undefined") {
      resolve();
      return;
    }
    window.requestAnimationFrame(() => window.setTimeout(resolve, 0));
  });

const hashRuntimeReplayValue = (seed, value) => {
  let hash = seed >>> 0;
  const text = String(value ?? "");
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
};

// The cache must use exactly the semantic context sent to Rust. A separate
// hand-maintained list omitted transition provenance, slot indices and clone
// identity, causing stale results after a graph edit. Hashing is only an LRU
// lookup optimization: the complete signature is checked before reuse.
const buildRuntimeReplayCacheIdentity = (text, contexts = []) => {
  const signature = replayContextSignature(contexts);
  let hash = hashRuntimeReplayValue(2166136261, text);
  hash = hashRuntimeReplayValue(hash, signature);
  return { key: `${text.length}:${signature.length}:${hash.toString(16)}`, signature };
};

const appendRuntimeClass = (className, nextClass) => {
  const classes = String(className || "")
    .split(/\s+/)
    .filter(Boolean);
  if (!classes.includes(nextClass)) classes.push(nextClass);
  return classes.join(" ");
};

/**
 * Owns runtime-log loading, Rust replay preparation, playback state and the
 * temporary graph decorations used to visualize one execution trace.
 *
 * Keeping this controller outside App means runtime playback stays isolated
 * from normal editor selection/mutation state and can evolve independently of
 * the main graph orchestration.
 */
export function useRuntimeReplay({
  tabs,
  activeTabId,
  nodes,
  edges,
  slotNodes,
  slotEdges,
  globalDataModel,
  visibleNodes,
  visibleEdges,
  fitView,
  switchTab,
  setActiveMode,
  getActiveDocumentIdentity,
  canvasReadyIdentity,
  isCanvasPlacementReady,
}) {
  const [runtimeLog, setRuntimeLog] = useState(null);
  const [runtimeReplayCache, setRuntimeReplayCache] = useState(null);
  const [runtimePreparation, setRuntimePreparation] = useState(null);
  const [runtimeStepIndex, setRuntimeStepIndex] = useState(0);
  const [runtimeStarted, setRuntimeStarted] = useState(false);
  const [runtimeTraceNeedsFit, setRuntimeTraceNeedsFit] = useState(false);
  const [runtimePlaying, setRuntimePlaying] = useState(false);
  const [runtimeFinished, setRuntimeFinished] = useState(false);
  const [runtimeError, setRuntimeError] = useState("");
  const [runtimeGraphStale, setRuntimeGraphStale] = useState(false);
  const [runtimeAutofocus, setRuntimeAutofocus] = useState(true);
  const [runtimeFollowLane, setRuntimeFollowLane] = useState(null);
  const [runtimePlaybackDelay, setRuntimePlaybackDelay] = useState(800);
  const [runtimeChangesPanelOpen, setRuntimeChangesPanelOpen] = useState(false);
  const [runtimeFocusRequest, setRuntimeFocusRequest] = useState(0);
  const explicitReplayFocusRef = useRef(false);
  const runtimeFocusHandledRef = useRef(-1);
  const runtimeFocusOwnerRef = useRef(null);
  const runtimeTraceOwnerRef = useRef(null);
  // Loading is the only time we need an unconditionally fresh graph snapshot.
  // Avoid rebuilding all tab contexts on ordinary editor drags when Replay is closed.
  const contextInputsRef = useRef(null);
  const runtimeReplayCacheStoreRef = useRef(new Map());
  const runtimeLoadRequestRef = useRef(0);
  const preparedGraphSignatureRef = useRef(null);
  const previousParallelKeyRef = useRef(null);
  const lastFocusedLaneTargetRef = useRef(null);
  const previousActiveTabIdRef = useRef(activeTabId);
  const programmaticTabRef = useRef(null);
  const focusTabTargetRef = useRef(null);
  const decoratedNodeCacheRef = useRef(new Map());
  const decoratedEdgeCacheRef = useRef(new Map());

  contextInputsRef.current = { tabs, activeTabId, nodes, edges, slotNodes, slotEdges, globalDataModel };
  const needsReplayContexts = Boolean(runtimeLog || runtimePreparation);
  const runtimeReplayContexts = useMemo(
    () => needsReplayContexts
      ? buildRuntimeReplayContexts(tabs, activeTabId, {
          nodes,
          edges,
          slotNodes,
          slotEdges,
          globalDataModel,
        })
      : EMPTY_REPLAY_CONTEXTS,
    [needsReplayContexts, tabs, activeTabId, nodes, edges, slotNodes, slotEdges, globalDataModel],
  );

  // Semantic graph edits invalidate Rust's prepared resolution; visual-only
  // drags do not. Debounce the signature check so large-graph dragging cannot
  // serialize every node and edge on every pointer move.
  useEffect(() => {
    if (!runtimeLog || !runtimeReplayCache || !preparedGraphSignatureRef.current) return undefined;
    const timer = window.setTimeout(() => {
      const changed = replayContextSignature(runtimeReplayContexts) !== preparedGraphSignatureRef.current;
      setRuntimeGraphStale(changed);
      if (changed) setRuntimePlaying(false);
    }, 260);
    return () => window.clearTimeout(timer);
  }, [runtimeReplayContexts, runtimeLog, runtimeReplayCache]);

  const handleLoadRuntimeLog = useCallback(
    async (text, fileName = "runtime.log") => {
      const requestId = runtimeLoadRequestRef.current + 1;
      runtimeLoadRequestRef.current = requestId;
      setRuntimePlaying(false);
      setRuntimeFinished(false);
      setRuntimeError("");
      setRuntimePreparation({
        fileName,
        phase: "Reading runtime log…",
        progress: 0.08,
      });
      // Runtime playback also visualizes slot values, so always use the
      // overview mode where both state and slot nodes are mounted.
      setActiveMode("overview");

      try {
        // Yield once before doing any parsing so the loading screen is
        // guaranteed to paint, even for a very large local log file.
        await yieldRuntimePreparationFrame();
        if (runtimeLoadRequestRef.current !== requestId) return;

        // Read the latest graph after the preparation screen has painted.
        // This is a one-time snapshot, not an eager per-render projection.
        const input = contextInputsRef.current;
        const contexts = buildRuntimeReplayContexts(input.tabs, input.activeTabId, {
          nodes: input.nodes,
          edges: input.edges,
          slotNodes: input.slotNodes,
          slotEdges: input.slotEdges,
          globalDataModel: input.globalDataModel,
        });
        const { key: cacheKey, signature } = buildRuntimeReplayCacheIdentity(text, contexts);
        const candidate = runtimeReplayCacheStoreRef.current.get(cacheKey);
        const cached = candidate?.text === text && candidate?.signature === signature ? candidate : null;

        let parsed;
        let prepared;

        if (cached) {
          setRuntimePreparation({
            fileName,
            phase: "Loading cached replay…",
            progress: 0.9,
          });
          await yieldRuntimePreparationFrame();
          if (runtimeLoadRequestRef.current !== requestId) return;
          parsed = { ...cached.log, fileName };
          prepared = cached.cache;
          runtimeReplayCacheStoreRef.current.delete(cacheKey);
          runtimeReplayCacheStoreRef.current.set(cacheKey, cached);
        } else {
          setRuntimePreparation({
            fileName,
            phase: "Parsing transitions and runtime values…",
            progress: 0.16,
          });
          await yieldRuntimePreparationFrame();
          if (runtimeLoadRequestRef.current !== requestId) return;

          parsed = {
            ...(await parseRuntimeLogForReplay(text)),
            fileName,
          };

          prepared = await prepareRuntimeReplayCacheForReplay(parsed, contexts, {
            onProgress: ({ phase, progress }) => {
              if (runtimeLoadRequestRef.current !== requestId) {
                return;
              }
              setRuntimePreparation({
                fileName,
                phase,
                progress,
              });
            },
            yieldControl: yieldRuntimePreparationFrame,
          });

          if (runtimeLoadRequestRef.current !== requestId) return;

          const store = runtimeReplayCacheStoreRef.current;
          // Retaining the full raw text guarantees collision-free cache
          // verification. Do not retain multi-megabyte logs indefinitely just
          // for a fast reload; large traces can be re-prepared on demand.
          if (text.length <= 8 * 1024 * 1024) {
            store.set(cacheKey, { text, signature, log: parsed, cache: prepared });
          }
          // Keep a small LRU-like in-memory cache. Re-loading a recent
          // trace against the same graph becomes effectively instant
          // without allowing large ui_logs to accumulate indefinitely.
          while (store.size > 4) {
            const oldestKey = store.keys().next().value;
            store.delete(oldestKey);
          }
        }

        if (runtimeLoadRequestRef.current !== requestId) return;

        preparedGraphSignatureRef.current = signature;
        setRuntimeGraphStale(false);
        setRuntimeLog(parsed);
        setRuntimeReplayCache(prepared);
        setRuntimeStepIndex(0);
        setRuntimeStarted(false);
        runtimeFocusHandledRef.current = -1;
        explicitReplayFocusRef.current = false;
        setRuntimeAutofocus(true);
        setRuntimeFollowLane(null);
        previousParallelKeyRef.current = null;
        lastFocusedLaneTargetRef.current = null;
        setRuntimeTraceNeedsFit(true);
        setRuntimePlaying(false);
        setRuntimeChangesPanelOpen(true);
        setRuntimePreparation(null);
      } catch (error) {
        console.error("Failed to prepare runtime replay", error);
        if (runtimeLoadRequestRef.current === requestId) {
          // Never silently leave an older replay displayed after failing to
          // load a different log. Surface the failure to the user.
          setRuntimeError(`Could not load replay: ${String(error?.message || error)}`);
          preparedGraphSignatureRef.current = null;
          setRuntimeGraphStale(false);
          setRuntimeLog(null);
          setRuntimeReplayCache(null);
          setRuntimePreparation(null);
        }
      }
    },
    [setActiveMode],
  );

  const handleClearRuntimeLog = useCallback(() => {
    runtimeLoadRequestRef.current += 1;
    setRuntimePlaying(false);
    setRuntimeFinished(false);
    setRuntimeError("");
    setRuntimeFollowLane(null);
    preparedGraphSignatureRef.current = null;
    setRuntimeGraphStale(false);
    decoratedNodeCacheRef.current = new Map();
    decoratedEdgeCacheRef.current = new Map();
    runtimeFocusHandledRef.current = -1;
    explicitReplayFocusRef.current = false;
    setRuntimeStepIndex(0);
    setRuntimeStarted(false);
    setRuntimeTraceNeedsFit(false);
    setRuntimeLog(null);
    setRuntimeReplayCache(null);
    setRuntimePreparation(null);
  }, []);

  useEffect(() => {
    const stepCount = runtimeLog?.steps?.length || 0;
    if (!runtimePlaying || runtimeGraphStale || stepCount === 0) return undefined;

    const timer = window.setTimeout(() => {
      if (runtimeStepIndex >= stepCount - 1) {
        setRuntimePlaying(false);
        setRuntimeFinished(true);
        return;
      }

      const nextIndex = runtimeStepIndex + 1;
      setRuntimeStepIndex(nextIndex);
      if (nextIndex >= stepCount - 1) {
        setRuntimePlaying(false);
        setRuntimeFinished(true);
      }
      if (runtimeAutofocus) setRuntimeFocusRequest((value) => value + 1);
    }, runtimePlaybackDelay);

    return () => window.clearTimeout(timer);
  }, [runtimeLog, runtimePlaying, runtimeGraphStale, runtimeStepIndex, runtimePlaybackDelay, runtimeAutofocus]);

  // Runtime resolution is intentionally prepared once when the log is
  // loaded. Playback, timeline scrubbing and value rendering read from this
  // cache rather than re-resolving the full trace on every render.
  const resolvedRuntimeSteps = runtimeReplayCache?.resolvedSteps || EMPTY_RUNTIME_STEPS;
  const offlineParallelTimeline = useMemo(
    () => buildOfflineParallelFrames(
      resolvedRuntimeSteps, runtimeReplayCache?.contexts || [], runtimeLog?.firstEntry, runtimeLog?.stateEvents,
    ),
    [resolvedRuntimeSteps, runtimeReplayCache, runtimeLog?.firstEntry, runtimeLog?.stateEvents],
  );
  const activeReplayParallel = runtimeStarted
    ? offlineParallelTimeline.frames[Math.min(runtimeStepIndex, offlineParallelTimeline.frames.length - 1)] || null
    : null;
  const activeReplayLane = activeReplayParallel?.lanes.find((lane) => lane.id === runtimeFollowLane?.laneId &&
    activeReplayParallel.key === runtimeFollowLane?.parallelKey) || null;

  const lastExecutionParallelRef = useRef(null);
  useEffect(() => {
    if (!runtimeStarted) return;
    const key = activeReplayParallel?.key || null;
    if (lastExecutionParallelRef.current && lastExecutionParallelRef.current !== key &&
        runtimeFollowLane?.parallelKey === lastExecutionParallelRef.current) {
      setRuntimeFollowLane(null);
    }
    lastExecutionParallelRef.current = key;
  }, [runtimeStarted, activeReplayParallel?.key, runtimeFollowLane]);

  // A manual SCXML tab switch is also a deliberate suspension. Programmatic
  // navigation into a followed sourced sub-SM may change tabs without it.
  useEffect(() => {
    if (previousActiveTabIdRef.current !== activeTabId) {
      if (runtimeLog && programmaticTabRef.current !== activeTabId) {
        setRuntimeAutofocus(false);
        setRuntimeTraceNeedsFit(false);
      }
      previousActiveTabIdRef.current = activeTabId;
      programmaticTabRef.current = null;
    }
  }, [activeTabId, runtimeLog]);

  const suspendReplayAutofocus = useCallback(() => {
    setRuntimeAutofocus(false);
    setRuntimeTraceNeedsFit(false);
  }, []);
  const resumeReplayAutofocus = useCallback(() => {
    setRuntimeAutofocus(true);
    explicitReplayFocusRef.current = true;
    setRuntimeFocusRequest((value) => value + 1);
  }, []);
  const selectReplayLane = useCallback((parallelKey, laneId) => {
    if (runtimeGraphStale) return;
    setRuntimeFollowLane(parallelKey && laneId ? { parallelKey, laneId } : null);
    setRuntimeAutofocus(true);
    explicitReplayFocusRef.current = true;
    setRuntimeFocusRequest((value) => value + 1);
  }, [runtimeGraphStale]);
  const runtimeSlotTimeline = runtimeReplayCache?.slotTimeline || {
    snapshots: [],
    samples: [],
    unresolvedCount: 0,
  };
  const runtimeParameterTimeline = runtimeReplayCache?.parameterTimeline || {
    snapshots: [],
    samples: [],
    unresolvedCount: 0,
  };
  const runtimeChangesTimeline = runtimeReplayCache?.changesTimeline || {
    steps: [],
    dataSamples: [],
  };

  const activeRuntimeSlotSnapshot =
    runtimeStarted && runtimeSlotTimeline.snapshots.length > 0
      ? runtimeSlotTimeline.snapshots[Math.min(runtimeStepIndex, runtimeSlotTimeline.snapshots.length - 1)] || {}
      : {};

  const activeRuntimeSlotValues = activeRuntimeSlotSnapshot[activeTabId] || EMPTY_RUNTIME_VALUES;

  const activeRuntimeParameterSnapshot =
    runtimeStarted && runtimeParameterTimeline.snapshots.length > 0
      ? runtimeParameterTimeline.snapshots[Math.min(runtimeStepIndex, runtimeParameterTimeline.snapshots.length - 1)] ||
        {}
      : {};

  const activeRuntimeParameterValues = activeRuntimeParameterSnapshot[activeTabId] || EMPTY_RUNTIME_VALUES;

  const activeRuntimeChanges =
    runtimeStarted && runtimeChangesTimeline.steps.length > 0
      ? runtimeChangesTimeline.steps[Math.min(runtimeStepIndex, runtimeChangesTimeline.steps.length - 1)] || null
      : null;

  const activeRuntimeStep =
    runtimeStarted && resolvedRuntimeSteps.length > 0
      ? resolvedRuntimeSteps[Math.min(runtimeStepIndex, resolvedRuntimeSteps.length - 1)]
      : null;

  const activeRuntimeSlotEdgeIds = runtimeStarted
    ? runtimeReplayCache?.slotEdgeIdsByStep?.[
        Math.min(runtimeStepIndex, Math.max(0, (runtimeReplayCache?.slotEdgeIdsByStep?.length || 1) - 1))
      ]?.get(activeTabId) || EMPTY_RUNTIME_SET
    : EMPTY_RUNTIME_SET;

  const runtimeDisplayEdge = activeRuntimeStep?.edgeId
    ? runtimeReplayCache?.edgeByIdByTab?.get(activeRuntimeStep.tabId || activeTabId)?.get(activeRuntimeStep.edgeId) ||
      visibleEdges.find((edge) => edge.id === activeRuntimeStep.edgeId) ||
      null
    : null;

  const runtimeTraceEdgeIds = runtimeReplayCache?.traceEdgeIdsByTab?.get(activeTabId) || EMPTY_RUNTIME_SET;

  const runtimeTraceNodeIds = runtimeReplayCache?.traceNodeIdsByTab?.get(activeTabId) || EMPTY_RUNTIME_SET;

  // Before playback starts, frame the complete route once so loading a log
  // immediately presents the execution trace rather than the previous view.
  useEffect(() => {
    if (!runtimeLog || runtimeStarted || runtimePlaying || !runtimeAutofocus ||
        !runtimeTraceNeedsFit || runtimeTraceNodeIds.size === 0) {
      return undefined;
    }

    if (!runtimeTraceOwnerRef.current || runtimeTraceOwnerRef.current.log !== runtimeLog) {
      runtimeTraceOwnerRef.current = { log: runtimeLog, identity: getActiveDocumentIdentity?.() };
    }
    const identity = runtimeTraceOwnerRef.current.identity;
    if (getActiveDocumentIdentity && getActiveDocumentIdentity() !== identity) {
      return undefined;
    }
    if (isCanvasPlacementReady && !isCanvasPlacementReady(identity)) return undefined;
    const visibleNodeIds = new Set(visibleNodes.map((node) => node.id));
    const traceNodes = Array.from(runtimeTraceNodeIds)
      .filter((id) => visibleNodeIds.has(id))
      .map((id) => ({ id }));

    if (traceNodes.length === 0) return undefined;

    const frame = window.requestAnimationFrame(() => {
      if (getActiveDocumentIdentity && getActiveDocumentIdentity() !== identity) return;
      fitView({
        nodes: traceNodes,
        padding: 0.28,
        duration: 350,
        maxZoom: 1.05,
      });
      setRuntimeTraceNeedsFit(false);
    });

    return () => window.cancelAnimationFrame(frame);
  }, [
    runtimeLog,
    runtimeStarted,
    runtimePlaying,
    runtimeTraceNeedsFit,
    runtimeAutofocus,
    runtimeTraceNodeIds,
    visibleNodes,
    fitView,
    getActiveDocumentIdentity,
    canvasReadyIdentity,
    isCanvasPlacementReady,
  ]);

  useEffect(() => {
    if (!activeRuntimeStep || !runtimeAutofocus) return undefined;
    // Any playback/seek focus supersedes the pending whole-trace fit.
    // Prevent the two RAF animations from running one after the other.
    if (runtimeFocusHandledRef.current === runtimeFocusRequest) {
      return undefined;
    }
    let request = runtimeFocusOwnerRef.current;
    if (!request || request.focus !== runtimeFocusRequest) {
      request = { focus: runtimeFocusRequest, identity: getActiveDocumentIdentity?.() };
      runtimeFocusOwnerRef.current = request;
    }
    if (getActiveDocumentIdentity && request.identity !== getActiveDocumentIdentity()) {
      if (focusTabTargetRef.current === activeTabId) {
        // The requested programmatic sub-SM tab has now mounted; take its
        // actual document identity before waiting for canvas placement.
        request.identity = getActiveDocumentIdentity();
      } else {
        runtimeFocusHandledRef.current = runtimeFocusRequest;
        return undefined;
      }
    }

    // Follow runtime execution into a sub-state-machine only when that
    // sub-SM already has an open editor tab. Closed sub-SMs are resolved
    // to their visible wrapper node by the runtime resolver and stay in-place.
    const focusTabId = activeReplayParallel?.tabId || activeRuntimeStep.tabId;
    if (focusTabId && focusTabId !== activeTabId) {
      programmaticTabRef.current = focusTabId;
      focusTabTargetRef.current = focusTabId;
      switchTab(focusTabId);
      request.identity = getActiveDocumentIdentity?.();
      return undefined;
    }
    if (isCanvasPlacementReady && !isCanvasPlacementReady(request.identity)) return undefined;

    const visibleNodeIds = new Set(visibleNodes.map((node) => node.id));
    const activeParallelChanged = (activeReplayParallel?.key || null) !== previousParallelKeyRef.current;
    const followNodeIds = (activeReplayParallel
      ? (activeReplayLane ? [activeReplayLane.targetNodeId || activeReplayParallel.parallelId]
        : [activeReplayParallel.parallelId])
      : [activeRuntimeStep.targetNodeId, runtimeDisplayEdge?.target])
      .filter((nodeId, index, allIds) =>
      Boolean(nodeId && visibleNodeIds.has(nodeId) && allIds.indexOf(nodeId) === index),
    );

    if (followNodeIds.length === 0) return undefined;
    // Overview is intentionally stable: entering a new parallel or selecting
    // Overview may fit once, but other lanes cannot move this camera.
    if (activeReplayParallel && !explicitReplayFocusRef.current) {
      if (!activeReplayLane && !activeParallelChanged) {
        runtimeFocusHandledRef.current = runtimeFocusRequest;
        return undefined;
      }
      if (activeReplayLane && !activeParallelChanged &&
          lastFocusedLaneTargetRef.current === activeReplayLane.targetNodeId) {
        // Activity in another lane never causes another fit on the followed lane.
        runtimeFocusHandledRef.current = runtimeFocusRequest;
        return undefined;
      }
    }

    const frame = window.requestAnimationFrame(() => {
      if (getActiveDocumentIdentity && request.identity !== getActiveDocumentIdentity()) return;
      runtimeFocusHandledRef.current = runtimeFocusRequest;
      focusTabTargetRef.current = null;
      explicitReplayFocusRef.current = false;
      previousParallelKeyRef.current = activeReplayParallel?.key || null;
      lastFocusedLaneTargetRef.current = activeReplayLane?.targetNodeId || null;
      setRuntimeTraceNeedsFit(false);
      fitView({
        nodes: followNodeIds.map((id) => ({ id })),
        padding: 0.55,
        duration: 0,
        maxZoom: 1.15,
      });
    });

    return () => window.cancelAnimationFrame(frame);
  }, [
    runtimeFocusRequest,
    runtimeAutofocus,
    runtimeFollowLane,
    activeReplayParallel,
    activeReplayLane,
    activeRuntimeStep,
    runtimeDisplayEdge,
    activeTabId,
    switchTab,
    visibleNodes,
    fitView,
    getActiveDocumentIdentity,
    canvasReadyIdentity,
    isCanvasPlacementReady,
  ]);

  const playbackVisibleNodes = useMemo(() => {
    if (!runtimeLog || runtimeGraphStale) return visibleNodes;

    const sourceIds = new Set([activeRuntimeStep?.sourceNodeId, runtimeDisplayEdge?.source].filter(Boolean));
    const targetIds = new Set([
      activeRuntimeStep?.targetNodeId,
      runtimeDisplayEdge?.target,
      ...(activeReplayParallel?.lanes || []).filter((lane) => lane.confirmed).map((lane) => lane.targetNodeId),
    ].filter(Boolean));
    const previous = decoratedNodeCacheRef.current;
    const next = new Map();
    const decorated = visibleNodes.map((node) => {
      const isSource = sourceIds.has(node.id);
      const isTarget = targetIds.has(node.id);
      const isInTrace = runtimeTraceNodeIds.has(node.id);
      const runtimeSlotValue =
        runtimeStarted && node.type === "slot"
          ? activeRuntimeSlotValues[normalizeSlotPath(getSlotPathFromNode(node))] || null
          : null;
      const runtimeParameterValues = runtimeStarted ? activeRuntimeParameterValues[node.id] || null : null;
      const hasRuntimeSlotValue = Boolean(runtimeSlotValue);
      const shouldDim = runtimeStarted ? !isSource && !isTarget && !hasRuntimeSlotValue : !isInTrace;

      let className = node.className || "";
      if (runtimeStarted) {
        if (shouldDim) {
          className = appendRuntimeClass(className, "runtime-log-dimmed-node");
        }
        if (isSource) {
          className = appendRuntimeClass(className, "runtime-log-source-node");
        }
        if (isTarget) {
          className = appendRuntimeClass(className, "runtime-log-target-node");
        }
      } else if (isInTrace) {
        className = appendRuntimeClass(className, "runtime-log-trace-node");
      } else {
        className = appendRuntimeClass(className, "runtime-log-dimmed-node");
      }

      if (hasRuntimeSlotValue) {
        className = appendRuntimeClass(className, "runtime-log-slot-value-node");
      }

      const previousEntry = previous.get(node.id);
      if (previousEntry?.source === node && previousEntry.className === className &&
          previousEntry.slot === runtimeSlotValue && previousEntry.parameters === runtimeParameterValues) {
        next.set(node.id, previousEntry);
        return previousEntry.output;
      }
      const output = {
        ...node,
        className,
        data: {
          ...(node.data || {}),
          ...(node.type === "slot"
            ? {
                runtimeSlotValue: runtimeSlotValue?.value,
                runtimeSlotValueMeta: runtimeSlotValue,
              }
            : {}),
          runtimeParameterValues,
        },
      };
      next.set(node.id, { source: node, className, slot: runtimeSlotValue, parameters: runtimeParameterValues, output });
      return output;
    });
    decoratedNodeCacheRef.current = next;
    return decorated;
  }, [
    runtimeLog,
    runtimeGraphStale,
    runtimeStarted,
    activeRuntimeStep,
    runtimeDisplayEdge,
    runtimeTraceNodeIds,
    activeReplayParallel,
    activeRuntimeSlotValues,
    activeRuntimeParameterValues,
    visibleNodes,
  ]);

  const playbackVisibleEdges = useMemo(() => {
    if (!runtimeLog || runtimeGraphStale) return visibleEdges;

    const activeLaneEdges = new Set((activeReplayParallel?.lanes || []).map((lane) => lane.lastEdgeId).filter(Boolean));
    const uncertainLaneEdges = new Set((activeReplayParallel?.lanes || [])
      .filter((lane) => lane.uncertain).map((lane) => lane.lastEdgeId).filter(Boolean));
    const previous = decoratedEdgeCacheRef.current;
    const next = new Map();
    const decorated = visibleEdges.map((edge) => {
      const isActiveTransition = runtimeStarted && (activeLaneEdges.size
        ? activeLaneEdges.has(edge.id)
        : Boolean(activeRuntimeStep?.edgeId) && edge.id === activeRuntimeStep.edgeId);
      const isActiveSlot = runtimeStarted && activeRuntimeSlotEdgeIds.has(edge.id);
      const isInTrace = runtimeTraceEdgeIds.has(edge.id);
      const shouldDim = runtimeStarted ? !isActiveTransition && !isActiveSlot : !isInTrace;

      let className = edge.className || "";
      if (isActiveTransition) {
        className = appendRuntimeClass(className, "runtime-log-active-edge");
        if (uncertainLaneEdges.has(edge.id)) className = appendRuntimeClass(className, "runtime-replay-uncertain-edge");
      } else if (isActiveSlot) {
        className = appendRuntimeClass(className, "runtime-log-active-slot-edge");
      } else if (!runtimeStarted && isInTrace) {
        className = appendRuntimeClass(className, "runtime-log-trace-edge");
      } else if (shouldDim) {
        className = appendRuntimeClass(className, "runtime-log-dimmed-edge");
      }

      const previousEntry = previous.get(edge.id);
      if (previousEntry?.source === edge && previousEntry.className === className &&
          previousEntry.active === isActiveTransition && previousEntry.slot === isActiveSlot) {
        next.set(edge.id, previousEntry);
        return previousEntry.output;
      }
      let output;
      if (isActiveTransition) {
        output = {
          ...edge,
          animated: false,
          className,
          style: {
            ...(edge.style || {}),
            stroke: "#facc15",
            strokeWidth: 4,
          },
          markerEnd: edge.markerEnd ? { ...edge.markerEnd, color: "#facc15" } : edge.markerEnd,
        };
      } else if (isActiveSlot) {
        output = {
          ...edge,
          animated: false,
          className,
          style: {
            ...(edge.style || {}),
            strokeWidth: 4,
          },
        };
      } else {
        output = { ...edge, className };
      }
      next.set(edge.id, { source: edge, className, active: isActiveTransition, slot: isActiveSlot, output });
      return output;
    });
    decoratedEdgeCacheRef.current = next;
    return decorated;
  }, [runtimeLog, runtimeGraphStale, runtimeStarted, activeRuntimeStep, activeReplayParallel, activeRuntimeSlotEdgeIds, runtimeTraceEdgeIds, visibleEdges]);

  const runtimePlayback = useMemo(() => {
    const stepCount = resolvedRuntimeSteps.length;
    const unresolvedCount = resolvedRuntimeSteps.reduce((count, step) => count + (step.resolved ? 0 : 1), 0);

    return {
      loaded: Boolean(runtimeLog),
      fileName: runtimeLog?.fileName || "",
      stepCount,
      stepIndex: stepCount > 0 ? Math.min(runtimeStepIndex, stepCount - 1) : 0,
      currentStep: activeRuntimeStep,
      unresolvedCount,
      started: runtimeStarted,
      isPlaying: runtimePlaying,
      finished: runtimeFinished,
      error: runtimeError,
      graphStale: runtimeGraphStale,
      autofocus: runtimeAutofocus,
      followedLane: runtimeFollowLane,
      parallel: activeReplayParallel,
      stepScopes: offlineParallelTimeline.stepScopes,
      delay: runtimePlaybackDelay,
      slotSampleCount: runtimeLog?.slotSamples?.length || 0,
      unresolvedSlotSampleCount: runtimeSlotTimeline.unresolvedCount || 0,
      parameterSampleCount: runtimeLog?.parameterSamples?.length || 0,
      unresolvedParameterSampleCount: runtimeParameterTimeline.unresolvedCount || 0,
      steps: resolvedRuntimeSteps,
    };
  }, [
    runtimeLog,
    resolvedRuntimeSteps,
    runtimeStepIndex,
    activeRuntimeStep,
    runtimeStarted,
    runtimePlaying,
    runtimeFinished,
    runtimeError,
    runtimeGraphStale,
    runtimeAutofocus,
    runtimeFollowLane,
    activeReplayParallel,
    offlineParallelTimeline,
    runtimePlaybackDelay,
    runtimeSlotTimeline.unresolvedCount,
    runtimeParameterTimeline.unresolvedCount,
  ]);

  const restartRuntimePlayback = useCallback(() => {
    if (resolvedRuntimeSteps.length === 0 || runtimeGraphStale) return;
    setRuntimeStepIndex(0);
    setRuntimeStarted(true);
    setRuntimePlaying(false);
    setRuntimeFinished(false);
    setRuntimeAutofocus(false);
    const first = offlineParallelTimeline.frames[0];
    if (!first || first.key !== runtimeFollowLane?.parallelKey) setRuntimeFollowLane(null);
  }, [resolvedRuntimeSteps.length, offlineParallelTimeline, runtimeFollowLane, runtimeGraphStale]);

  const toggleRuntimePlayback = useCallback(() => {
    const stepCount = resolvedRuntimeSteps.length;
    if (stepCount === 0 || runtimeGraphStale) return;

    if (runtimePlaying) {
      setRuntimePlaying(false);
      return;
    }
    // A finished replay retains its final state. Restart is explicit.
    if (runtimeFinished) return;

    if (!runtimeStarted) {
      setRuntimeStepIndex(0);
      setRuntimeStarted(true);
    }

    // Play never implicitly enables autofocus after historical seeking.
    if (runtimeAutofocus) setRuntimeFocusRequest((value) => value + 1);
    setRuntimePlaying(true);
  }, [resolvedRuntimeSteps.length, runtimeStarted, runtimePlaying, runtimeFinished, runtimeGraphStale, runtimeAutofocus]);

  const seekRuntimePlayback = useCallback(
    (nextIndex) => {
      const stepCount = resolvedRuntimeSteps.length;
      if (stepCount === 0 || runtimeGraphStale) return;
      const clampedIndex = Math.max(0, Math.min(Number(nextIndex) || 0, stepCount - 1));
      setRuntimePlaying(false);
      setRuntimeFinished(false);
      setRuntimeStarted(true);
      setRuntimeStepIndex(clampedIndex);
      setRuntimeAutofocus(false); // seeking never moves the camera
    },
    [resolvedRuntimeSteps.length, runtimeGraphStale],
  );

  const stepRuntimePlayback = useCallback(
    (direction) => {
      const stepCount = resolvedRuntimeSteps.length;
      if (stepCount === 0) return;
      const currentIndex = runtimeStarted ? runtimeStepIndex : 0;
      seekRuntimePlayback(currentIndex + direction);
    },
    [resolvedRuntimeSteps.length, runtimeStarted, runtimeStepIndex, seekRuntimePlayback],
  );

  return {
    runtimeLog,
    runtimePreparation,
    runtimePlayback,
    activeRuntimeChanges,
    runtimeChangesPanelOpen,
    setRuntimeChangesPanelOpen,
    playbackVisibleNodes,
    playbackVisibleEdges,
    handleLoadRuntimeLog,
    handleClearRuntimeLog,
    toggleRuntimePlayback,
    restartRuntimePlayback,
    seekRuntimePlayback,
    stepRuntimePlayback,
    setRuntimePlaybackDelay,
    suspendReplayAutofocus,
    resumeReplayAutofocus,
    selectReplayLane,
  };
}
