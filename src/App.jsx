import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ReactFlowProvider, useReactFlow, useUpdateNodeInternals, useStoreApi } from "@xyflow/react";
import "@xyflow/react/dist/style.css";

import Header, { EditorNotice, EditorPanel, EditorPanelLedge, EditorPanelResizer } from "./components/EditorChrome.jsx";
import SkillLibrary from "./components/library/SkillLibrary";
import BehaviorLibrary from "./components/library/BehaviorLibrary";
import EditorCanvas from "./components/canvas/EditorCanvas";
import RunLogPanel from "./components/ui_log/RunLogPanel.jsx";
import EditorUtilityBar from "./components/EditorUtilityBar.jsx";
import EditorOverlays from "./components/overlays/EditorOverlays.jsx";
import WorkflowTabBar from "./components/WorkflowTabBar";
import EditorFindOverlay from "./components/canvas/EditorFindOverlay";
import EditorInspectorPanel from "./components/inspector/EditorInspectorPanel.jsx";
import { FeedbackProvider, useFeedback } from "./components/ui/index.js";

import { isTauri, initApiProxy } from "./tauri-client.js";
import { getParallelLaneSummaries } from "./utils/containerState.js";
import { collectDescendantGlobals, getStoredTransitionAssignments } from "./utils/editorScxml";
import {
  buildSemanticTransitionEdge,
  canTargetVisualNode,
  getLogicalEdgeSourceHandle,
  getLogicalEdgeSourceId,
} from "./utils/transitionSemantics";
import { rebuildBoundaryTransitions } from "./utils/boundaryTransitions.js";
import { cleanEventsForDeletedTransitions } from "./utils/transitionDeletion.js";
import { getContainerTransitionMemberPath, isBoundaryTransitionFragment } from "./utils/transitionVisualOwnership.js";
import { getTransitionEventDisplayName, getTransitionNodeDisplayName } from "./utils/transitionEvents.js";
import { isNodeInsideContainer } from "./utils/editorGeometry.js";
import { isValidScxmlEventDescriptor } from "./utils/transitionEventValidation.js";
import { getSharedContainerExitsForSkill } from "./utils/transitionDrawerLiveSync.js";
import { useEditorHistory } from "./hooks/document/useEditorHistory";
import { useNodeInteraction } from "./hooks/interaction/useNodeInteraction";
import { useSlotGraph } from "./hooks/graph/useSlotGraph";
import { useSkillDefinitions } from "./hooks/library/useSkillDefinitions";
import { useDynamicSkillConfiguration } from "./hooks/library/useDynamicSkillConfiguration";
import { useWorkflowTabs } from "./hooks/document/useWorkflowTabs";
import { useFocusHistory } from "./hooks/interaction/useFocusHistory";
import { useWorkflowDocument } from "./hooks/document/useWorkflowDocument";
import { useEditorAnalysis } from "./hooks/graph/useEditorAnalysis";
import { projectNodeProblemSeverities } from "./utils/editorValidation.js";
import { useEditorDisplay } from "./hooks/graph/useEditorDisplay";
import {
  canonicalConnectionNodeId,
  canMuteNodeConnections,
  edgeTouchesMutedConnection,
  expandMutedConnectionNodeIds,
  readMutedConnectionIds,
  writeMutedConnectionIds,
} from "./utils/editorConnectionVisibility.js";
import { useSkillLibraryView } from "./hooks/library/useSkillLibraryView";
import { useNodeDrag } from "./hooks/interaction/useNodeDrag";
import { useSubStateMachines } from "./hooks/document/useSubStateMachines";
import { useTransitionGraph } from "./hooks/graph/useTransitionGraph";
import { useContainerCreation, getParallelUnwrapRestriction } from "./hooks/graph/useContainerCreation";
import { useEditorGraphState } from "./hooks/graph/useEditorGraphState";
import { useEditorGraphMaintenance } from "./hooks/graph/useEditorGraphMaintenance";
import { useEditorPresentationGraph } from "./hooks/graph/useEditorPresentationGraph";
import { useEditorActions } from "./hooks/graph/useEditorActions";
import { useRustWorkflowDocument } from "./hooks/document/useRustWorkflowDocument";
import { useEditorClipboard } from "./hooks/interaction/useEditorClipboard";
import { useProblemNavigation } from "./hooks/interaction/useProblemNavigation";
import { useEditorSelectionController } from "./hooks/interaction/useEditorSelectionController";
import { useEditorContextMenu } from "./hooks/interaction/useEditorContextMenu";
import { useRuntimeReplay } from "./hooks/editor/useRuntimeReplay";
import { runtimeModeAvailability } from "./utils/runtimeControlAvailability.js";
import { useRuntimeMemorySlots } from "./hooks/editor/useRuntimeMemorySlots.js";
import {
  configuredSkillSlots,
  skillForRuntimeState,
  historicalSlotValue,
  normalizeMemoryPath,
  runtimeSlotPathCandidates,
  resolveRuntimeSlotObservation,
  observationForRuntimeFrame,
} from "./utils/runtimeMemorySlots.js";
import { traceSlot, summarizeSlot, slotTraceEnabled } from "./utils/slotReplayTrace.js";
import { useLiveExecution, resolveRuntimeSkill, resolveRuntimeSnapshotLocation } from "./hooks/editor/useLiveExecution.js";
import { useRuntimeEventTimeline } from "./hooks/editor/useRuntimeEventTimeline.js";
import { historicalSnapshotCameraNodeIds, historicalCameraNodesVisible, historicalCameraNodesMeasured, traceRuntimeHistory, inspectedSubMachineSourceMatches } from "./utils/runtimeSnapshotNavigation.js";
import { isRuntimeStopEvent, runCanvasMayHighlight } from "./utils/runtimeRunLifecycle.js";
import RuntimeAssignmentsDrawer, { RuntimeAssignmentsLedge } from "./components/inspector/RuntimeAssignmentsDrawer.jsx";
import { decorateLiveRuntimeNodes } from "./utils/runtimeLiveValues.js";
import { getRefreshableSkillNodeIds } from "./utils/skillDefinitionRefresh.js";
import { resolveRightPanelSwitch, resolveVisibleRightPanel } from "./utils/rightPanelSwitch.js";
import { useEditorFind } from "./hooks/interaction/useEditorFind";
import { useGlobalEditorShortcuts } from "./hooks/interaction/useGlobalEditorShortcuts";
import { useEditorLibraryDrop } from "./hooks/library/useEditorLibraryDrop";
import { useEditorFlowChanges } from "./hooks/graph/useEditorFlowChanges";
import { useEditorLibraryItems } from "./hooks/library/useEditorLibraryItems";
import { useEditorDetailsCallbacks, useEditorDetailsController } from "./hooks/editor/useEditorDetailsController.js";
import { useEditorPanelLayout, useEditorPreferences } from "./hooks/editor/useEditorPreferences.js";
import { useEditorUiState } from "./hooks/editor/useEditorUiState.js";
import "./App.css";
import "./styles/design-system.css";
import "./styles/interaction-states.css";
import "./styles/colorblind-mode.css";

// Initialize API proxy for Tauri desktop mode (intercepts /api/* fetch calls)
initApiProxy();

// Detect if running in Tauri desktop app
const IS_DESKTOP = isTauri();
const EMPTY_RUNTIME_CONTAINERS = [];
const EMPTY_MUTED_NODE_IDS = new Set();
function AppContent() {
  const { notify } = useFeedback();
  const [isRuntimeCommanderOpen, setIsRuntimeCommanderOpen] = useState(false);
  const [liveRuntimeControl, setLiveRuntimeControl] = useState({
    status: null, statusStale: true, busy: false, following: false,
  });
  const updateLiveRuntimeControl = useCallback((next) => {
    setLiveRuntimeControl((current) =>
      current.status === next.status && current.statusStale === next.statusStale &&
      current.busy === next.busy && current.following === next.following ? current : next,
    );
  }, []);
  // Changes only when the runtime Load action is invoked. Incoming log lines
  // stay inside RunLogPanel and never update App's graph state.
  const [runLogSession, setRunLogSession] = useState(0);
  const handleRunLogLoad = useCallback(() => setRunLogSession((session) => session + 1), []);
  const [runtimeAssignmentsOpen, setRuntimeAssignmentsOpen] = useState(false);
  // Run Assignments has its own width; resizing it never changes Inspector preferences.
  const [runAssignmentsWidth, setRunAssignmentsWidth] = useState(null);
  const runAssignmentsResizeRef = useRef(null);
  const [runtimeManualSkillSelection, setRuntimeManualSkillSelection] = useState(false);
  // Explicitly refocus a selected historical snapshot without making ordinary timeline seeking move the camera.
  const [runtimeFocusRequest, setRuntimeFocusRequest] = useState(0);
  // Explicit camera owner for a historical event, resolved in the correct
  // sourced document only after its canvas is ready.
  const [runtimeHistoricalFocusTarget, setRuntimeHistoricalFocusTarget] = useState(null);
  // A click on historical Overview focuses the parallel itself; ordinary
  // timeline scrubbing still focuses the selected snapshot.
  const [runtimeHistoryOverviewKey, setRuntimeHistoryOverviewKey] = useState(null);
  const [runtimeFocusSuspensionRequest, setRuntimeFocusSuspensionRequest] = useState(0);
  const [runtimeFocusResumeRequest, setRuntimeFocusResumeRequest] = useState(0);
  const [snapshotNavigation, setSnapshotNavigation] = useState(null);
  // Navigation requests must never reuse an identity after a completed seek:
  // an older sub-SM open can resolve after a newer historical selection.
  const snapshotNavigationSequenceRef = useRef(0);
  const snapshotOpenAttemptRef = useRef(null);
  const pendingHistoricalFocusNodeIdsRef = useRef([]);
  const [historicalNodeMeasurementRevision, setHistoricalNodeMeasurementRevision] = useState(0);
  const [liveExecution, setLiveExecution] = useState(null);
  // This indicates a Run has actually started, not that Stop was *requested*.
  // Only a confirmed STOPPED terminal status ends Live presentation. Historical
  // frames are projected independently and remain inspectable after Stop.
  const [runHighlightEnabled, setRunHighlightEnabled] = useState(false);
  const [runtimeExpandedContainers, setRuntimeExpandedContainers] = useState({});
  // Container resizing updates frame geometry continuously but defers
  // expensive transition routing until the completed layout is committed.
  const [resizingContainerId, setResizingContainerId] = useState(null);
  const [pendingContainerDeletion, setPendingContainerDeletion] = useState(null);
  const pendingContainerDeletionRef = useRef(null);
  const deletionRequestSequenceRef = useRef(0);
  // Drag, lane-inspector and keyboard handlers are initialized at different
  // points in App; the stable bridge routes all of them through one policy.
  const deletionRequestRef = useRef(null);
  const deletionGraphRef = useRef({ nodes: [], edges: [] });
  const requestNodeDeletion = useCallback((ids) => deletionRequestRef.current?.(ids), []);
  const [transitionGroupRequest, setTransitionGroupRequest] = useState(null);
  const [selectedTransitionGroupRequest, setSelectedTransitionGroupRequest] = useState(null);
  const clearTransitionGroupSelection = useCallback(() => setSelectedTransitionGroupRequest(null), []);
  const groupDialogSequenceRef = useRef(0);
  const openTransitionGroup = useCallback((request) => {
    if (!request?.contextId) return;
    setTransitionGroupRequest({ ...request, sequence: ++groupDialogSequenceRef.current });
  }, []);
  const onContainerResizeStart = useCallback((id) => setResizingContainerId(id), []);

  const liveRunRef = useRef(null);
  const liveOptionsRef = useRef({ followCamera: true });
  const suspendLiveAutofocus = useCallback(() => {
    if (!liveExecution?.following || liveOptionsRef.current.followCamera === false) return;
    liveOptionsRef.current = { ...liveOptionsRef.current, followCamera: false };
    setLiveExecution((current) => current ? { ...current, followCamera: false } : current);
    setRuntimeFocusSuspensionRequest((token) => token + 1);
  }, [liveExecution?.following]);
  const resumeLiveAutofocus = useCallback(() => {
    liveOptionsRef.current = { ...liveOptionsRef.current, followCamera: true };
    setLiveExecution((current) => current ? { ...current, followCamera: true } : current);
    setRuntimeFocusResumeRequest((token) => token + 1);
  }, []);
  const {
    timeline: runtimeEventTimeline,
    frame: selectedRuntimeFrame,
    ingest: ingestRuntimeEvent,
    reset: resetRuntimeEvents,
    seek: seekRuntimeEvent,
    goLive: goLiveRuntimeEvent,
    markGap: markRuntimeGap,
    seedBaseline: seedRuntimeBaseline,
    confirmResume: confirmRuntimeResume,
  } = useRuntimeEventTimeline();
  // STOPPED confirmation ends Live highlighting; a historical selection still
  // paints its as-of configuration. Closing Run revokes both projections.
  const historicalRunSelection = !runtimeEventTimeline.watching && Boolean(selectedRuntimeFrame);
  const historicalRunSelectionRef = useRef(historicalRunSelection);
  historicalRunSelectionRef.current = historicalRunSelection;
  const runPresentationEnabled = runCanvasMayHighlight({
    windowOpen: isRuntimeCommanderOpen,
    hasFrame: Boolean(selectedRuntimeFrame),
    watching: runtimeEventTimeline.watching,
    started: runHighlightEnabled,
    confirmedStopped: runtimeEventTimeline.stopConfirmed,
  });
  // Fast automatic transitions may enter the next state before React paints.
  // Keep the transition's canvas highlight briefly without delaying events.
  const runtimeMemory = useRuntimeMemorySlots();
  const runtimeMemoryRef = useRef(runtimeMemory);
  const runtimeTabsRef = useRef([]);
  const runtimeSkillEntriesRef = useRef(new Map());
  useEffect(() => {
    runtimeMemoryRef.current = runtimeMemory;
  }, [runtimeMemory]);
  const [recentRuntimeTransition, setRecentRuntimeTransition] = useState(null);
  const runtimeTransitionTimerRef = useRef(null);
  const handleRuntimeEvent = useCallback(
    (message) => {
      if (message.historicalOnly) {
        // The engine is already stopped. A provably earlier buffered event
        // may repair history, but must never repaint the Live frontier.
        ingestRuntimeEvent(message);
        return;
      }
      if (message.type === "started") setRunHighlightEnabled(true);
      if (isRuntimeStopEvent(message)) setRunHighlightEnabled(false);
      if (message.type === "started") {
        resetRuntimeEvents();
        if (!runtimeMemoryRef.current.consumePreparedStart()) runtimeMemoryRef.current.reset();
        runtimeSkillEntriesRef.current.clear();
      }
      // Only actual skill exits are selectable skill snapshots. SCXML also
      // emits exits for terminal/container states, which are still consumed
      // for active-state tracking but must not clutter this timeline.
      let exitedSkill = null;
      if (message.type === "state_exited") {
        const state = String(message.details?.state || message.data?.state || "");
        const root = liveRunRef.current?.workflow;
        const tabsAtLoad = liveRunRef.current?.tabsSnapshot || [];
        const knownTabs = [...new Map([...tabsAtLoad, ...runtimeTabsRef.current].map((tab) => [tab.id, tab])).values()];
        exitedSkill = (root && resolveRuntimeSkill(root, knownTabs, state)) || skillForRuntimeState(knownTabs, state);
      }
      if (message.type === "state_entered") {
        const state = String(message.details?.state || message.data?.state || "");
        const root = liveRunRef.current?.workflow;
        const tabsAtLoad = liveRunRef.current?.tabsSnapshot || [];
        const knownTabs = [...new Map([...tabsAtLoad, ...runtimeTabsRef.current].map((tab) => [tab.id, tab])).values()];
        const match = (root && resolveRuntimeSkill(root, knownTabs, state)) || skillForRuntimeState(knownTabs, state);
        // A missing editor mapping must not silently drop a skill entry.
        // Ignore known terminal states; unmatched skills can still be shown.
        const structural = knownTabs.some((tab) =>
          (tab.nodes || []).some(
            (node) =>
              !["custom", "submachine"].includes(node.type) &&
              [node.data?.scxmlStateId, node.data?.fullSkillName, node.data?.label].some((name) => name === state),
          ),
        );
        const isSkill = Boolean(match) || (state !== "End" && state !== "Fatal" && !structural);
        if (isSkill) {
          const stack = runtimeSkillEntriesRef.current.get(state) || [];
          // Bind the configured slot paths to this particular skill entry.
          // A qualified editor ID may differ from the short runtime ID,
          // and resolving the skill again on exit must not be required
          // to preserve this execution's historical slot observation.
          const mappedSlots = match?.node?.type === "custom" ? configuredSkillSlots(match.node) : null;
          runtimeSkillEntriesRef.current.set(state, [
            ...stack,
            {
              sequence: message.sequence,
              timestamp: message.timestamp,
              slots: mappedSlots,
            },
          ]);
          traceSlot("skill.enter", {
            state,
            sequence: message.sequence,
            editorMatch: match?.node?.id || null,
            slotPaths: mappedSlots?.map((slot) => slot.path) ?? null,
          });
          runtimeMemoryRef.current.capture(state, mappedSlots || [], message.sequence, "skill-entry", message.sequence);
        }
        ingestRuntimeEvent({ ...message, skillSnapshot: isSkill });
      } else {
        ingestRuntimeEvent(
          message.type === "state_exited" ? { ...message, skillSnapshot: Boolean(exitedSkill) } : message,
        );
      }
      if (message.type === "state_exited") {
        const state = String(message.details?.state || message.data?.state || "");
        const stack = runtimeSkillEntriesRef.current.get(state) || [];
        const entry = stack[stack.length - 1] ?? null;
        const entrySequence = typeof entry === "number" ? entry : (entry?.sequence ?? null);
        runtimeSkillEntriesRef.current.set(state, stack.slice(0, -1));
        const mappedSlots = entry?.slots ?? (exitedSkill?.node?.type === "custom" ? configuredSkillSlots(exitedSkill.node) : null);
        // Preserve exit boundaries for timeline inspection, without any new
        // HTTP reads. Only entry events fetch mapped MemorySlots.
        traceSlot("skill.exit", {
          state,
          sequence: message.sequence,
          entrySequence,
          hasEntry: Boolean(entry),
          editorMatch: exitedSkill?.node?.id || null,
          mappedPaths: mappedSlots?.map((slot) => slot.path) ?? null,
          captureRequested: Boolean(entry || exitedSkill),
        });
        if (entry || exitedSkill) {
          runtimeMemoryRef.current.noteSkillExit({
            state,
            entrySequence,
            exitSequence: message.sequence,
            enteredAt: entry?.timestamp,
            exitedAt: message.timestamp,
            slots: mappedSlots || [],
          });
          void runtimeMemoryRef.current.capture(
            state,
            mappedSlots || [],
            message.sequence,
            "skill-exit",
            entrySequence,
          );
        }
      }
      if (message.type === "transition") {
        // Preserve a transition boundary using previously observed values;
        // no additional HTTP request is made for transitions.
        const source = String(message.details?.source || message.data?.source || "");
        const root = liveRunRef.current?.workflow;
        const tabsAtLoad = liveRunRef.current?.tabsSnapshot || [];
        const knownTabs = [...new Map([...tabsAtLoad, ...runtimeTabsRef.current].map((tab) => [tab.id, tab])).values()];
        const match = (root && resolveRuntimeSkill(root, knownTabs, source)) || skillForRuntimeState(knownTabs, source);
        // All transition rows have a Memory observation. A missing editor
        // mapping must not silently drop the run-wide slot cache.
        const transitionSlots = match?.node?.type === "custom" ? configuredSkillSlots(match.node) : [];
        traceSlot("transition.capture", {
          source,
          sequence: message.sequence,
          editorMatch: match?.node?.id || null,
          mappedPaths: transitionSlots.map((slot) => slot.path),
        });
        void runtimeMemoryRef.current.capture(source, transitionSlots, message.sequence, "transition");
        const data = message.data || message.details || {};
        clearTimeout(runtimeTransitionTimerRef.current);
        setRecentRuntimeTransition({
          source: String(data.source || ""),
          target: String(data.target || ""),
          event: String(data.event || ""),
        });
        runtimeTransitionTimerRef.current = setTimeout(() => setRecentRuntimeTransition(null), 650);
      }
    },
    [ingestRuntimeEvent, resetRuntimeEvents],
  );
  useEffect(() => () => clearTimeout(runtimeTransitionTimerRef.current), []);

  const flowStore = useStoreApi();
  // A reopened sub-SM can have a settled, saved viewport while its child skill
  // is not yet measured (especially with viewport culling). Wake the pending
  // snapshot focus once every requested target has real React Flow bounds.
  useEffect(() => {
    if (!snapshotNavigation) return undefined;
    let notified = false;
    return flowStore.subscribe((state) => {
      const ids = pendingHistoricalFocusNodeIdsRef.current;
      if (!notified && historicalCameraNodesMeasured(ids, state.nodeLookup)) {
        notified = true;
        traceRuntimeHistory("canvas.targets-measured", { token: snapshotNavigation.token, tabId: activeTabId, ids });
        setHistoricalNodeMeasurementRevision((revision) => revision + 1);
      }
    });
  }, [snapshotNavigation, flowStore]);
  const cancelFlowConnection = useCallback(() => flowStore.getState().cancelConnection(), [flowStore]);
  const {
    skills,
    isReloadingSkills,
    skillLibraryRefreshVersion,
    skillLibraryStatus,
    skillLibraryError,
    hasLoadedSkills,
    fetchSkills,
    fetchSkillData,
  } = useSkillDefinitions();
  const updateNodeInternals = useUpdateNodeInternals();
  const {
    behaviorDirectories,
    setBehaviorDirectories,
    showTransitionEdges,
    setShowTransitionEdges,
    showSlotEdges,
    setShowSlotEdges,
    showCodeViewButton,
    setShowCodeViewButton,
    colorblindMode,
    setColorblindMode,
  } = useEditorPreferences();
  const basePanels = useEditorPanelLayout();
  // Runtime Load can finish after panel-mode changes. Keep the latest panel
  // controller without recreating the long-lived runtime callback.
  const collapseLibraryRef = useRef(() => {});
  useEffect(() => {
    collapseLibraryRef.current = () => basePanels.closePanel("library");
  }, [basePanels]);
  // The Inspector and Run Assignments share one grid track. Runtime startup
  // and selection can schedule independent updates in the same React batch.
  // Derive one visible owner so an old Inspector-open preference never covers
  // Run Assignments or makes the editor allocate a phantom second panel.
  const assignmentsAvailable = isRuntimeCommanderOpen || runtimeEventTimeline.frames.length > 0;
  const { inspectorVisible, assignmentsVisible } = resolveVisibleRightPanel({
    inspectorOpen: basePanels.inspectorOpen,
    assignmentsOpen: runtimeAssignmentsOpen,
    assignmentsAvailable,
  });
  // Both right-side panels act as tabs: opening either closes the other.
  // Library visibility and inspector width preferences remain independent.
  const switchRightPanel = useCallback(
    (action) => {
      const next = resolveRightPanelSwitch(
        {
          // The visible state (not a hidden stale preference) determines what
          // an Inspector-ledge click should do while Run Assignments is open.
          inspectorOpen: inspectorVisible,
          assignmentsOpen: runtimeAssignmentsOpen,
        },
        action,
      );
      if (next.inspectorOpen !== basePanels.inspectorOpen) {
        if (next.inspectorOpen) basePanels.showPanel("inspector");
        else basePanels.closePanel("inspector");
      }
      if (next.assignmentsOpen !== runtimeAssignmentsOpen) {
        setRuntimeAssignmentsOpen(next.assignmentsOpen);
      }
    },
    [inspectorVisible, basePanels.inspectorOpen, basePanels.showPanel, basePanels.closePanel, runtimeAssignmentsOpen],
  );
  const showPanel = useCallback(
    (side) => {
      if (side === "inspector") switchRightPanel("open-inspector");
      else basePanels.showPanel(side);
    },
    [switchRightPanel, basePanels.showPanel],
  );
  const togglePanel = useCallback(
    (side) => {
      if (side === "inspector") switchRightPanel("toggle-inspector");
      else basePanels.togglePanel(side);
    },
    [switchRightPanel, basePanels.togglePanel],
  );
  const panels = {
    ...basePanels,
    inspectorOpen: inspectorVisible,
    // An Inspector drawer suppressed by Run Assignments must not leave an
    // invisible backdrop intercepting input in the editor.
    drawer: assignmentsVisible && basePanels.drawer === "inspector" ? null : basePanels.drawer,
    showPanel,
    togglePanel,
  };
  const toggleRuntimeAssignments = useCallback(() => switchRightPanel("toggle-assignments"), [switchRightPanel]);
  const showRuntimeAssignments = useCallback(() => switchRightPanel("open-assignments"), [switchRightPanel]);
  // Reconcile stale underlying Inspector state caused by concurrent updates.
  // The derived visibility above prevents any transient overlap before this
  // effect runs; this reconciliation also preserves correct ledge behavior
  // when Run Assignments is subsequently closed.
  useEffect(() => {
    if (assignmentsVisible && basePanels.inspectorOpen) basePanels.closePanel("inspector");
  }, [assignmentsVisible, basePanels.inspectorOpen, basePanels.closePanel]);
  const maxAssignmentsWidth = Math.max(0, panels.inspectorMaxWidth - (panels.isDocked ? 6 : 0));
  const minAssignmentsWidth = Math.min(190, maxAssignmentsWidth);
  const constrainAssignmentsWidth = (value) => Math.max(minAssignmentsWidth, Math.min(maxAssignmentsWidth, value));
  const effectiveAssignmentsWidth = constrainAssignmentsWidth(runAssignmentsWidth ?? panels.preferences.inspectorWidth);
  const startAssignmentsResize = (event) => {
    if (!panels.isDocked || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus();
    runAssignmentsResizeRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      width: effectiveAssignmentsWidth,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const moveAssignmentsResize = (event) => {
    const gesture = runAssignmentsResizeRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    setRunAssignmentsWidth(constrainAssignmentsWidth(gesture.width - (event.clientX - gesture.x)));
  };
  const finishAssignmentsResize = (event) => {
    const gesture = runAssignmentsResizeRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    runAssignmentsResizeRef.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const keyAssignmentsResize = (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    setRunAssignmentsWidth(
      event.key === "Home"
        ? minAssignmentsWidth
        : event.key === "End"
          ? maxAssignmentsWidth
          : constrainAssignmentsWidth(effectiveAssignmentsWidth + (event.key === "ArrowLeft" ? 16 : -16)),
    );
  };

  //---- TAB / GRAPH MANAGEMENT ----
  const {
    nodes,
    setNodes,
    updateGraph,
    onNodesChange,
    flushPendingNodeChanges,
    edges,
    setEdges,
    onEdgesChange,
    slotNodes,
    setSlotNodes,
    onSlotNodesChange,
    slotEdges,
    setSlotEdges,
    onSlotEdgesChange,
    manualSlots,
    setManualSlots,
    globalDataModel,
    setGlobalDataModel,
    inheritedGlobalDataModel,
    replaceDocument,
    getDocumentSnapshot,
    hasPendingNodeChanges,
  } = useEditorGraphState();
  // Flush the last resize frame before NodeResizer clamps/fits final geometry.
  const onContainerResizeEnd = useCallback(() => {
    flushPendingNodeChanges();
    setResizingContainerId(null);
  }, [flushPendingNodeChanges]);

  const availableDataModelParameters = useMemo(() => {
    const parameters = [];
    const seen = new Set();

    // Parent globals take precedence when a child defines the same global.
    [...(inheritedGlobalDataModel || []), ...(globalDataModel || [])].forEach((parameter) => {
      if (!parameter?.id || seen.has(parameter.id)) return;
      seen.add(parameter.id);
      parameters.push(parameter);
    });
    return parameters;
  }, [inheritedGlobalDataModel, globalDataModel]);

  const {
    selectedPackage,
    setSelectedPackage,
    selectedSubPackage,
    setSelectedSubPackage,
    activeFilter,
    setActiveFilter,
    searchText,
    setSearchText,
    contextMenu,
    setContextMenu,
    controlPointInsertRequest,
    setControlPointInsertRequest,
    leftLibraryTab,
    setLeftLibraryTab,
    isHintPageOpen,
    setIsHintPageOpen,
    activeMode,
    setActiveMode,
    isCreateSlotModalOpen,
    setIsCreateSlotModalOpen,
    pendingSubMachineCreation,
    setPendingSubMachineCreation,
    stateMachineLoading,
    beginStateMachineLoad,
    endStateMachineLoad,
    activeTab,
    setActiveTab,
    rightPanelTab,
    setRightPanelTab,
  } = useEditorUiState({ showPanel });

  const {
    selectedNodeId,
    setSelectedNodeId,
    hoveredSlotAccessNodeId,
    setHoveredSlotAccessNodeId,
    hoveredEditorNodeId,
    setHoveredEditorNodeId,
    hoveredEditorEdgeId,
    setHoveredEditorEdgeId,
    hoverTransitionEdge,
    hoverTransitionNode,
    parameterFocusRequest,
    slotFocusRequest,
    transitionFocusRequest,
    handleOpenStateActions,
    handleOpenParameter,
    handleOpenSlot,
    handleOpenTransition,
  } = useNodeInteraction({
    setNodes,
    setRightPanelTab,
    setActiveTab,
  });

  const { checkSlotConnection } = useSlotGraph({
    updateGraph,
    getDocumentSnapshot,
  });

  const rustWorkflowDocument = useRustWorkflowDocument({
    nodes,
    edges,
    globalDataModel,
    manualSlots,
    slotNodes,
    setNodes,
    setEdges,
    updateGraph,
    setGlobalDataModel,
  });
  const invalidateRustDocument = rustWorkflowDocument.invalidate;
  useLayoutEffect(() => () => invalidateRustDocument(), [invalidateRustDocument]);

  const {
    selectEditorNode,
    clearEditorNodeSelection,
    createEditorReference,
    setNodeAsInitial,
    addEmptyStateToContainer,
    updateSlotPath,
    updateSlotInherited,
    createManualSlot,
    clearTransitionSelection,
    clearAllEdgeSelection,
    selectTransitionEdge,
    selectSlotEdge,
    updateNodeEvent,
    setExistingTargetForEvent,
    moveContainerTransition,
    updateNodeName,
    updateNodeSource,
    getNodeParameterEditSource,
    updateNodeParameter,
    addManualParameter,
    deleteManualParameter,
    toggleContainerCollapse,
    updateEdgeControlPoints,
    updateStateActions,
    updateSendEvents,
    updateSkillSlotPath,
    updateGlobalParameter,
    addGlobalParameter,
    deleteGlobalParameter,
  } = useEditorActions({
    nodes,
    getDocumentSnapshot,
    getActiveDocumentIdentity: () => getActiveDocumentIdentity(),
    edges,
    slotNodes,
    slotEdges,
    manualSlots,
    globalDataModel,
    valueVariables: availableDataModelParameters,
    selectedNodeId,
    setNodes,
    setEdges,
    setSlotNodes,
    setSlotEdges,
    setManualSlots,
    setGlobalDataModel,
    setSelectedNodeId,
    setRightPanelTab,
    setActiveTab,
    checkSlotConnection,
    updateNodeInternals,
    applyWorkflowCommand: rustWorkflowDocument.applyWorkflowCommand,
    syncInsertedParallelLaneStateAfterCommit: rustWorkflowDocument.syncInsertedParallelLaneStateAfterCommit,
    syncStateEditorPositions: rustWorkflowDocument.syncStateEditorPositions,
    syncTransitionsForSource: rustWorkflowDocument.syncTransitionsForSource,
    syncStateParameters: rustWorkflowDocument.syncStateParameters,
    syncSlotsAfterCommit: rustWorkflowDocument.syncSlotsAfterCommit,
    // Actions run after the tab-aware configuration hook below is initialized.
    updateEventsFromParameters: (nodeId, params) => updateEventsFromParameters(nodeId, params),
    setControlPointInsertRequest,
  });

  const { screenToFlowPosition, fitView, getNodes, setCenter, getViewport, setViewport } = useReactFlow();

  const {
    hasGraphClipboard,
    flowContainerRef,
    editorPointerPositionRef,
    handleGraphSelectionChange,
    captureGraphSelection,
    requestGraphPaste,
  } = useEditorClipboard({
    activeMode,
    selectedNodeId,
    nodes,
    edges,
    slotNodes,
    setNodes,
    setEdges,
    setSlotNodes,
    setSlotEdges,
    setSelectedNodeId,
    setRightPanelTab,
    setActiveTab,
    clearAllEdgeSelection,
    checkSlotConnection,
    updateNodeInternals,
    screenToFlowPosition,
    syncPastedEditorSubgraphAfterCommit: rustWorkflowDocument.syncPastedEditorSubgraphAfterCommit,
    syncStateEditorPositions: rustWorkflowDocument.syncStateEditorPositions,
    onParallelSkillConflict: (message) =>
      notify({ tone: "danger", message, id: "parallel-lane-duplicate", duration: 2300 }),
  });

  const {
    parallelDropTargetId,
    setParallelDropTargetId,
    compoundDropTargetId,
    setCompoundDropTargetId,
    isDraggingNode,
    draggingNodeId,
    isOverTrash,
    handleNodeDragStart,
    handleNodeDrag,
    handleNodeDragStop,
  } = useNodeDrag({
    updateGraph,
    activeMode,
    setNodes,
    setSelectedNodeId,
    setHoveredEditorEdgeId,
    screenToFlowPosition,
    getNodes,
    flushPendingNodeChanges,
    syncStatePosition: rustWorkflowDocument.syncStatePosition,
    syncStateEditorPositions: rustWorkflowDocument.syncStateEditorPositions,
    syncSlotsAfterCommit: rustWorkflowDocument.syncSlotsAfterCommit,
    syncEditorStateAfterCommit: rustWorkflowDocument.syncEditorStateAfterCommit,
    // The handler is declared below because the visible graph projection
    // depends on the drag hook. It is only invoked after initialization,
    // when a user drops a node onto the trash.
    requestDeleteNodes: requestNodeDeletion,
    onParallelSkillConflict: (message) =>
      notify({ tone: "danger", message, id: "parallel-lane-duplicate", duration: 2300 }),
  });

  const semanticNodes = useEditorGraphMaintenance({
    nodes,
    isDraggingNode,
    selectedNodeId,
    setNodes,
    updateGraph,
    setSelectedNodeId,
  });

  const {
    drawerData,
    liveDrawerData,
    setDrawerData,
    slotConnectionDrag,
    pendingSlotRename,
    cancelSlotRename,
    confirmSlotRename,
    openConditionDrawer,
    isValidConnection,
    handleConnectStart,
    handleConnectEnd,
    handleReconnectStart,
    handleReconnectEnd,
    onReconnect,
    onConnect,
    onEdgeDoubleClick,
    handleConfirmDrawer,
  } = useTransitionGraph({
    nodes,
    edges,
    slotNodes,
    slotEdges,
    manualSlots,
    selectedNodeId,
    setNodes,
    setEdges,
    updateGraph,
    setSlotNodes,
    setSlotEdges,
    setManualSlots,
    setGlobalDataModel,
    setSelectedNodeId,
    updateNodeInternals,
    selectTransitionEdge,
    syncTransitionsForSource: rustWorkflowDocument.syncTransitionsForSource,
    checkSlotConnection,
    syncSlotsAfterCommit: rustWorkflowDocument.syncSlotsAfterCommit,
    getDocumentSnapshot,
    // The tab hook below publishes identity before replacing the graph.
    getActiveDocumentIdentity: () => getActiveDocumentIdentity(),
    screenToFlowPosition,
    flowContainerRef,
    cancelFlowConnection,
    onSlotConnectionError: (message) => notify({ tone: "danger", title: "Slot connection", message }),
    setNodeAsInitial,
    onOpenTransitionGroup: openTransitionGroup,
  });

  // A grouped edge is a visual projection. Open the existing Transition
  // window with its real per-source SCXML members; it must never edit a
  // synthetic group event, condition or assignment.
  const openGroupedTransitionEditor = useCallback((group) => {
    const byId = new Map(edges.map((edge) => [edge.id, edge]));
    // A legacy combined SCXML record has one condition/assignment payload for
    // several logical sources. Editing it as though each source were independent
    // would inadvertently alter the other members. Require normalization first.
    if ((group.memberEdgeIds || []).some((id) =>
      (byId.get(id)?.data?.boundaryOriginalSources || []).length > 1,
    )) {
      notify({
        tone: "warning",
        title: "Shared imported transition",
        message: "This legacy multi-source transition needs normalization before individual conditions or assignments can be edited.",
      });
      return;
    }
    const members = (group.memberEdgeIds || []).flatMap((edgeId) => {
      const edge = byId.get(edgeId);
      if (!edge) return [];
      const sources = Array.isArray(edge.data?.boundaryOriginalSources) && edge.data.boundaryOriginalSources.length
        ? edge.data.boundaryOriginalSources
        : [{ sourceId: getLogicalEdgeSourceId(edge), sourceHandle: getLogicalEdgeSourceHandle(edge) }];
      return sources.map((source) => ({
        edgeId: edge.id,
        sourceNodeId: source.sourceId,
        eventId: source.sourceHandle,
        targetNodeId: edge.target,
      }));
    });
    if (!members.length) return;
    openConditionDrawer(group.contextId, "", group.targetId, null, {
      containerMode: true,
      groupMemberMode: true,
      containerTransitions: members,
      edgeId: members[0].edgeId,
    });
  }, [edges, openConditionDrawer, notify]);

  const {
    handleEdgeClick,
    handleEdgeDoubleClick: handleEditorEdgeDoubleClick,
    handleNodeClick,
    handleNodeDoubleClick,
    handlePaneClick,
    handleNodeMouseEnter,
    handleNodeMouseLeave,
    handleEdgeMouseEnter,
    handleEdgeMouseLeave,
  } = useEditorSelectionController({
    nodes,
    edges,
    clearAllEdgeSelection,
    selectSlotEdge,
    selectTransitionEdge,
    onTransitionEdgeDoubleClick: onEdgeDoubleClick,
    onEditTransitionGroup: openGroupedTransitionEditor,
    onSelectTransitionGroup: setSelectedTransitionGroupRequest,
    onClearTransitionGroup: clearTransitionGroupSelection,
    setSelectedNodeId,
    setRightPanelTab,
    setActiveTab,
    setHoveredEditorNodeId,
    setHoveredEditorEdgeId,
  });

  const {
    selectedNodes,
    handleCreateEmptyCompound,
    handleAddLaneToParallel,
    handleRenameParallelLane,
    handleMoveParallelLane,
    handleDeleteParallelLane,
    handleUnwrapCompound,
    handleUnwrapParallel,
    handleCreateEmptyParallel,
    handleCreateCompoundFromSelected,
    handleCreateParallelFromSelected,
  } = useContainerCreation({
    updateGraph,
    nodes,
    edges,
    isDraggingNode,
    setNodes,
    setSelectedNodeId,
    setActiveTab,
    setContextMenu,
    updateNodeInternals,
    syncInsertedEditorStatesAfterCommit: rustWorkflowDocument.syncInsertedEditorStatesAfterCommit,
    syncWrappedContainerAfterCommit: rustWorkflowDocument.syncWrappedContainerAfterCommit,
    syncEditorStateAfterCommit: rustWorkflowDocument.syncEditorStateAfterCommit,
    requestDeleteNodes: requestNodeDeletion,
  });

  const {
    tabs,
    activeTabId,
    activeTab: activeWorkflowTab,
    activeFingerprint: activeWorkflowFingerprint,
    getActiveDocumentIdentity,
    canvasPlacement,
    canvasReadyIdentity,
    beginCanvasPlacement,
    completeCanvasPlacement,
    releaseCanvasPlacement,
    recordCanvasViewport,
    isCanvasPlacementReady,
    waitForCanvasPlacement,
    getTabSnapshot,
    getTabsSnapshot,
    updateTab,
    replaceTabDocument,
    tabPathTooltip,
    draggedTabId,
    switchTab,
    openTab,
    handleAddNewTab,
    closeTab,
    handleTabDragStart,
    handleTabDragOver,
    handleTabDragEnd,
    handleTabMouseEnter,
    handleTabMouseLeave,
  } = useWorkflowTabs({
    nodes,
    edges,
    slotNodes,
    slotEdges,
    manualSlots,
    globalDataModel,
    inheritedGlobalDataModel,
    replaceDocument,
    updateGraph,
    getDocumentSnapshot,
    hasPendingNodeChanges,
    selectedNodeId,
    setSelectedNodeId,
    syncRustDocument: rustWorkflowDocument.syncEditorState,
    cancelFlowConnection,
    isDraggingNode,
  });
  useEffect(() => {
    runtimeTabsRef.current = tabs;
  }, [tabs]);

  // Muting connections is local editor presentation, not an SCXML edit.
  // Key the preference by document path (rather than the active tab index)
  // to retain it when a saved workflow is closed and reopened.
  const connectionVisibilityDocumentKey = String(
    activeWorkflowTab?.sourcePath || activeWorkflowTab?.filePath || activeTabId || "",
  );
  const [mutedConnectionsByDocument, setMutedConnectionsByDocument] = useState({});
  const mutedCanonicalConnectionIds = useMemo(() => new Set(
    Object.prototype.hasOwnProperty.call(mutedConnectionsByDocument, connectionVisibilityDocumentKey)
      ? mutedConnectionsByDocument[connectionVisibilityDocumentKey]
      : readMutedConnectionIds(connectionVisibilityDocumentKey),
  ), [mutedConnectionsByDocument, connectionVisibilityDocumentKey]);
  const mutedConnectionNodeIds = useMemo(
    () => mutedCanonicalConnectionIds.size
      ? expandMutedConnectionNodeIds(mutedCanonicalConnectionIds, [...nodes, ...slotNodes])
      : EMPTY_MUTED_NODE_IDS,
    [mutedCanonicalConnectionIds, nodes, slotNodes],
  );
  const setNodeConnectionVisibility = useCallback((nodeIds, muted) => {
    const snapshot = getDocumentSnapshot();
    const byId = new Map([...snapshot.nodes, ...snapshot.slotNodes].map((node) => [node.id, node]));
    const targets = new Set((Array.isArray(nodeIds) ? nodeIds : [nodeIds])
      .map((id) => byId.get(id))
      .filter(canMuteNodeConnections)
      .map(canonicalConnectionNodeId));
    if (!targets.size) return;
    setMutedConnectionsByDocument((previous) => {
      const current = new Set(Object.prototype.hasOwnProperty.call(previous, connectionVisibilityDocumentKey)
        ? previous[connectionVisibilityDocumentKey]
        : readMutedConnectionIds(connectionVisibilityDocumentKey));
      for (const target of targets) {
        if (muted === undefined) {
          if (current.has(target)) current.delete(target);
          else current.add(target);
        } else if (muted) current.add(target);
        else current.delete(target);
      }
      return { ...previous, [connectionVisibilityDocumentKey]: [...current] };
    });
  }, [connectionVisibilityDocumentKey, getDocumentSnapshot]);
  useEffect(() => {
    Object.entries(mutedConnectionsByDocument).forEach(([documentId, ids]) =>
      writeMutedConnectionIds(documentId, ids));
  }, [mutedConnectionsByDocument]);

  // A replaced/reloaded workflow may reuse edge ids; never retain a hover
  // originating from the previous canvas or its now-unmounted details panel.
  useEffect(() => {
    hoverTransitionEdge(null);
    hoverTransitionNode(null);
  }, [activeTabId, activeWorkflowTab?.documentGeneration, hoverTransitionEdge, hoverTransitionNode]);

  const { updateEventsFromParameters } = useDynamicSkillConfiguration({
    getDocumentSnapshot,
    getActiveDocumentIdentity,
    setNodes,
    setEdges,
    fetchSkillData,
    checkSlotConnection,
    syncStateConfigurationAfterCommit: rustWorkflowDocument.syncStateConfigurationAfterCommit,
    syncTransitionsForSource: rustWorkflowDocument.syncTransitionsForSource,
  });

  // Refresh *definitions*, not the ReactFlow root. Remounting the canvas
  // discards viewport/handle state and has previously caused white flashes.
  const refreshEditorNodes = useCallback(async () => {
    const owner = getActiveDocumentIdentity();
    await fetchSkills({ manual: true }); // invalidates even unchanged skill-name lists
    if (getActiveDocumentIdentity() !== owner) return { message: "Document changed; refresh cancelled" };
    const ids = getRefreshableSkillNodeIds(getDocumentSnapshot().nodes);
    // Native SCXML state configuration commits are serialized. Refreshing
    // many skills concurrently could otherwise race Rust patches.
    let failed = 0;
    for (const id of ids) {
      if (getActiveDocumentIdentity() !== owner) break;
      try {
        if ((await updateEventsFromParameters(id)) !== true) failed += 1;
      } catch {
        failed += 1;
      }
    }
    if (getActiveDocumentIdentity() !== owner) return { message: "Document changed; refresh cancelled" };
    // Force ReactFlow to measure newly added/removed ports after data arrives.
    requestAnimationFrame(() => {
      if (getActiveDocumentIdentity() === owner) updateNodeInternals(ids);
    });
    return {
      message: failed
        ? `${ids.length - failed} updated, ${failed} failed`
        : `Refreshed ${ids.length} skill node${ids.length === 1 ? "" : "s"}`,
    };
  }, [fetchSkills, getActiveDocumentIdentity, getDocumentSnapshot, updateEventsFromParameters, updateNodeInternals]);

  const {
    canGoBack: canGoFocusBack,
    canGoForward: canGoFocusForward,
    goBack: goFocusBack,
    goForward: goFocusForward,
  } = useFocusHistory({
    activeTabId,
    selectedNodeId,
    tabs,
    switchTab,
    setNodes,
    setSlotNodes,
    setSelectedNodeId,
    setRightPanelTab,
    fitView,
    getActiveDocumentIdentity,
    waitForCanvasPlacement,
  });

  const externalRevalidationRef = useRef(() => Promise.resolve());
  const revalidateExternalWorkflows = useCallback(() => externalRevalidationRef.current(), []);

  const {
    handleCreateEmptySubMachine,
    hydrateSubMachineInheritedSlots,
    handleOpenSubMachine,
    handleCreateSubMachineFromSelected,
  } = useSubStateMachines({
    onExternalRevalidate: revalidateExternalWorkflows,
    selectedNodes,
    activeTabId,
    getTabSnapshot,
    getTabsSnapshot,
    switchTab,
    openTab,
    behaviorDirectories,
    fetchSkillData,
    setContextMenu,
    checkSlotConnection,
    onStateMachineLoadStart: () => {
      collapseLibraryRef.current();
      beginStateMachineLoad();
    },
    onStateMachineLoadEnd: endStateMachineLoad,
  });

  const { handleOpenBehaviorFile, createBehaviorNode, createNode } = useEditorLibraryItems({
    onExternalRevalidate: revalidateExternalWorkflows,
    nodes,
    getDocumentSnapshot,
    behaviorDirectories,
    fetchSkillData,
    hydrateSubMachineInheritedSlots,
    handleOpenSubMachine,
    switchTab,
    openTab,
    getTabsSnapshot,
    checkSlotConnection,
    beginStateMachineLoad,
    endStateMachineLoad,
  });

  const descendantGlobalDataModel = useMemo(() => {
    const blockedIds = [...(inheritedGlobalDataModel || []), ...(globalDataModel || [])]
      .filter((parameter) => String(parameter.id || "").startsWith("_"))
      .map((parameter) => parameter.id);

    return collectDescendantGlobals(tabs, activeTabId, blockedIds);
  }, [tabs, activeTabId, globalDataModel, inheritedGlobalDataModel]);

  useEditorHistory({
    activeTabId,
    activeDocumentGeneration: activeWorkflowTab?.documentGeneration ?? 0,
    getActiveDocumentIdentity,
    activeMode,
    isDraggingNode,
    nodes,
    edges,
    slotNodes,
    slotEdges,
    manualSlots,
    globalDataModel,
    setNodes,
    setEdges,
    setSlotNodes,
    setSlotEdges,
    setManualSlots,
    setGlobalDataModel,
    setSelectedNodeId,
    setRightPanelTab,
    updateNodeInternals,
    syncRustDocument: rustWorkflowDocument.syncEditorState,
  });

  const {
    semanticSlotNodes,
    displaySemanticNodes,
    displayNodes,
    nodeById,
    childIdsByParent,
    semanticChildrenByParent,
    hiddenNodeIds,
    slotNodeIdSet,
    injectedNodes,
    injectedSlotNodes,
  } = useEditorPresentationGraph({
    semanticNodes,
    runtimeExpandedContainerIds: runtimeExpandedContainers[activeTabId] || EMPTY_RUNTIME_CONTAINERS,
    slotNodes,
    isDraggingNode,
    nodes,
    edges,
    tabs,
    activeTabId,
    activeMode,
    slotConnectionDrag,
    handleAddLaneToParallel,
    handleOpenStateActions,
    handleOpenParameter,
    getNodeParameterEditSource,
    updateNodeParameter,
    parameterValueVariables: availableDataModelParameters,
    handleOpenSlot,
    // Canvas event-row double clicks open the transition editor directly;
    // the separate inspector-focus callback remains available elsewhere.
    handleOpenTransition: openConditionDrawer,
    onOpenTransitionGroup: openTransitionGroup,
    handleOpenSubMachine,
    handleToggleContainerCollapse: toggleContainerCollapse,
    mutedConnectionNodeIds,
    onToggleConnectionVisibility: (id) => setNodeConnectionVisibility([id]),
    onContainerResizeStart,
    onContainerResizeEnd,
    resizingContainerId,
  });

  const selectedRawNode = useMemo(() => {
    const semanticNode = [...semanticNodes, ...semanticSlotNodes].find((node) => node.id === selectedNodeId) || null;

    if (!semanticNode || semanticNode.type === "slot") {
      return semanticNode;
    }

    // Reconcile pending slot edits from the live node while retaining the
    // semantic projection's drag-stable geometry and identity.
    const liveNode = nodes.find((node) => node.id === selectedNodeId);
    if (liveNode?.data && liveNode.data !== semanticNode.data) {
      return {
        ...semanticNode,
        data: liveNode.data,
      };
    }

    return semanticNode;
  }, [semanticNodes, semanticSlotNodes, nodes, selectedNodeId]);

  const selectedParallelLanes = useMemo(
    () => getParallelLaneSummaries(selectedRawNode, semanticChildrenByParent),
    [selectedRawNode, semanticChildrenByParent],
  );

  const {
    selectedSlotDetails,
    canvasSlotPathOptions,
    canvasSkillSlotOptions,
    selectedContainerOutgoingTransitions,
    editorProblems,
    nodeWarningTitles,
    validationStatus,
    errorProblemCount,
  } = useEditorAnalysis({
    tabs,
    activeTabId,
    getActiveDocumentIdentity,
    semanticNodes,
    semanticSlotNodes,
    manualSlots,
    isDraggingNode,
    selectedRawNode,
    edges,
    globalDataModel,
    availableDataModel: availableDataModelParameters,
    behaviorDirectories,
    runRustReadQuery: rustWorkflowDocument.runReadQuery,
    validationRevision: rustWorkflowDocument.validationRevision,
  });

  // Keep the open transition inspector in sync with the selected skill.
  // Edge-driven opening can change the drawer without changing the selection.
  // A group is a document-local visual selection. Never carry it to a
  // different tab or reuse member IDs after a reload.
  const groupSelectionDocumentRef = useRef(`${activeTabId}:${activeWorkflowTab?.documentGeneration ?? 0}`);
  useEffect(() => {
    const key = `${activeTabId}:${activeWorkflowTab?.documentGeneration ?? 0}`;
    if (groupSelectionDocumentRef.current !== key) {
      groupSelectionDocumentRef.current = key;
      setSelectedTransitionGroupRequest(null);
      setTransitionGroupRequest(null);
    }
  }, [activeTabId, activeWorkflowTab?.documentGeneration]);

  const previousTransitionSelectionRef = useRef(selectedNodeId);
  useEffect(() => {
    const previous = previousTransitionSelectionRef.current;
    previousTransitionSelectionRef.current = selectedNodeId;
    if (
      !drawerData.isOpen ||
      !selectedNodeId ||
      previous === selectedNodeId ||
      drawerData.sourceNodeId === selectedNodeId
    )
      return;
    const node = nodes.find((item) => item.id === selectedNodeId);
    if (!node || !["custom", "submachine"].includes(node.type) || node.data?.isSkillClone || node.data?.isStateClone)
      return;
    openConditionDrawer(selectedNodeId);
  }, [selectedNodeId, drawerData.isOpen, drawerData.sourceNodeId, nodes, openConditionDrawer]);

  const {
    selectedNode,
    selectedCloneSourceNode,
    selectedNodeClones,
    selectedActionDataModel,
    selectedActionExpressionVariables,
    hasInitialNode,
    handleMoveContainerTransition,
    handleNavigateCloneSource,
    handleUpdateSelectedSlotPath,
    handleUpdateSelectedSlotInherited,
    handleSelectSlotAccessSkill,
    handleNavigateDescendantSlotSkill,
    handleNavigateAncestorSlot,
  } = useEditorDetailsController({
    selectedRawNode,
    semanticNodes,
    tabs,
    activeTabId,
    availableDataModelParameters,
    selectedContainerOutgoingTransitions,
    moveContainerTransition,
    getNodes,
    setNodes,
    updateNodeInternals,
    handleToggleContainerCollapse: toggleContainerCollapse,
    clearAllEdgeSelection,
    selectEditorNode,
    fitView,
    setCenter,
    setHoveredSlotAccessNodeId,
    switchTab,
    handleOpenSubMachine,
    setRightPanelTab,
    updateSlotPath,
    updateSlotInherited,
    getActiveDocumentIdentity,
    waitForCanvasPlacement,
  });

  const handleProblemClick = useProblemNavigation({
    onParameterProblemFocus: handleOpenParameter,
    edges,
    setEdges,
    setNodes,
    setSelectedNodeId,
    setActiveMode,
    setShowTransitionEdges,
    setActiveTab,
    setRightPanelTab,
    getNodes,
    setCenter,
    fitView,
    updateNodeInternals,
    selectEditorNode,
    getActiveDocumentIdentity,
    waitForCanvasPlacement,
  });

  const {
    packages,
    directSkills,
    packageSkills,
    subPackages,
    searchedSkills,
    filteredSkills,
    isSearchingDescriptions,
  } = useSkillLibraryView({
    skills: skills.skills,
    selectedPackage,
    selectedSubPackage,
    searchText,
    activeFilter,
    fetchSkillData,
    refreshVersion: skillLibraryRefreshVersion,
  });

  const handleControlPointContextMenu = useCallback(
    (event, edgeId, pointId, edgeKind = "transition") => {
      event.preventDefault();
      event.stopPropagation();

      setContextMenu({
        kind: "control-point",
        x: event.clientX,
        y: event.clientY,
        edgeId,
        pointId,
        edgeKind,
        title: "Control point",
      });
    },
    [setContextMenu],
  );

  // Preserve the severity of every node-owned diagnostic, not only Variables.
  // A node with both warnings and errors must remain red.
  const nodeProblemSeverities = useMemo(
    () => projectNodeProblemSeverities(editorProblems, edges),
    [editorProblems, edges],
  );

  const hoverTransitionBadge = useCallback(
    (edgeId, event) => {
      if (edgeId) hoverTransitionNode(null);
      hoverTransitionEdge(edgeId, event);
    },
    [hoverTransitionEdge, hoverTransitionNode],
  );

  const handleTransitionBadgeClick = useCallback(
    (edge, section) => {
      hoverTransitionEdge(null);
      selectTransitionEdge(edge.id);
      openConditionDrawer(getLogicalEdgeSourceId(edge), getLogicalEdgeSourceHandle(edge), edge.target, null, {
        edgeId: edge.id,
        focusSection: section,
      });
    },
    [selectTransitionEdge, openConditionDrawer, hoverTransitionEdge],
  );

  const { visibleNodes, visibleEdges, smartRoutingNodes, edgeFocusMode, nodeFocusMode } = useEditorDisplay({
    nodeWarningTitles,
    hoveredEditorNodeId,
    hoveredEditorEdgeId,
    selectedNodes,
    selectedNodeId,
    edges,
    nodeById,
    slotNodeIdSet,
    slotEdges,
    updatePersistentEdgeControlPoints: updateEdgeControlPoints,
    controlPointInsertRequest,
    onControlPointContextMenu: handleControlPointContextMenu,
    onOpenTransitionBadge: handleTransitionBadgeClick,
    onHoverTransitionBadge: hoverTransitionBadge,
    hoveredSlotAccessNodeId,
    semanticNodes: displaySemanticNodes,
    semanticSlotNodes,
    semanticChildrenByParent,
    nodes: displayNodes,
    childIdsByParent,
    activeMode,
    showTransitionEdges,
    showSlotEdges,
    colorblindMode,
    injectedNodes,
    injectedSlotNodes,
    isDraggingNode: isDraggingNode || Boolean(resizingContainerId),
    draggingNodeId,
    hiddenNodeIds,
    mutedConnectionNodeIds,
    parallelDropTargetId,
    compoundDropTargetId,
    nodeProblemSeverities,
  });

  const {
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
  } = useRuntimeReplay({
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
  });

  // A genuine user camera gesture suspends either current execution source.
  // Programmatic fitView/sub-SM navigation is excluded by EditorCanvas.
  const suspendActiveRuntimeAutofocus = useCallback(() => {
    suspendLiveAutofocus();
    suspendReplayAutofocus();
  }, [suspendLiveAutofocus, suspendReplayAutofocus]);

  const modeAvailability = runtimeModeAvailability({
    liveStatus: liveRuntimeControl.status,
    liveFollowing: liveRuntimeControl.following,
    liveBusy: liveRuntimeControl.busy,
    replayLoaded: runtimePlayback.loaded,
    replayPreparing: Boolean(runtimePreparation),
  });
  // A file chooser reads asynchronously: consult the latest mode when the
  // bytes are ready, rather than a callback captured when the picker opened.
  const modeAvailabilityRef = useRef(modeAvailability);
  modeAvailabilityRef.current = modeAvailability;
  const loadReplayWhenIdle = useCallback((text, fileName) => {
    if (!modeAvailabilityRef.current.canEnterReplay) return;
    return handleLoadRuntimeLog(text, fileName);
  }, [handleLoadRuntimeLog]);

  const handleExecutionUpdate = useCallback(
    (update) => {
      if (update.action === "load") {
        setRuntimeExpandedContainers({});
        setRunHighlightEnabled(false);
      }
      if (update.action === "load" || (!update.workflow && update.action !== "stop")) setRunHighlightEnabled(false);
      if (["start", "resume"].includes(update.action) && update.workflow) setRunHighlightEnabled(true);
      if (update.action === "load" && update.workflow) {
        collapseLibraryRef.current();
        liveRunRef.current = { workflow: update.workflow, tabsSnapshot: update.tabsSnapshot || [update.workflow] };
      }
      if (update.followCamera !== undefined) {
        if (update.followCamera === false) {
          // An explicit Autofocus-off action cancels pending async snapshot
          // navigation but leaves the selected historical frame untouched.
          snapshotOpenAttemptRef.current = null;
          setSnapshotNavigation(null);
          setRuntimeHistoricalFocusTarget(null);
        }
        liveOptionsRef.current = {
          ...liveOptionsRef.current,
          followCamera: update.followCamera,
          autoOpenSubMachines: update.autoOpenSubMachines,
          autoExpandCompounds: update.autoExpandCompounds,
          autoExpandParallels: update.autoExpandParallels,
          parallelFocus: update.parallelFocus,
        };
        setLiveExecution((previous) => (previous ? { ...previous, ...liveOptionsRef.current } : previous));
      }
      if (update.action === "start" || update.action === "resume") {
        if (update.action === "resume") confirmRuntimeResume();
        handleClearRuntimeLog();
        setActiveMode("overview");
      }
      if (!update.workflow || update.action === "stop" || update.action === "load") {
        if (update.action === "load" || (!update.workflow && update.action !== "stop")) {
          // Keep a deliberately selected historical frame on screen after
          // Stop. The live-presentation gate clears stale Live activity instead.
          if (!historicalRunSelectionRef.current) {
            setRuntimeExpandedContainers((current) => (Object.keys(current).length ? {} : current));
            setLiveExecution(null);
          }
        }
        return;
      }
      if (liveRunRef.current?.workflow !== update.workflow) {
        liveRunRef.current = { workflow: update.workflow, tabsSnapshot: [update.workflow] };
      }
      // The selected event snapshot (including manual timeline scrubbing) owns the
      // live canvas projection; control calls no longer overwrite it with polling.
    },
    [handleClearRuntimeLog, setActiveMode, confirmRuntimeResume],
  );

  const switchTabManually = useCallback((tabId) => {
    if (tabId !== activeTabId) {
      traceRuntimeHistory("seek.cancelled", { reason: "manual-tab-change", from: activeTabId, to: tabId });
      // A historical seek may still be waiting for an async child open. Manual
      // navigation must win; keep its historical timeline position unchanged.
      setSnapshotNavigation(null);
      snapshotOpenAttemptRef.current = null;
      setRuntimeHistoricalFocusTarget(null);
      suspendLiveAutofocus();
    }
    switchTab(tabId);
  }, [activeTabId, switchTab, suspendLiveAutofocus]);
  const requestRuntimeCameraFocus = useCallback(() => {
    // A manual refocus uses the current projection, not an old snapshot owner.
    setRuntimeHistoricalFocusTarget(null);
    setRuntimeFocusRequest((token) => token + 1);
  }, []);

  const handleRuntimeGap = useCallback(() => {
    markRuntimeGap();
  }, [markRuntimeGap]);
  const handleRuntimeReset = useCallback(() => {
    setRunHighlightEnabled(false);
    setSnapshotNavigation(null);
    snapshotOpenAttemptRef.current = null;
    setRuntimeHistoricalFocusTarget(null);
    resetRuntimeEvents();
    runtimeMemoryRef.current.reset();
    runtimeSkillEntriesRef.current.clear();
    setLiveExecution(null);
    setRecentRuntimeTransition(null);
  }, [resetRuntimeEvents]);

  // Runtime history belongs to the engine execution, not the selected tab.
  // Opening a sub-SM, switching tabs, or completing the run while a child is
  // being hydrated must never erase it. An explicit Load or Start resets the
  // history via RuntimeCommander instead.

  useEffect(() => {
    const loaded = liveRunRef.current;
    // The selected history frame is eligible even after Stop, but a closed Run
    // must never reconstruct its projection from an old queued frame.
    if (!runPresentationEnabled || !loaded || !selectedRuntimeFrame) {
      setLiveExecution(null);
      return;
    }
    const transition = runtimeEventTimeline.watching
      ? recentRuntimeTransition || selectedRuntimeFrame.transition
      : selectedRuntimeFrame.transition;
    // The selected snapshot owns the *entire* active configuration, even
    // when a transition is focused and other Parallel lanes keep running.
    const currentStates = selectedRuntimeFrame.activeStates || [];
    const transitions = selectedRuntimeFrame.transitions?.length
      ? selectedRuntimeFrame.transitions
      : selectedRuntimeFrame.transition
        ? [selectedRuntimeFrame.transition]
        : [];
    setLiveExecution({
      ...loaded,
      following: true,
      followCamera: true,
      ...liveOptionsRef.current,
      snapshot: {
        status: runtimeEventTimeline.watching ? runtimeEventTimeline.status
          : selectedRuntimeFrame.kind === "stop" ? "STOPPED" : "RUNNING",
        currentStates,
        manualReadyStates: runtimeEventTimeline.watching ? runtimeEventTimeline.manualReadyStates : [],
        transition,
        transitions,
        state: selectedRuntimeFrame.state,
        enteredStates: selectedRuntimeFrame.enteredStates || [],
        exitedStates: selectedRuntimeFrame.exitedStates || [],
        exitingStates: selectedRuntimeFrame.exitingStates || [],
        completedStates: selectedRuntimeFrame.completedStates || [],
        finishedStates: selectedRuntimeFrame.finishedStates || [],
        stateEntryHistory: selectedRuntimeFrame.stateEntryHistory || [],
        partiallyUnknown: Boolean(selectedRuntimeFrame.partiallyUnknown),
        checkedAt: Date.now(),
        stateIds: [],
      },
      action: "event_snapshot",
      focusRequest: runtimeFocusRequest,
      historicalFocusTarget: runtimeHistoricalFocusTarget,
      watching: runtimeEventTimeline.watching,
      historyOverviewKey: runtimeHistoryOverviewKey,
    });
  }, [
    runPresentationEnabled,
    selectedRuntimeFrame,
    runtimeEventTimeline.index,
    runtimeEventTimeline.watching,
    runtimeEventTimeline.status,
    runtimeEventTimeline.manualReadyStates,
    recentRuntimeTransition,
    runtimeFocusRequest,
    runtimeHistoricalFocusTarget,
    runtimeHistoryOverviewKey,
  ]);

  const { handleNodesChange, handleVisibleEdgesChange } = useEditorFlowChanges({
    updateGraph,
    nodeById,
    slotNodeIdSet,
    onNodesChange,
    onSlotNodesChange,
    onEdgesChange,
    onSlotEdgesChange,
    nodes,
    edges,
    slotNodes,
    slotEdges,
    setNodes,
    setSlotEdges,
    manualSlots,
    setManualSlots,
    getDocumentSnapshot,
    checkSlotConnection,
    syncSlotsAfterCommit: rustWorkflowDocument.syncSlotsAfterCommit,
    updateNodeInternals,
    syncRemovedStates: rustWorkflowDocument.syncRemovedStates,
    syncTransitionSources: rustWorkflowDocument.syncTransitionSources,
    onOpenTransitionGroup: openTransitionGroup,
  });

  // Snapshot references avoid replacing React Flow callbacks on every
  // pointer movement while the node and edge arrays are changing.
  deletionGraphRef.current = { nodes, edges };

  // Every deletion gesture uses one decision and one semantic commit.
  // A plain skill deletion still takes the existing fast path.
  const requestContainerAwareDeletion = useCallback((ids) => {
    const snapshot = getDocumentSnapshot?.() || deletionGraphRef.current;
    const currentNodes = snapshot.nodes || deletionGraphRef.current.nodes;
    const currentEdges = snapshot.edges || deletionGraphRef.current.edges;
    const byId = new Map(currentNodes.map((node) => [node.id, node]));
    const requested = [...new Set((ids || []).map(String))].filter((id) => byId.has(id));
    if (!requested.length || pendingContainerDeletionRef.current) return;
    const requestedSet = new Set(requested);
    const roots = requested.filter((id) => {
      let parentId = byId.get(id)?.parentId;
      while (parentId) {
        if (requestedSet.has(parentId)) return false;
        parentId = byId.get(parentId)?.parentId;
      }
      return true;
    });
    const containsContainer = roots.some((id) => ["compound", "parallel", "parallelLane"].includes(byId.get(id)?.type));
    if (!containsContainer) {
      handleNodesChange(requested.map((id) => ({ id, type: "remove" })));
      return;
    }
    // Reject a batch that would leave a surviving parallel with zero lanes.
    // The low-level deletion hook also protects the last lane, but silently
    // keeping one contradicts the confirmation the user just accepted.
    const isAncestorRemoved = (id) => {
      let candidate = id;
      while (candidate) {
        if (requestedSet.has(candidate)) return true;
        candidate = byId.get(candidate)?.parentId;
      }
      return false;
    };
    const laneGroups = new Map();
    currentNodes.forEach((node) => {
      if (node.type !== "parallelLane" || !node.parentId) return;
      if (!laneGroups.has(node.parentId)) laneGroups.set(node.parentId, []);
      laneGroups.get(node.parentId).push(node.id);
    });
    for (const [parallelId, laneIds] of laneGroups) {
      if (!isAncestorRemoved(parallelId) && laneIds.every((id) => requestedSet.has(id))) {
        notify({ tone: "warning", title: "Cannot delete all lanes", message: "A surviving parallel must retain at least one lane." });
        return;
      }
    }
    const one = roots.length === 1 ? byId.get(roots[0]) : null;
    const kind = one?.type === "compound" ? "compound" : one?.type === "parallel" ? "parallel" :
      one?.type === "parallelLane" ? "lane" : "batch";
    if (one?.type === "parallelLane") {
      const laneCount = currentNodes.filter((node) => node.type === "parallelLane" && node.parentId === one.parentId).length;
      if (laneCount <= 1) {
        notify({ tone: "warning", title: "Cannot delete last lane", message: "A parallel must retain at least one lane." });
        return;
      }
    }
    const containsDescendant = (nodeId, parentId) => {
      let parent = byId.get(nodeId)?.parentId;
      while (parent) {
        if (parent === parentId) return true;
        parent = byId.get(parent)?.parentId;
      }
      return false;
    };
    const descendantCount = one ? currentNodes.filter((node) =>
      containsDescendant(node.id, one.id) && !(kind === "parallel" && node.type === "parallelLane"),
    ).length : 0;
    const ownsDirectRoutes = one?.type === "compound" && currentEdges.some((edge) => {
      if (edge.data?.boundaryInternalEdge || edge.data?.compoundInternalEdge || edge.data?.parallelInternalEdge) return false;
      const originalSource = getLogicalEdgeSourceId(edge);
      const originalTarget = edge.data?.boundaryOriginalTarget || edge.data?.compoundOriginalTarget || edge.data?.parallelOriginalTarget || edge.target;
      return originalSource === one.id || originalTarget === one.id;
    });
    const hasOwnConfiguration = one?.type === "compound" && (
      ["onEntry", "onExit", "params", "inSlots", "outSlots", "inheritedSlots"].some((key) => (one.data?.[key] || []).length > 0) ||
      (one.data?.events || []).some((event) => !event?.editorBoundarySynthetic && !event?.editorImportedSynthetic &&
        !event?.editorDirectParallelEvent && !(event?.sourceNodeId && event?.transitionHandleId))
    );
    const parallelRestriction = kind === "parallel"
      ? getParallelUnwrapRestriction(currentNodes, currentEdges, one.id)
      : null;
    const request = {
      token: ++deletionRequestSequenceRef.current,
      documentKey: activeTabId,
      documentGeneration: activeWorkflowTab?.documentGeneration ?? 0,
      ids: requested,
      roots,
      kind,
      label: one ? (one.data?.fullSkillName || one.data?.label || one.id) : `${roots.length} selected containers/states`,
      descendantCount,
      canUnwrap: kind === "compound"
        ? !one?.data?.autoParallelLaneCompound && !ownsDirectRoutes && !hasOwnConfiguration
        : kind === "parallel" && !parallelRestriction,
      unwrapReason: parallelRestriction,
    };
    pendingContainerDeletionRef.current = request;
    setPendingContainerDeletion(request);
  }, [activeTabId, activeWorkflowTab?.documentGeneration, getDocumentSnapshot, handleNodesChange, notify]);
  deletionRequestRef.current = requestContainerAwareDeletion;

  const resolveContainerDeletion = useCallback((action) => {
    const pending = pendingContainerDeletionRef.current;
    pendingContainerDeletionRef.current = null;
    setPendingContainerDeletion(null);
    if (!pending || action === "cancel" || pending.documentKey !== activeTabId ||
      pending.documentGeneration !== (activeWorkflowTab?.documentGeneration ?? 0)) return;
    if (action === "unwrap" && pending.canUnwrap && (pending.kind === "compound" || pending.kind === "parallel")) {
      if (pending.kind === "parallel") {
        const live = getDocumentSnapshot?.() || deletionGraphRef.current;
        const restriction = getParallelUnwrapRestriction(live.nodes, live.edges, pending.roots[0]);
        if (restriction) {
          notify({ tone: "warning", title: "Cannot keep children", message: restriction });
          return;
        }
      }
      const succeeded = pending.kind === "compound"
        ? handleUnwrapCompound(pending.roots[0])
        : handleUnwrapParallel(pending.roots[0]);
      if (succeeded) setSelectedNodeId((current) => current === pending.roots[0] ? null : current);
    } else if (action === "delete") {
      // Bypass the request handler only *after* an explicit confirmation.
      handleNodesChange(pending.ids.map((id) => ({ id, type: "remove" })));
      const removed = new Set(pending.roots);
      const byId = new Map(deletionGraphRef.current.nodes.map((node) => [node.id, node]));
      setSelectedNodeId((current) => {
        let id = current;
        while (id) {
          if (removed.has(id)) return null;
          id = byId.get(id)?.parentId;
        }
        return current;
      });
      // Reconcile structural lane identities and geometry after the targeted
      // Rust removal. A lane frame is not always its own SCXML state.
      void rustWorkflowDocument.syncEditorStateAfterCommit();
    }
  }, [activeTabId, activeWorkflowTab?.documentGeneration, getDocumentSnapshot, handleNodesChange,
      handleUnwrapCompound, handleUnwrapParallel, notify, rustWorkflowDocument.syncEditorStateAfterCommit]);

  const handleContainerAwareNodesChange = useCallback((changes) => {
    const deletions = changes.filter((change) => change.type === "remove");
    const currentNodes = getDocumentSnapshot?.()?.nodes || deletionGraphRef.current.nodes;
    const byId = new Map(currentNodes.map((node) => [node.id, node]));
    if (deletions.some((change) => ["compound", "parallel", "parallelLane"].includes(byId.get(change.id)?.type))) {
      // Always require confirmation before a container subtree disappears.
      requestNodeDeletion(deletions.map((change) => change.id));
      const otherChanges = changes.filter((change) => change.type !== "remove");
      if (otherChanges.length) handleNodesChange(otherChanges);
    } else {
      handleNodesChange(changes);
    }
  }, [getDocumentSnapshot, handleNodesChange, requestNodeDeletion]);

  useEffect(() => {
    const pending = pendingContainerDeletionRef.current;
    if (!pending || (pending.documentKey === activeTabId &&
      pending.documentGeneration === (activeWorkflowTab?.documentGeneration ?? 0))) return;
    pendingContainerDeletionRef.current = null;
    setPendingContainerDeletion(null);
  }, [activeTabId, activeWorkflowTab?.documentGeneration]);

  // React Flow can emit connected edge removals before onNodesChange. Veto
  // container deletion *before* it mutates either graph collection.
  const handleBeforeCanvasDelete = useCallback(({ nodes: selectedForDeletion }) => {
    const deleted = (selectedForDeletion || []).filter(Boolean);
    if (!deleted.some((node) => ["compound", "parallel", "parallelLane"].includes(node.type))) return true;
    requestNodeDeletion(deleted.map((node) => node.id));
    return false;
  }, [requestNodeDeletion]);

  const { handleContextMenuOpen, handleSelectAction } = useEditorContextMenu({
    updateGraph,
    syncEditorStateAfterCommit: rustWorkflowDocument.syncEditorStateAfterCommit,
    contextMenu,
    setContextMenu,
    manualSlots,
    getDocumentSnapshot,
    nodes,
    edges,
    slotNodes,
    slotEdges,
    selectedNodes,
    activeMode,
    behaviorDirectories,
    screenToFlowPosition,
    selectSlotEdge,
    selectTransitionEdge,
    selectEditorNode,
    setNodes,
    setSlotNodes,
    setSelectedNodeId,
    setRightPanelTab,
    setActiveTab,
    setNodeAsInitial,
    createEditorReference,
    captureGraphSelection,
    requestGraphPaste,
    handleOpenTransition,
    handleCreateCompoundFromSelected,
    handleCreateEmptyCompound,
    handleCreateParallelFromSelected,
    handleCreateEmptyParallel,
    setPendingSubMachineCreation,
    setIsCreateSlotModalOpen,
    addEmptyStateToContainer,
    handleAddLaneToParallel,
    handleNodesChange: handleContainerAwareNodesChange,
    onEdgeDoubleClick,
    openConditionDrawer,
    handleNavigateCloneSource,
    setControlPointInsertRequest,
    updatePersistentEdgeControlPoints: updateEdgeControlPoints,
    handleVisibleEdgesChange,
    handleOpenSlot,
    clearAllEdgeSelection,
    getNodes,
    setCenter,
    mutedConnectionNodeIds,
    setNodeConnectionVisibility,
  });

  const {
    isFindOpen,
    setIsFindOpen,
    findQuery,
    setFindQuery,
    findResultIndex,
    setFindResultIndex,
    findInputRef,
    findPanelRef,
    findResults,
    focusFindResult,
  } = useEditorFind({
    activeMode,
    setActiveMode,
    semanticNodes,
    slotNodes,
    manualSlots,
    nodes,
    clearAllEdgeSelection,
    checkSlotConnection,
    selectEditorNode,
    fitView,
    getActiveDocumentIdentity,
    waitForCanvasPlacement,
  });

  const {
    handleOpenDocument,
    handleSaveCurrentTab,
    handleSaveAsCurrentTab,
    handleCloseTab,
    handleTabMiddleMouseDown,
    documentGuard,
    hasFilePath: activeWorkflowHasFilePath,
    isSaving: isWorkflowSaving,
    isOpening: isWorkflowOpening,
    documentNotice,
    dismissDocumentNotice,
    handleRetryDocumentAction,
    externalNotice,
    requestRevalidation,
    reloadExternalFile,
    keepLocalFile,
    saveExternalFileAs,
  } = useWorkflowDocument({
    isDesktop: IS_DESKTOP,
    activeTab: activeWorkflowTab,
    tabs,
    activeFingerprint: activeWorkflowFingerprint,
    behaviorDirectories,
    getTabSnapshot,
    getTabsSnapshot,
    updateTab,
    replaceTabDocument,
    closeTab,
    fetchSkillData,
    hydrateSubMachineInheritedSlots,
    checkSlotConnection,
    onStateMachineLoadStart: () => {
      collapseLibraryRef.current();
      beginStateMachineLoad();
    },
    onStateMachineLoadEnd: endStateMachineLoad,
  });
  useLayoutEffect(() => {
    externalRevalidationRef.current = requestRevalidation;
  }, [requestRevalidation]);

  const expandRuntimeContainer = useCallback((tabId, containerId) => {
    setRuntimeExpandedContainers((previous) => {
      const ids = previous[tabId] || EMPTY_RUNTIME_CONTAINERS;
      return ids.includes(containerId) ? previous : { ...previous, [tabId]: [...ids, containerId] };
    });
  }, []);

  const {
    liveVisibleNodes,
    liveVisibleEdges,
    liveActive,
    unresolvedStates,
    runtimeParallelViews,
    runtimeLaneTimelineIndices,
    runtimeExitedParallelKeys,
    classifyRuntimeParallelExit,
    runtimeParallelKeysForPendingState,
    runtimeParallelKeysForContainerExit,
    runtimeActiveSubMachines,
    snapshotInvocationSuffixes,
    runtimeTabContexts,
    runtimeParameterNodeIds,
  } = useLiveExecution({
    // Closing Run is a hard presentation boundary: even an in-flight update
    // cannot keep parallel-lane nodes or transitions highlighted on the canvas.
    liveExecution: runPresentationEnabled && !runtimeLog ? liveExecution : null,
    runtimeTimeline: runtimeEventTimeline,
    onOpenSubMachine: handleOpenSubMachine,
    onExpandContainer: expandRuntimeContainer,
    tabs,
    activeTabId,
    activeDocumentGeneration: activeWorkflowTab?.documentGeneration,
    activeFingerprint: activeWorkflowFingerprint,
    visibleNodes: playbackVisibleNodes,
    visibleEdges: playbackVisibleEdges,
    fitView,
    getViewport,
    setViewport,
    switchTab,
    getActiveDocumentIdentity,
    canvasReadyIdentity,
    isCanvasPlacementReady,
    suspendFollow:
      isDraggingNode ||
      drawerData.isOpen ||
      activeMode === "code" ||
      isHintPageOpen ||
      isCreateSlotModalOpen ||
      Boolean(
        documentGuard ||
        pendingSubMachineCreation ||
        pendingSlotRename ||
        stateMachineLoading ||
        runtimePreparation ||
        contextMenu,
      ),
  });

  // Select the historical event immediately, then navigate only after its
  // owning document is ready. Child tabs may still be opening asynchronously;
  // never resolve a parent Wait by matching the child's short `Wait` label.
  const focusRuntimeSnapshot = useCallback((index, options = {}) => {
    const frame = runtimeEventTimeline.frames[index];
    if (!frame) return;
    const token = ++snapshotNavigationSequenceRef.current;
    traceRuntimeHistory("seek.selected", {
      token, index, frameId: frame.id, kind: frame.kind, sequence: frame.sequence ?? null,
      state: frame.state || null, transition: frame.transition || null,
      activeStates: frame.activeStates || [], activeTabId,
      autofocus: Boolean(options.preserveAutofocus ? liveOptionsRef.current.followCamera : true),
      focusTarget: Object.hasOwn(options, "focusTarget") ? options.focusTarget : liveOptionsRef.current.parallelFocus || null,
    });
    // Explicit double-click still enables Autofocus. Ordinary timeline
    // movement preserves the user's global setting, including when OFF.
    if (!options.preserveAutofocus) resumeLiveAutofocus();
    setRuntimeManualSkillSelection(false);
    setLiveExecution((current) => (current ? {
      ...current, watching: false, followCamera: liveOptionsRef.current.followCamera,
    } : current));
    seekRuntimeEvent(index);
    setRuntimeHistoryOverviewKey(options.focusTarget?.parallelKey && !options.focusTarget?.laneId
      ? options.focusTarget.parallelKey : null);
    snapshotOpenAttemptRef.current = null;
    setRuntimeHistoricalFocusTarget(null);
    pendingHistoricalFocusNodeIdsRef.current = [];
    setSnapshotNavigation({
      index,
      frameId: frame.id,
      token,
      // The selected lane can differ from the event's emitting lane.
      focusTarget: Object.hasOwn(options, "focusTarget")
        ? options.focusTarget : liveOptionsRef.current.parallelFocus || null,
    });
  }, [runtimeEventTimeline.frames, seekRuntimeEvent, resumeLiveAutofocus, activeTabId]);

  useEffect(() => {
    if (!snapshotNavigation) return;
    if (liveOptionsRef.current.followCamera === false) {
      traceRuntimeHistory("seek.wait", { token: snapshotNavigation.token, reason: "autofocus-disabled" });
      return;
    }
    const frame = runtimeEventTimeline.frames[snapshotNavigation.index];
    if (!frame || frame.id !== snapshotNavigation.frameId || !liveRunRef.current?.workflow) {
      traceRuntimeHistory("seek.cancelled", { token: snapshotNavigation.token,
        reason: !frame ? "frame-missing" : frame.id !== snapshotNavigation.frameId ? "frame-replaced" : "run-workflow-missing" });
      setSnapshotNavigation(null);
      return;
    }
    const run = liveRunRef.current;
    const available = [
      ...new Map([...(run.tabsSnapshot || []), ...tabs].map((tab) => [tab.id, tab])).values(),
    ];
    const owner = resolveRuntimeSnapshotLocation(run.workflow, available, frame, snapshotNavigation.focusTarget);
    traceRuntimeHistory("seek.owner", {
      token: snapshotNavigation.token, frameId: frame.id, activeTabId,
      owner: owner || null,
      tabs: available.map((tab) => ({ id: tab.id, parentTabId: tab.parentTabId || null,
        sourcePath: tab.sourcePath || null, filePath: tab.filePath || null,
        diskSource: tab.diskSource || null, nodeCount: tab.nodes?.length ?? 0 })),
    });
    if (owner?.openWrapper) {
      const wrapper = owner.openWrapper;
      // Opening a child switches the editor tab before React has necessarily
      // published its document projection. Do not interpret that transient
      // unresolved context as an instruction to return to the parent.
      if (stateMachineLoading) {
        traceRuntimeHistory("seek.wait", { token: snapshotNavigation.token, reason: "submachine-load-in-progress", activeTabId });
        return;
      }
      if (activeTabId !== wrapper.parentTabId) {
        const activeChild = tabs.find((tab) => tab.id === activeTabId);
        const wrapperParent = tabs.find((tab) => tab.id === wrapper.parentTabId);
        const alreadyAtRequestedChild = activeChild && wrapperParent &&
          inspectedSubMachineSourceMatches(wrapper.src, wrapperParent, activeChild);
        if (alreadyAtRequestedChild) {
          // The requested child is open, but compileContexts still rejects its
          // invocation. Never bounce parent -> child -> parent indefinitely,
          // and never assign a guessed skill to a source-incompatible tab.
          traceRuntimeHistory("seek.child-context-unavailable", {
            token: snapshotNavigation.token, tabId: activeTabId, parentTabId: wrapper.parentTabId,
            src: wrapper.src, savedFingerprintPresent: Boolean(activeChild.savedFingerprint),
            currentFingerprintPresent: Boolean(activeChild.fingerprint),
          });
          snapshotOpenAttemptRef.current = null;
          setSnapshotNavigation(null);
          notify({
            id: "runtime-history-submachine-context",
            tone: "warning",
            title: "Historical sub-state machine could not be resolved",
            message: "The child tab opened, but its runtime state identity could not be verified. The selected timeline event is preserved; see Bonsai history diagnostics.",
          });
          return;
        }
        traceRuntimeHistory("seek.switch-to-parent", { token: snapshotNavigation.token,
          from: activeTabId, to: wrapper.parentTabId, wrapper });
        switchTab(wrapper.parentTabId);
        return;
      }
      const attempt = `${snapshotNavigation.token}:${wrapper.parentTabId}:${wrapper.suffix}:${snapshotNavigation.openRetry || 0}`;
      if (snapshotOpenAttemptRef.current === attempt) {
        traceRuntimeHistory("seek.wait", { token: snapshotNavigation.token, reason: "open-already-in-progress", attempt });
        return;
      }
      snapshotOpenAttemptRef.current = attempt;
      traceRuntimeHistory("seek.open-requested", { token: snapshotNavigation.token, attempt, wrapper });
      void Promise.resolve(handleOpenSubMachine(wrapper.src, wrapper.identity, {
        runtimeNavigation: true,
        isNavigationCurrent: () => snapshotOpenAttemptRef.current === attempt &&
          liveOptionsRef.current.followCamera !== false,
      }))
        .then((opened) => {
          traceRuntimeHistory("seek.open-result", { token: snapshotNavigation.token, attempt, opened: Boolean(opened),
            stillCurrent: snapshotOpenAttemptRef.current === attempt });
          if (opened || snapshotOpenAttemptRef.current !== attempt) return;
          snapshotOpenAttemptRef.current = null;
          if ((snapshotNavigation.openRetry || 0) < 1) {
            setSnapshotNavigation((current) => current?.token === snapshotNavigation.token
              ? { ...current, openRetry: (current.openRetry || 0) + 1 } : current);
          } else {
            // The underlying open call has already issued a warning. Keep the
            // selected history event, but release the temporary focus/culling.
            setSnapshotNavigation((current) => current?.token === snapshotNavigation.token ? null : current);
          }
        })
        .catch((reason) => {
          traceRuntimeHistory("seek.open-error", { token: snapshotNavigation.token, attempt,
            message: String(reason?.message || reason) });
          if (snapshotOpenAttemptRef.current === attempt) {
            snapshotOpenAttemptRef.current = null;
            setSnapshotNavigation((current) => current?.token === snapshotNavigation.token ? null : current);
          }
          console.warn("Historical sub-SM opening failed:", reason);
        });
      return;
    }
    if (owner?.tabId && activeTabId !== owner.tabId) {
      traceRuntimeHistory("seek.switch-to-owner", { token: snapshotNavigation.token, from: activeTabId, to: owner.tabId });
      switchTab(owner.tabId);
      return;
    }
    const focusIds = historicalSnapshotCameraNodeIds(
      owner, frame, snapshotNavigation.focusTarget,
      (state) => resolveRuntimeSnapshotLocation(run.workflow, available, { state }),
    );
    pendingHistoricalFocusNodeIdsRef.current = focusIds;
    if (!owner?.tabId || !focusIds.length) {
      traceRuntimeHistory("seek.unresolved-target", {
        token: snapshotNavigation.token, frameId: frame.id, owner: owner || null,
        focusIds, activeTabId, activeStates: frame.activeStates || [],
      });
    }
    // Historical focus must reveal the actual target(s) inside the owning
    // document. A transition inside one sub-SM may have two endpoints.
    // These expansions are display-only and do not modify the saved SCXML.
    if (focusIds.length && owner.tabId === activeTabId) {
      const document = tabs.find((tab) => tab.id === activeTabId);
      const byId = new Map((document?.nodes || []).map((node) => [node.id, node]));
      const toReveal = new Set();
      for (const id of focusIds) {
        let node = byId.get(id);
        const visited = new Set();
        while (node && !visited.has(node.id)) {
          visited.add(node.id);
          // Explicit historical Autofocus always reveals the selected skill,
          // independently of automatic expansion preferences during Live.
          if (node.data?.isCollapsed && ["compound", "parallel"].includes(node.type)) {
            toReveal.add(node.id);
          }
          node = byId.get(node.parentId);
        }
      }
      const expanded = runtimeExpandedContainers[activeTabId] || EMPTY_RUNTIME_CONTAINERS;
      const missing = [...toReveal].filter((id) => !expanded.includes(id));
      if (missing.length) {
        traceRuntimeHistory("seek.expand-containers", { token: snapshotNavigation.token, tabId: activeTabId, ids: missing });
        setRuntimeExpandedContainers((previous) => ({
          ...previous,
          [activeTabId]: [...new Set([...(previous[activeTabId] || []), ...missing])],
        }));
        return; // Wait for the expanded React Flow graph to render.
      }
    }
    // Opening a tab is not sufficient: its viewport may still be placing the
    // new document or its target nodes may still be hidden / unmounted.
    if (stateMachineLoading) {
      traceRuntimeHistory("seek.wait", { token: snapshotNavigation.token, reason: "state-machine-loading", activeTabId });
      return;
    }
    const identity = getActiveDocumentIdentity?.();
    if (isCanvasPlacementReady && !isCanvasPlacementReady(identity)) {
      traceRuntimeHistory("seek.wait", { token: snapshotNavigation.token, reason: "canvas-placement",
        activeTabId, identity: identity ? { id: identity.id,
          activationGeneration: identity.activationGeneration, documentGeneration: identity.documentGeneration } : null });
      return;
    }
    if (focusIds.length && !historicalCameraNodesVisible(focusIds, playbackVisibleNodes)) {
      traceRuntimeHistory("seek.wait", { token: snapshotNavigation.token, reason: "target-not-visible", activeTabId,
        targets: focusIds.map((id) => { const node = playbackVisibleNodes.find((entry) => entry.id === id);
          return { id, exists: Boolean(node), hidden: node?.hidden ?? null }; }) });
      return;
    }
    if (focusIds.length && !historicalCameraNodesMeasured(focusIds, flowStore.getState().nodeLookup)) {
      const lookup = flowStore.getState().nodeLookup;
      traceRuntimeHistory("seek.wait", { token: snapshotNavigation.token, reason: "target-unmeasured", activeTabId,
        targets: focusIds.map((id) => ({ id, measured: lookup?.get(id)?.measured || null })) });
      return;
    }
    traceRuntimeHistory("seek.focus-requested", { token: snapshotNavigation.token,
      frameId: frame.id, activeTabId, owner: owner || null, focusIds });
    pendingHistoricalFocusNodeIdsRef.current = [];
    setSnapshotNavigation(null);
    snapshotOpenAttemptRef.current = null;
    setRuntimeHistoricalFocusTarget(focusIds.length ? { tabId: activeTabId, nodeIds: focusIds } : null);
    setRuntimeFocusRequest((request) => request + 1);
  }, [
    snapshotNavigation,
    runtimeEventTimeline.frames,
    tabs,
    activeTabId,
    switchTab,
    handleOpenSubMachine,
    stateMachineLoading,
    canvasReadyIdentity,
    getActiveDocumentIdentity,
    isCanvasPlacementReady,
    runtimeExpandedContainers,
    playbackVisibleNodes,
    flowStore,
    historicalNodeMeasurementRevision,
  ]);

  const {
    handleLibraryDragOver,
    handleLibraryDragLeave,
    handleLibraryDrop,
    handleAddLibrarySkill,
    libraryDropError,
    dismissLibraryDropError,
  } = useEditorLibraryDrop({
    activeMode,
    nodes,
    flowContainerRef,
    getTabSnapshot,
    getActiveDocumentIdentity,
    getDocumentSnapshot,
    screenToFlowPosition,
    setParallelDropTargetId,
    setCompoundDropTargetId,
    createBehaviorNode,
    createNode,
    checkSlotConnection,
    setNodes,
    updateGraph,
    setManualSlots,
    setSelectedNodeId,
    setRightPanelTab,
    syncInsertedEditorStatesAfterCommit: rustWorkflowDocument.syncInsertedEditorStatesAfterCommit,
    syncInsertedParallelLaneStateAfterCommit: rustWorkflowDocument.syncInsertedParallelLaneStateAfterCommit,
    syncSlotsAfterCommit: rustWorkflowDocument.syncSlotsAfterCommit,
    onParallelSkillConflict: (message) =>
      notify({ tone: "danger", message, id: "parallel-lane-duplicate", duration: 2300 }),
  });

  // Library insertion selects the new node but never opens the inspector.
  const addLibrarySkill = handleAddLibrarySkill;

  const { isShortcutHelpOpen, setIsShortcutHelpOpen } = useGlobalEditorShortcuts({
    activeMode,
    setActiveMode,
    activeTabId,
    contextMenu,
    setContextMenu,
    isDrawerOpen: drawerData.isOpen,
    setDrawerData,
    isCreateSlotModalOpen,
    setIsCreateSlotModalOpen,
    isFindOpen,
    setIsFindOpen,
    nodes,
    slotNodes,
    fitView,
    clearAllEdgeSelection,
    clearEditorNodeSelection,
    handleAddNewTab,
    handleCloseTab,
    canGoFocusBack,
    canGoFocusForward,
    goFocusBack,
    goFocusForward,
  });

  const selectLibraryPackage = useCallback(
    (pkg) => {
      setSelectedPackage(pkg);
      setSelectedSubPackage(null);
    },
    [setSelectedPackage, setSelectedSubPackage],
  );
  const reloadSkills = useCallback(() => fetchSkills({ manual: true }), [fetchSkills]);

  const selectedSkillOutgoingTransitions = useMemo(() => {
    if (!selectedNode || selectedNode.type === "compound" || selectedNode.type === "parallel") return [];
    return edges
      .filter(
        (edge) =>
          !edge.data?.boundaryInternalEdge &&
          !edge.data?.compoundInternalEdge &&
          !edge.data?.parallelInternalEdge &&
          getLogicalEdgeSourceId(edge) === selectedNode.id,
      )
      .map((edge) => {
        const eventId = getLogicalEdgeSourceHandle(edge);
        const matchingEvent =
          (selectedNode.data?.events || []).find(
            (event) =>
              event.id === eventId &&
              event.target === edge.target &&
              String(event.cond || "") === String(edge.data?.cond || ""),
          ) || (selectedNode.data?.events || []).find((event) => event.id === eventId && event.target === edge.target);
        return {
          edgeId: edge.id,
          sourceNodeId: selectedNode.id,
          eventId,
          targetNodeId: edge.target,
          cond: edge.data?.cond || matchingEvent?.cond || "",
          assignments: getStoredTransitionAssignments(edge.data).length
            ? getStoredTransitionAssignments(edge.data)
            : getStoredTransitionAssignments(matchingEvent),
        };
      });
  }, [edges, selectedNode]);

  // These are shared exits owned by a surrounding container, not additional
  // outgoing transitions of the selected skill. Keep them separate from the
  // mutable transition list and compute only when graph semantics change.
  const selectedSkillSharedExits = useMemo(() => {
    if (!selectedNode || !["custom", "submachine"].includes(selectedNode.type)) return [];
    return getSharedContainerExitsForSkill(selectedNode.id, semanticNodes, edges);
  }, [selectedNode?.id, selectedNode?.type, semanticNodes, edges]);

  const selectedContainerTransitionDetails = useMemo(() => {
    if (!selectedContainerOutgoingTransitions.length) return selectedContainerOutgoingTransitions;
    const edgeById = new Map(edges.map((edge) => [edge.id, edge]));
    const nodeById = new Map(nodes.map((node) => [node.id, node]));
    return selectedContainerOutgoingTransitions.map((transition) => {
      const edge = edgeById.get(transition.edgeId);
      const source = nodeById.get(transition.sourceNodeId);
      const matchingEvent =
        (source?.data?.events || []).find(
          (event) =>
            event.id === transition.eventId &&
            event.target === transition.targetNodeId &&
            String(event.cond || "") === String(edge?.data?.cond || ""),
        ) ||
        (source?.data?.events || []).find(
          (event) => event.id === transition.eventId && event.target === transition.targetNodeId,
        );
      const target = nodeById.get(transition.targetNodeId);
      return {
        ...transition,
        // Prefer authoritative full SCXML names over canvas labels for all
        // source/target cards, including nested container analysis rows.
        sourceLabel: source
          ? getTransitionNodeDisplayName(source)
          : String(transition.sourceLabel || transition.sourceDisplayName || transition.sourceNodeId),
        targetLabel: target
          ? getTransitionNodeDisplayName(target)
          : String(transition.targetLabel || transition.targetDisplayName || transition.targetNodeId),
        // The Rust analysis resolves the real source skill. Its parent chain
        // is presentation context only: lane/compound names are headings,
        // never substitutes for the semantic SCXML source.
        sourceHandle: edge ? getLogicalEdgeSourceHandle(edge) : transition.eventId,
        sourceType: source?.type,
        path: selectedRawNode?.id
          ? getContainerTransitionMemberPath(transition.sourceNodeId, selectedRawNode.id, nodeById)
          : [],
        cond: edge?.data?.cond || matchingEvent?.cond || "",
        assignments: getStoredTransitionAssignments(edge?.data).length
          ? getStoredTransitionAssignments(edge?.data)
          : getStoredTransitionAssignments(matchingEvent),
      };
    });
  }, [selectedContainerOutgoingTransitions, edges, nodes, selectedRawNode?.id]);

  const detailsCallbacks = useEditorDetailsCallbacks({
    onNavigateCloneSource: handleNavigateCloneSource,
    onNavigateClone: handleNavigateCloneSource,
    onMoveContainerTransition: handleMoveContainerTransition,
    onNavigateTransitionNode: handleNavigateCloneSource,
    onHoverTransitionNode: hoverTransitionNode,
    onHoverTransitionEdge: hoverTransitionBadge,
    onOpenTransitionPanel: (sourceNodeId, eventId, targetNodeId = null, options = null) => {
      if (!sourceNodeId || (!options?.containerMode && !eventId)) return;
      openConditionDrawer(sourceNodeId, eventId, targetNodeId || null, null, options);
    },
    onAddParallelLane: () => handleAddLaneToParallel(selectedNode.id),
    onRenameParallelLane: (laneId, name) => handleRenameParallelLane(selectedNode.id, laneId, name),
    onMoveParallelLane: (laneId, direction) => handleMoveParallelLane(selectedNode.id, laneId, direction),
    onDeleteParallelLane: (laneId) => handleDeleteParallelLane(selectedNode.id, laneId),
    onSetInitial: () => setNodeAsInitial(selectedNode.id),
    onUpdateName: (name) => updateNodeName(selectedNode.id, name, false),
    onUpdateNameCommit: (name) => updateNodeName(selectedNode.id, name, true),
    onUpdateSrc: updateNodeSource,
    onUpdateEvent: updateNodeEvent,
    onSetEventTarget: setExistingTargetForEvent,
    getParameterEditSource: getNodeParameterEditSource,
    onUpdateParameter: (index, value, commit = false, source) =>
      updateNodeParameter(source?.nodeId || selectedNode.id, index, value, commit, source),
    onAddManualParameter: (key, value) => addManualParameter(selectedNode.id, key, value),
    onDeleteManualParameter: (key) => deleteManualParameter(selectedNode.id, key),
    onUpdateStateActions: updateStateActions,
    onUpdateSendEvents: updateSendEvents,
    onUpdateInSlotPath: (index, value, commit = false) =>
      updateSkillSlotPath(selectedNode.id, "read", index, value, commit),
    onUpdateOutSlotPath: (index, value, commit = false) =>
      updateSkillSlotPath(selectedNode.id, "write", index, value, commit),
    onUpdateSlotPath: handleUpdateSelectedSlotPath,
    onUpdateSlotInherited: handleUpdateSelectedSlotInherited,
    onHoverSlotAccessSkill: (nodeId) => setHoveredSlotAccessNodeId(nodeId || null),
    onSelectSlotAccessSkill: handleSelectSlotAccessSkill,
    onNavigateDescendantSlotSkill: handleNavigateDescendantSlotSkill,
    onNavigateAncestorSlot: handleNavigateAncestorSlot,
  });

  // liveRunRef holds the loaded runtime workflow; reading it here avoids
  // passing it through props while still keeping the memo fresh via deps.
  // eslint-disable-next-line react-hooks/refs
  // Runtime events can update parameters/status many times without changing
  // which skill or invocation is being displayed. Resolve ownership only
  // when that identity changes, not once per WebSocket event sequence.
  const runtimeSkillState = selectedRuntimeFrame?.state || selectedRuntimeFrame?.transition?.source || "";
  const runtimeTimelineSkill = useMemo(() => {
    if (!runtimeSkillState || !liveRunRef.current?.workflow) return null;
    const state = runtimeSkillState;
    const tabsForRun = [
      ...new Map([...(liveRunRef.current.tabsSnapshot || []), ...tabs].map((tab) => [tab.id, tab])).values(),
    ];
    const match = resolveRuntimeSkill(liveRunRef.current.workflow, tabsForRun, state);
    return match ? { ...match, state } : null;
  }, [runtimeSkillState, activeTabId, tabs, liveRunRef.current?.workflow, liveRunRef.current?.tabsSnapshot]);

  // Slot visibility depends on runtime state identity, not the event's
  // sequence/timestamp. Preserve a stable identity across assignments and
  // other notifications that leave the active configuration unchanged.
  const runtimeFrameStatesKey = [
    selectedRuntimeFrame?.transition?.source,
    selectedRuntimeFrame?.state,
    selectedRuntimeFrame?.transition?.target,
    ...(selectedRuntimeFrame?.activeStates || []),
  ].filter(Boolean).join("\u001f");
  const runtimeFrameStateIds = useMemo(
    () => runtimeFrameStatesKey ? runtimeFrameStatesKey.split("\u001f") : [],
    [runtimeFrameStatesKey],
  );

  // A canvas slot is a file-local XPath, but a runtime MemorySlot may live
  // under an invocation suffix. Derive the same verified context for the node
  // overlay and the Run Assignments inspector, rather than searching every
  // opened state machine for an identically named slot.
  const runtimeSlotContext = useMemo(() => {
    const contexts = runtimeTabContexts.filter((context) => context.tabId === activeTabId);
    const frameStates = runtimeFrameStateIds;
    const matches = contexts.filter(({ suffix }) =>
      suffix && frameStates.some((state) => String(state).endsWith(suffix))
    ).sort((a, b) => b.suffix.length - a.suffix.length);
    const context = matches[0] || (contexts.length === 1 ? contexts[0] : null);
    return {
      suffix: context?.suffix || "",
      // Multiple live invocations of one open child document must never be
      // silently collapsed to the unsuffixed/root MemorySlot.
      ambiguous: !context && (contexts.length > 1 || Boolean(activeWorkflowTab?.parentTabId)),
    };
  }, [runtimeTabContexts, activeTabId, activeWorkflowTab?.parentTabId, runtimeFrameStateIds]);

  // Only accept descendant paths for slots the current document explicitly
  // exposes to a child via <inheritSlot>. Validate child identity against the
  // wrapper and the actual opened child tab (or the selected runtime state).
  const runtimeChildSlotSuffixes = useMemo(() => {
    const byPath = new Map();
    const frameStates = runtimeFrameStateIds;
    const wrappers = new Map(semanticNodes.filter((node) => node.type === "submachine").map((node) => [node.id, node]));
    for (const slotNode of semanticSlotNodes) {
      const path = normalizeMemoryPath(slotNode.data?.path || slotNode.data?.label);
      if (!path) continue;
      const suffixes = new Set();
      for (const requirement of slotNode.data?.requiredByChildren || []) {
        const wrapper = wrappers.get(requirement.childNodeId);
        if (!wrapper) continue;
        const label = String(wrapper.data?.label || wrapper.data?.fullSkillName || "").trim();
        const src = String(wrapper.data?.src || "").trim();
        for (const tab of tabs) {
          if (tab.parentTabId !== activeTabId) continue;
          if (!((src && tab.sourcePath === src) || (label && tab.title === label))) continue;
          for (const context of runtimeTabContexts) {
            if (context.tabId === tab.id && context.suffix) suffixes.add(context.suffix);
          }
        }
        // Even before opening the child tab, its invocation can be verified
        // from an actual selected runtime state carrying the wrapper suffix.
        const observedSuffix = label ? `#${label}${runtimeSlotContext.suffix}` : "";
        if (observedSuffix && frameStates.some((state) => state.endsWith(observedSuffix)))
          suffixes.add(observedSuffix);
      }
      if (suffixes.size) byPath.set(path, [...suffixes]);
    }
    return byPath;
  }, [semanticNodes, semanticSlotNodes, tabs, activeTabId, runtimeTabContexts, runtimeSlotContext.suffix, runtimeFrameStateIds]);

  // The Run Assignments slot inspector is scoped to the OPEN editor tab.
  // Keep the exact runtime path for event lookups and a separate displayPath.
  // An inheritSlot can read the same underlying path via its parent; a slot
  // explicitly required by a child may have a child-qualified write.
  const runtimeConfiguredSlots = useMemo(() => {
    if (runtimeSlotContext.ambiguous) return [];
    const seen = new Map();
    const add = (slot) => {
      const displayPath = normalizeMemoryPath(slot.inherited?.xpath || slot.path || slot.xpath);
      if (!displayPath) return;
      const inherited = Boolean(slot.inherited || slot.currentMachineInherited || slot.slotKind === "inheritSlot");
      const paths = runtimeSlotPathCandidates(displayPath, {
        suffix: runtimeSlotContext.suffix,
        inherited,
        childSuffixes: runtimeChildSlotSuffixes.get(displayPath) || [],
      });
      const path = paths[0];
      if (!path) return;
      const existing = seen.get(path);
      if (existing) {
        existing.candidatePaths = [...new Set([...existing.candidatePaths, ...paths])];
      } else seen.set(path, { ...slot, path, displayPath, candidatePaths: paths });
    };
    semanticNodes.filter((node) => node.type === "custom").forEach((node) => configuredSkillSlots(node).forEach(add));
    manualSlots.forEach(add);
    const declared = new Set([...seen.values()].map((slot) => slot.displayPath));
    semanticSlotNodes.forEach((slot) => {
      const path = normalizeMemoryPath(slot.data?.path || slot.data?.label);
      if (path && declared.has(path)) add({
        path,
        key: slot.data?.label || path,
        access: "read/write",
        type: "",
        currentMachineInherited: slot.data?.currentMachineInherited,
      });
    });
    return [...seen.values()];
  }, [semanticNodes, manualSlots, semanticSlotNodes, runtimeSlotContext, runtimeChildSlotSuffixes]);

  const canvasRuntimeNodes = useMemo(() => {
    // Parameter and slot-value decorations belong to the same Run session as
    // active-skill/edge highlighting. A closed Run displays the editor graph.
    if (!runPresentationEnabled || runtimeLog || !selectedRuntimeFrame) return liveVisibleNodes;
    const slots = {};
    const configuredByPath = new Map(runtimeConfiguredSlots.map((slot) => [slot.displayPath, slot]));
    for (const node of liveVisibleNodes) {
      if (node.type !== "slot") continue;
      const path = normalizeMemoryPath(node.data?.path || node.data?.label);
      if (!path || runtimeSlotContext.ambiguous) continue;
      const configured = configuredByPath.get(path);
      const paths = configured?.candidatePaths || runtimeSlotPathCandidates(path, {
        suffix: runtimeSlotContext.suffix,
        inherited: Boolean(node.data?.currentMachineInherited || node.data?.inherited || node.data?.slotKind === "inheritSlot"),
        childSuffixes: runtimeChildSlotSuffixes.get(path) || [],
      });
      const item = resolveRuntimeSlotObservation(paths, (candidate) =>
        runtimeEventTimeline.watching
          ? runtimeMemory.live[candidate]
          : historicalSlotValue(
              runtimeMemory.observations,
              selectedRuntimeFrame,
              candidate,
              runtimeMemory.writes,
              runtimeMemory.skillExecutions,
            ),
      );
      if (item) slots[path] = {
        value: item.value,
        timestamp: item.observedAt || (item.stale ? "Stale" : "live"),
        dataType: item.type,
        stale: Boolean(item.stale),
      };
    }
    return decorateLiveRuntimeNodes(liveVisibleNodes, { ...(selectedRuntimeFrame || {}), slots }, runtimeParameterNodeIds);
  }, [
    runPresentationEnabled,
    runtimeLog,
    liveVisibleNodes,
    selectedRuntimeFrame,
    runtimeEventTimeline.watching,
    runtimeMemory.live,
    runtimeMemory.observations,
    runtimeMemory.writes,
    runtimeMemory.skillExecutions,
    runtimeParameterNodeIds,
    runtimeConfiguredSlots,
    runtimeSlotContext,
    runtimeChildSlotSuffixes,
  ]);

  // Diagnostic only: prove whether replay resolved the value and whether the
  // decorated React Flow slot node actually received runtimeSlotValueMeta.
  useEffect(() => {
    if (!slotTraceEnabled() || !selectedRuntimeFrame || runtimeEventTimeline.watching) return;
    const linked = observationForRuntimeFrame(runtimeMemory.observations, selectedRuntimeFrame);
    const nodesToCheck = liveVisibleNodes.filter((node) => node.type === "slot");
    const configuredByPath = new Map(runtimeConfiguredSlots.map((slot) => [slot.displayPath, slot]));
    const checks = nodesToCheck.map((node) => {
      const path = normalizeMemoryPath(node.data?.path || node.data?.label);
      const candidatePaths = configuredByPath.get(path)?.candidatePaths || runtimeSlotPathCandidates(path, {
        suffix: runtimeSlotContext.suffix,
        inherited: Boolean(node.data?.currentMachineInherited || node.data?.inherited),
        childSuffixes: runtimeChildSlotSuffixes.get(path) || [],
      });
      const chosen = !runtimeSlotContext.ambiguous && resolveRuntimeSlotObservation(candidatePaths, (candidate) =>
        historicalSlotValue(
          runtimeMemory.observations,
          selectedRuntimeFrame,
          candidate,
          runtimeMemory.writes,
          runtimeMemory.skillExecutions,
        ),
      );
      const decorated = canvasRuntimeNodes.find((item) => item.id === node.id);
      return {
        candidatePaths,
        nodeId: node.id,
        rawPath: node.data?.path || node.data?.label || "",
        normalizedPath: path,
        selected: summarizeSlot(chosen),
        nodeRuntimeValue: decorated?.data?.runtimeSlotValueMeta || null,
        linkedPaths: linked ? [...(linked.slots || []), ...(linked.cache || [])].map((item) => item.path) : null,
      };
    });
    const signature = JSON.stringify({
      frame: selectedRuntimeFrame.id,
      count: runtimeMemory.observations.length,
      checks,
      linkedSequence: linked?.sequence,
    });
    traceSlot(
      "replay.canvas",
      {
        frameId: selectedRuntimeFrame.id,
        frameType: selectedRuntimeFrame.type,
        frameState: selectedRuntimeFrame.state,
        frameSequence: selectedRuntimeFrame.sequence,
        framePerf: selectedRuntimeFrame.receivedAtPerf,
        captureMatched: Boolean(linked),
        captureState: linked?.state || null,
        captureEntrySequence: linked?.entrySequence ?? null,
        capturedPaths: linked?.cache?.map(summarizeSlot) ?? null,
        observations: runtimeMemory.observations.length,
        checks,
      },
      signature,
    );
  }, [
    selectedRuntimeFrame,
    runtimeEventTimeline.watching,
    runtimeMemory.observations,
    runtimeMemory.writes,
    runtimeMemory.skillExecutions,
    liveVisibleNodes,
    canvasRuntimeNodes,
    runtimeConfiguredSlots,
    runtimeSlotContext,
    runtimeChildSlotSuffixes,
  ]);

  // Keep callback identities stable so unrelated editor renders do not force
  // the (potentially expensive) Run Assignments history to rerender.
  const handleRuntimeSeek = useCallback((index) => {
    // Seeking is navigation, not manual camera movement. Keep Autofocus ON
    // and resolve the historical snapshot's document before refocusing.
    traceRuntimeHistory("seek.timeline-request", { index, autofocus: Boolean(liveOptionsRef.current.followCamera),
      frameId: runtimeEventTimeline.frames[index]?.id || null });
    if (liveOptionsRef.current.followCamera) {
      focusRuntimeSnapshot(index, { preserveAutofocus: true });
      return;
    }
    setSnapshotNavigation(null);
    snapshotOpenAttemptRef.current = null;
    setRuntimeHistoricalFocusTarget(null);
    setRuntimeManualSkillSelection(false);
    setRuntimeHistoryOverviewKey(null);
    seekRuntimeEvent(index);
  }, [seekRuntimeEvent, focusRuntimeSnapshot, runtimeEventTimeline.frames]);
  const handleRuntimeGoLive = useCallback(() => {
    traceRuntimeHistory("seek.cancelled", { reason: "return-to-live" });
    setRuntimeHistoryOverviewKey(null);
    setSnapshotNavigation(null);
    snapshotOpenAttemptRef.current = null;
    setRuntimeHistoricalFocusTarget(null);
    resumeLiveAutofocus();
    goLiveRuntimeEvent();
  }, [goLiveRuntimeEvent, resumeLiveAutofocus]);

  const runtimeDeclaredVariables = useMemo(() => [
    ...(liveRunRef.current?.workflow?.inheritedGlobalDataModel || inheritedGlobalDataModel || []),
    ...(liveRunRef.current?.workflow?.globalDataModel || globalDataModel || []),
  ], [
    liveRunRef.current?.workflow?.inheritedGlobalDataModel,
    liveRunRef.current?.workflow?.globalDataModel,
    inheritedGlobalDataModel,
    globalDataModel,
  ]);

  // The selected SCXML edge is already canonical editor state. Its Details
  // projection is derived, so clicking a normal/boundary transition never
  // requires a second independent inspector selection store.
  const selectedIndividualTransitionView = useMemo(() => {
    const edge = edges.find((candidate) =>
      candidate.selected && !isBoundaryTransitionFragment(candidate) &&
      !candidate.data?.compoundInitialEdge && !candidate.data?.parallelEntryEdge &&
      !candidate.data?.editorVisualProjection,
    );
    if (!edge) return null;
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const sourceId = getLogicalEdgeSourceId(edge);
    const sourceHandle = getLogicalEdgeSourceHandle(edge);
    const source = byId.get(sourceId);
    const target = byId.get(edge.target);
    return {
      edgeId: edge.id,
      sourceId,
      sourceHandle,
      sourceType: source?.type,
      sourceLabel: getTransitionNodeDisplayName(source, sourceId || "Unknown skill"),
      targetId: edge.target,
      targetLabel: getTransitionNodeDisplayName(target, edge.target),
      event: getTransitionEventDisplayName(edge, byId, sourceId, sourceHandle),
      condition: String(edge.data?.cond || "").trim(),
      assignments: getStoredTransitionAssignments(edge.data),
    };
  }, [edges, nodes]);

  const handleIndividualTransitionInspect = useCallback((_member, focusSection = null) => {
    const member = selectedIndividualTransitionView;
    if (!member) return;
    openConditionDrawer(member.sourceId, member.sourceHandle, member.targetId, null, {
      edgeId: member.edgeId,
      ...(focusSection ? { focusSection } : {}),
    });
  }, [selectedIndividualTransitionView, openConditionDrawer]);

  // Container groups are a view of the semantic edge list, not another
  // mutable transition store. Refresh their members from the current graph
  // whenever a different tab or a Rust patch changes the document.
  const transitionGroupView = useMemo(() => {
    const request = transitionGroupRequest || selectedTransitionGroupRequest;
    if (!request) return null;
    const nodeById = new Map(nodes.map((node) => [node.id, node]));
    const context = nodeById.get(request.contextId);
    if (!context) return null;
    const nameOf = (node) => getTransitionNodeDisplayName(node);
    const targets = nodes
      .filter((node) => ["custom", "submachine", "compound", "parallel"].includes(node.type))
      .filter((node) => !(node.data?.isSkillClone || node.data?.isStateClone))
      .map((node) => ({ id: node.id, label: nameOf(node) }));
    const targetLabel = targets.find((target) => target.id === request.targetId)?.label || request.targetId || "";
    const dialogKey = String(request.sequence);
    if (request.kind === "create") {
      const sources = nodes
        .filter((node) => ["custom", "submachine"].includes(node.type))
        .filter((node) => !node.data?.isSkillClone && !node.data?.isStateClone)
        .filter((node) => isNodeInsideContainer(node, context.id, nodes))
        .map((node) => ({
          id: node.id,
          sourceId: node.id,
          sourceLabel: nameOf(node),
          path: getContainerTransitionMemberPath(node.id, context.id, nodeById),
          // Sourced sub-SMs expose their Nop/send interface as leaf events;
          // we never browse/edit their internal source file here.
          events: (node.data?.events || [])
            .filter((event) => !event?.editorBoundarySynthetic && !event?.sourceNodeId)
            .map((event) => String(event?.id || "").trim())
            .filter(Boolean),
        }))
        .filter((node) => nodeById.get(node.id)?.type !== "submachine" || node.events.length > 0);
      return { ...request, dialogKey, contextLabel: nameOf(context), targetLabel, targets, sources, members: [] };
    }

    const requestedIds = new Set((request.memberEdgeIds || []).map(String));
    const members = edges
      .filter((edge) => requestedIds.has(String(edge.id)))
      .flatMap((edge) => {
        const sources = Array.isArray(edge.data?.boundaryOriginalSources) && edge.data.boundaryOriginalSources.length
          ? edge.data.boundaryOriginalSources
          : [{ sourceId: getLogicalEdgeSourceId(edge), sourceHandle: getLogicalEdgeSourceHandle(edge) }];
        return sources.map((source) => {
          const sourceId = String(source.sourceId || "");
          const sourceHandle = String(source.sourceHandle || "");
          const actualSource = nodeById.get(sourceId);
          return {
            id: `${edge.id}::${sourceId}::${sourceHandle}`,
            edgeId: edge.id,
            sourceId,
            sourceLabel: nameOf(actualSource),
            sourceType: actualSource?.type,
            sourceHandle,
            // An imported boundary uses an editor-generated routing handle
            // such as `imported-skill-node-...`. Resolve the source event
            // descriptor instead of displaying that handle in the inspector.
            event: getTransitionEventDisplayName(edge, nodeById, sourceId, sourceHandle, {
              preferSource: sources.length > 1,
            }),
            targetId: edge.target,
            targetLabel: nameOf(nodeById.get(edge.target)),
            condition: String(edge.data?.cond || "").trim(),
            assignments: getStoredTransitionAssignments(edge.data),
            assignmentCount: getStoredTransitionAssignments(edge.data).length,
            // A selected group belongs to its compound/lane context. Show
            // that context as a section, not as a fabricated source skill.
            path: [
              { id: context.id, label: nameOf(context), type: context.type },
              ...getContainerTransitionMemberPath(sourceId, context.id, nodeById),
            ],
          };
        });
      });
    return { ...request, dialogKey, contextLabel: nameOf(context), targetLabel, targets, sources: [], members };
  }, [transitionGroupRequest, selectedTransitionGroupRequest, nodes, edges]);

  const handleTransitionGroupAction = useCallback(async ({ kind, ids = [], targetId, events = {} }) => {
    if (!transitionGroupView || ids.length === 0) return;
    const selected = new Set(ids);
    const target = nodes.find((node) => node.id === targetId);
    if (kind !== "remove" && !target) throw new Error("Choose a valid transition target.");
    const initialDocument = getActiveDocumentIdentity?.();
    if (kind === "create") {
      const chosen = transitionGroupView.sources.filter((source) => selected.has(source.id));
      const created = chosen.map((source) => {
        const skill = nodes.find((node) => node.id === source.sourceId);
        if (!skill || !canTargetVisualNode(skill, target, nodes)) {
          throw new Error(`Cannot create a transition from ${source.sourceLabel} to this target.`);
        }
        const eventName = String(events[source.id] || "").trim();
        if (!isValidScxmlEventDescriptor(eventName)) {
          throw new Error(`${source.sourceLabel} needs a valid SCXML event descriptor.`);
        }
        if (skill.type === "submachine" && !(skill.data?.events || []).some((event) => event.id === eventName)) {
          throw new Error(`${source.sourceLabel} does not expose the event '${eventName}'.`);
        }
        return buildSemanticTransitionEdge({ sourceNode: skill, eventId: eventName, targetNode: target });
      });
      // Preserve canonical per-source ordering: new semantic edges append.
      const normalized = rebuildBoundaryTransitions(nodes, [...edges, ...created]);
      updateGraph({ nodes: normalized.nodes, edges: normalized.edges });
      setTransitionGroupRequest(null);
      void rustWorkflowDocument.syncTransitionSources(chosen.map((source) => source.sourceId), {
        preserveContainerOrder: true,
      });
      return;
    }

    const chosen = transitionGroupView.members.filter((member) => selected.has(member.id));
    const chosenIds = new Set(chosen.map((member) => member.edgeId));
    const oldById = new Map(edges.map((edge) => [edge.id, edge]));
    const nodeById = new Map(nodes.map((node) => [node.id, node]));
    for (const member of chosen) {
      const edge = oldById.get(member.edgeId);
      if (!edge) throw new Error(`Transition '${member.edgeId}' is no longer available.`);
      if (kind === "redirect" && !canTargetVisualNode(nodeById.get(member.sourceId), target, nodes)) {
        throw new Error(`${member.sourceLabel} cannot transition to the selected target in this scope.`);
      }
    }
    // A legacy multi-source record can be split by Rust, but the old JS
    // projection cannot yet preserve the newly generated member IDs. Do not
    // risk overwriting a surviving route during that compatibility migration.
    for (const edgeId of chosenIds) {
      const edge = oldById.get(edgeId);
      const oldSources = edge?.data?.boundaryOriginalSources || [];
      if (oldSources.length > 1 && chosen.filter((member) => member.edgeId === edgeId).length !== oldSources.length) {
        throw new Error("This imported shared transition must first be normalized before editing only some of its sources.");
      }
    }

    const members = chosen.map((member) => ({
      transitionId: member.edgeId,
      sourceStateId: member.sourceId,
      sourceHandle: member.sourceHandle || undefined,
    }));
    const command = kind === "remove"
      ? { type: "removeTransitionMembers", members }
      : { type: "redirectTransitionMembers", members, targetStateId: target.id };
    // Let Rust validate the *whole* selected operation before modifying the
    // local editor graph. In particular, it rejects indistinguishable events
    // that cannot be independently dispatched by SCXML.
    const result = await rustWorkflowDocument.applyWorkflowCommandStrict(command);
    if (IS_DESKTOP && !result) throw new Error("The workflow changed before the edit could be committed.");
    // Identity is a stable object for the current tab activation; never apply
    // a delayed Rust result into a different document after tab navigation.
    if (initialDocument && getActiveDocumentIdentity?.() !== initialDocument) return;

    const removedEdges = edges.filter((edge) => chosenIds.has(edge.id));
    // The current visual group retains its edited route if any member
    // survives. Newly redirected members start with automatic routing; an
    // existing destination group can retain its own independent route.
    const groupedIds = new Set(transitionGroupView.members.map((member) => member.edgeId));
    const retainedGroup = edges.find((edge) => groupedIds.has(edge.id) && !chosenIds.has(edge.id));
    const preservedControlPoints = edges.find(
      (edge) => groupedIds.has(edge.id) && edge.data?.controlPoints?.length,
    )?.data?.controlPoints;
    const remainingEdges = edges.flatMap((edge) => {
      if (!chosenIds.has(edge.id)) {
        if (
          edge.id === retainedGroup?.id &&
          preservedControlPoints?.length &&
          !edge.data?.controlPoints?.length
        ) {
          return [{ ...edge, data: { ...(edge.data || {}), controlPoints: preservedControlPoints } }];
        }
        return [edge];
      }
      if (kind === "remove") return [];
      const data = {
        ...(edge.data || {}),
        editorTargetInstanceId: target.data?.editorInstanceId || "",
        ...(target.id !== edge.target ? { controlPoints: [] } : {}),
      };
      for (const key of ["boundaryOriginalTarget", "compoundOriginalTarget", "parallelOriginalTarget"]) {
        if (key in data) data[key] = target.id;
      }
      return [{ ...edge, target: target.id, data }];
    });
    const cleanNodes = cleanEventsForDeletedTransitions(nodes, removedEdges, remainingEdges, {
      getSourceId: getLogicalEdgeSourceId,
      getSourceHandle: getLogicalEdgeSourceHandle,
    });
    const normalized = rebuildBoundaryTransitions(cleanNodes, remainingEdges);
    updateGraph({ nodes: normalized.nodes, edges: normalized.edges });
    setTransitionGroupRequest(null);
  }, [transitionGroupView, nodes, edges, updateGraph, rustWorkflowDocument, getActiveDocumentIdentity]);

  // The selected group lives in inspector state, while its edge is a
  // presentation-only projection. Publish its selected flag to React Flow so
  // Delete acts on the selected group and opens the member-selection dialog.
  const mutedSemanticEdgeIds = useMemo(() => new Set(
    edges.filter((edge) => edgeTouchesMutedConnection(edge, mutedConnectionNodeIds)).map((edge) => edge.id),
  ), [edges, mutedConnectionNodeIds]);

  const selectedCanvasTransitionEdges = useMemo(() => {
    // Final presentation gate: runtime, inspector, selection, and hover must
    // never bring a muted connection back onto the canvas.
    const displayEdges = mutedConnectionNodeIds.size
      ? liveVisibleEdges.filter((edge) =>
          !edgeTouchesMutedConnection(edge, mutedConnectionNodeIds, mutedSemanticEdgeIds))
      : liveVisibleEdges;
    const selectedSemanticIds = new Set(edges.filter((edge) =>
      edge.selected && !isBoundaryTransitionFragment(edge) &&
      !edge.data?.editorVisualProjection,
    ).map((edge) => edge.id));
    if (!selectedSemanticIds.size && !selectedTransitionGroupRequest) return displayEdges;
    return displayEdges.map((edge) => {
      // A Wait -> Compound-border fragment is visually selectable but not an
      // independent transition. Mirror its canonical owner's selection so
      // Delete works on the fragment the user actually clicked.
      if (isBoundaryTransitionFragment(edge) && edge.data?.boundarySemanticEdgeId) {
        const selected = selectedSemanticIds.has(edge.data.boundarySemanticEdgeId);
        return edge.selected === selected ? edge : { ...edge, selected };
      }
      if (!edge.data?.editorGroupedTransition || !selectedTransitionGroupRequest) return edge;
      const selected = edge.data.editorGroupContextId === selectedTransitionGroupRequest.contextId &&
        edge.data.editorGroupTargetId === selectedTransitionGroupRequest.targetId;
      return edge.selected === selected ? edge : { ...edge, selected };
    });
  }, [liveVisibleEdges, selectedTransitionGroupRequest, edges, mutedConnectionNodeIds, mutedSemanticEdgeIds]);

  const handleTransitionGroupInspect = useCallback((member, focusSection = null) => {
    const edge = edges.find((candidate) => candidate.id === member.edgeId);
    if ((edge?.data?.boundaryOriginalSources || []).length > 1) {
      notify({ tone: "warning", title: "Shared imported transition",
        message: "Normalize this legacy multi-source transition before editing one source independently." });
      return;
    }
    setTransitionGroupRequest(null);
    clearTransitionGroupSelection();
    selectTransitionEdge(member.edgeId);
    setRightPanelTab("details");
    openConditionDrawer(member.sourceId, member.sourceHandle, member.targetId, null, {
      edgeId: member.edgeId,
      ...(focusSection ? { focusSection } : {}),
    });
  }, [edges, notify, clearTransitionGroupSelection, selectTransitionEdge, setRightPanelTab, openConditionDrawer]);

  return (
    <div className="container">
      <Header
        onOpenFile={handleOpenDocument}
        onSaveFile={handleSaveCurrentTab}
        onSaveAsFile={handleSaveAsCurrentTab}
        hasFilePath={activeWorkflowHasFilePath}
        isSaving={isWorkflowSaving}
        isOpening={isWorkflowOpening}
        panels={panels}
        runtimeAssignmentsVisible={isRuntimeCommanderOpen}
        runtimeAssignmentsOpen={runtimeAssignmentsOpen}
        onToggleRuntimeAssignments={toggleRuntimeAssignments}
        showTransitionEdges={showTransitionEdges}
        onToggleTransitionEdges={() => setShowTransitionEdges((value) => !value)}
        showSlotEdges={showSlotEdges}
        onToggleSlotEdges={() => setShowSlotEdges((value) => !value)}
        showCodeViewButton={showCodeViewButton}
        onToggleCodeViewButton={() => {
          // Do not leave Code View active with its entry button hidden.
          if (showCodeViewButton && activeMode === "code") setActiveMode("overview");
          setShowCodeViewButton((value) => !value);
        }}
        colorblindMode={colorblindMode}
        onToggleColorblindMode={() => setColorblindMode((value) => !value)}
      />
      <EditorNotice
        notice={documentNotice}
        onDismiss={dismissDocumentNotice}
        onRetry={handleRetryDocumentAction}
        onSaveAs={() => handleRetryDocumentAction({ forceSaveAs: true })}
      />
      <EditorNotice
        notice={externalNotice}
        onRetry={requestRevalidation}
        onReload={reloadExternalFile}
        onKeepLocal={keepLocalFile}
        onSaveAs={saveExternalFileAs}
      />
      <EditorNotice notice={libraryDropError} onDismiss={dismissLibraryDropError} />

      <div
        className="app"
        data-panel-mode={panels.isDocked ? "docked" : "drawers"}
        data-library-dragging={String(panels.libraryDragging)}
        data-panel-resizing={String(panels.resizing)}
        style={{
          "--library-width": `${panels.libraryWidth}px`,
          "--inspector-width": `${panels.inspectorWidth}px`,
          "--library-drawer-width": `${Math.min(panels.preferences.libraryWidth, panels.libraryMaxWidth)}px`,
          "--inspector-drawer-width": `${Math.min(panels.preferences.inspectorWidth, panels.inspectorMaxWidth)}px`,
          "--library-resize-width": panels.isDocked && panels.libraryOpen ? "6px" : "0px",
          "--inspector-resize-width": panels.isDocked && (panels.inspectorOpen || assignmentsVisible) ? "6px" : "0px",
          // Inspector and Run Assignments share one right-hand dock width.
          // No collapsed track is reserved merely to hold the ledges.
          "--right-dock-width":
            assignmentsVisible
              ? `${effectiveAssignmentsWidth}px`
              : panels.isDocked && panels.inspectorOpen
                ? `${panels.inspectorWidth}px`
                : "0px",
        }}
      >
        <EditorPanel side="library" panels={panels}>
          {leftLibraryTab === "skills" ? (
            <SkillLibrary
              searchText={searchText}
              setSearchText={setSearchText}
              activeFilter={activeFilter}
              setActiveFilter={setActiveFilter}
              packages={packages}
              selectedPackage={selectedPackage}
              setSelectedPackage={selectLibraryPackage}
              searchedSkills={searchedSkills}
              packageSkills={packageSkills}
              filteredSkills={filteredSkills}
              isSearchingDescriptions={isSearchingDescriptions}
              subPackages={subPackages}
              selectedSubPackage={selectedSubPackage}
              setSelectedSubPackage={setSelectedSubPackage}
              directSkills={directSkills}
              activeLibraryTab={leftLibraryTab}
              onLibraryTabChange={setLeftLibraryTab}
              onReloadSkills={reloadSkills}
              isReloadingSkills={isReloadingSkills}
              refreshVersion={skillLibraryRefreshVersion}
              skillLibraryStatus={skillLibraryStatus}
              skillLibraryError={skillLibraryError}
              hasLoadedSkills={hasLoadedSkills}
              skillCount={skills.skills.length}
              fetchSkillData={fetchSkillData}
              onAddSkill={addLibrarySkill}
              canAddSkill={activeMode !== "code"}
            />
          ) : (
            <BehaviorLibrary
              directories={behaviorDirectories}
              onDirectoriesChange={setBehaviorDirectories}
              onOpenBehavior={handleOpenBehaviorFile}
              onRefresh={revalidateExternalWorkflows}
              activeLibraryTab={leftLibraryTab}
              onLibraryTabChange={setLeftLibraryTab}
            />
          )}
        </EditorPanel>
        <EditorPanelResizer side="library" panels={panels} />

        <main className="editor-area">
          <WorkflowTabBar
            tabs={tabs}
            activeTabId={activeTabId}
            draggedTabId={draggedTabId}
            switchTab={switchTabManually}
            handleTabDragStart={handleTabDragStart}
            handleTabDragOver={handleTabDragOver}
            handleTabDragEnd={handleTabDragEnd}
            handleTabMiddleMouseDown={handleTabMiddleMouseDown}
            handleTabMouseEnter={handleTabMouseEnter}
            handleTabMouseLeave={handleTabMouseLeave}
            handleCloseTab={handleCloseTab}
            handleAddNewTab={handleAddNewTab}
            canGoFocusBack={canGoFocusBack}
            canGoFocusForward={canGoFocusForward}
            onFocusBack={goFocusBack}
            onFocusForward={goFocusForward}
          />

          <EditorFindOverlay
            isOpen={isFindOpen}
            panelRef={findPanelRef}
            inputRef={findInputRef}
            query={findQuery}
            setQuery={setFindQuery}
            results={findResults}
            resultIndex={findResultIndex}
            setResultIndex={setFindResultIndex}
            focusResult={focusFindResult}
            onClose={() => setIsFindOpen(false)}
          />

          <div
            ref={flowContainerRef}
            id="workflow-tab-panel"
            role="tabpanel"
            aria-labelledby={`workflow-tab-${activeTabId}`}
            tabIndex={0}
            className="flow-container"
            onPointerMove={(event) => {
              editorPointerPositionRef.current = {
                inside: true,
                clientX: event.clientX,
                clientY: event.clientY,
              };
            }}
            onPointerLeave={() => {
              editorPointerPositionRef.current = {
                inside: false,
                clientX: null,
                clientY: null,
              };
            }}
            onDragOver={handleLibraryDragOver}
            onDragLeave={handleLibraryDragLeave}
            onDrop={handleLibraryDrop}
          >
            <EditorCanvas
              activeMode={activeMode}
              setActiveMode={setActiveMode}
              showTransitionEdges={showTransitionEdges}
              showSlotEdges={showSlotEdges}
              showCodeViewButton={showCodeViewButton}
              colorblindMode={colorblindMode}
              nodes={nodes}
              edges={edges}
              globalDataModel={globalDataModel}
              manualSlots={manualSlots}
              visibleNodes={canvasRuntimeNodes}
              visibleEdges={selectedCanvasTransitionEdges}
              documentKey={`${activeTabId}:${activeWorkflowTab?.documentGeneration ?? 0}`}
              canvasPlacement={canvasPlacement}
              canvasPlacementReady={canvasReadyIdentity === canvasPlacement.identity}
              historicalFocusPending={Boolean(snapshotNavigation)}
              getActiveDocumentIdentity={getActiveDocumentIdentity}
              beginCanvasPlacement={beginCanvasPlacement}
              completeCanvasPlacement={completeCanvasPlacement}
              releaseCanvasPlacement={releaseCanvasPlacement}
              recordCanvasViewport={recordCanvasViewport}
              liveExecutionActive={liveActive}
              smartRoutingNodes={smartRoutingNodes}
              edgeFocusMode={edgeFocusMode}
              nodeFocusMode={nodeFocusMode}
              contextMenu={contextMenu}
              setContextMenu={setContextMenu}
              handleSelectAction={handleSelectAction}
              hasGraphClipboard={hasGraphClipboard}
              slotConnectionDrag={slotConnectionDrag}
              isDraggingNode={isDraggingNode || Boolean(resizingContainerId)}
              isOverTrash={isOverTrash}
              handleNodesChange={handleContainerAwareNodesChange}
              handleVisibleEdgesChange={handleVisibleEdgesChange}
              onBeforeDelete={handleBeforeCanvasDelete}
              onSelectionChange={handleGraphSelectionChange}
              onConnect={onConnect}
              handleConnectStart={handleConnectStart}
              handleConnectEnd={handleConnectEnd}
              onReconnect={onReconnect}
              handleReconnectStart={handleReconnectStart}
              handleReconnectEnd={handleReconnectEnd}
              isValidConnection={isValidConnection}
              handleEdgeClick={handleEdgeClick}
              handleEdgeDoubleClick={handleEditorEdgeDoubleClick}
              handleNodeClick={(...args) => {
                setRuntimeManualSkillSelection(true);
                handleNodeClick(...args);
              }}
              handleNodeDoubleClick={handleNodeDoubleClick}
              handlePaneClick={handlePaneClick}
              handleNodeMouseEnter={handleNodeMouseEnter}
              handleNodeMouseLeave={handleNodeMouseLeave}
              handleEdgeMouseEnter={handleEdgeMouseEnter}
              handleEdgeMouseLeave={handleEdgeMouseLeave}
              handleContextMenuOpen={handleContextMenuOpen}
              onOpenTransitionGroup={openTransitionGroup}
              handleOpenSubMachine={handleOpenSubMachine}
              handleNodeDragStart={handleNodeDragStart}
              handleNodeDrag={handleNodeDrag}
              handleNodeDragStop={handleNodeDragStop}
              runtimePlayback={runtimePlayback}
              onUserViewportMove={suspendActiveRuntimeAutofocus}
              runtimeCommanderOpen={isRuntimeCommanderOpen}
              runDisabled={!modeAvailability.canEnterRun}
              replayDisabled={!modeAvailability.canEnterReplay}
              runtimeExpansionActive={Boolean(runtimeExpandedContainers[activeTabId]?.length)}
              onOpenRuntimeCommander={() => {
                if (modeAvailability.canEnterRun) setIsRuntimeCommanderOpen(true);
              }}
              onLoadRuntimeLog={loadReplayWhenIdle}
              onRuntimePlayPause={toggleRuntimePlayback}
              onRuntimeRestart={restartRuntimePlayback}
              onRuntimePrevious={() => stepRuntimePlayback(-1)}
              onRuntimeNext={() => stepRuntimePlayback(1)}
              onRuntimeSeek={seekRuntimePlayback}
              onRuntimeClear={handleClearRuntimeLog}
              onRuntimeDelayChange={setRuntimePlaybackDelay}
              onRuntimeResumeAutofocus={resumeReplayAutofocus}
              onRuntimeSelectLane={selectReplayLane}
            />
          </div>
          <RunLogPanel session={runLogSession} />
          <EditorUtilityBar
            onQuickGuide={() => setIsHintPageOpen(true)}
            shortcuts={{ isOpen: isShortcutHelpOpen, setIsOpen: setIsShortcutHelpOpen }}
            onRefresh={refreshEditorNodes}
            canRefresh={activeMode !== "code"}
          />
        </main>

        {assignmentsVisible ? (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize run assignments"
            aria-controls="runtime-assignments-panel"
            aria-valuemin={Math.round(minAssignmentsWidth)}
            aria-valuemax={Math.round(maxAssignmentsWidth)}
            aria-valuenow={Math.round(effectiveAssignmentsWidth)}
            tabIndex={panels.isDocked ? 0 : -1}
            aria-hidden={!panels.isDocked}
            className="editor-panel-resize editor-panel-resize-assignments"
            data-open={String(panels.isDocked)}
            onPointerDown={startAssignmentsResize}
            onPointerMove={moveAssignmentsResize}
            onPointerUp={finishAssignmentsResize}
            onPointerCancel={finishAssignmentsResize}
            onLostPointerCapture={finishAssignmentsResize}
            onKeyDown={keyAssignmentsResize}
            onDoubleClick={() => setRunAssignmentsWidth(null)}
            title="Drag or use arrow keys to resize Run assignments; double-click to reset"
          />
        ) : (
          <EditorPanelResizer side="inspector" panels={panels} />
        )}
        <EditorPanel side="inspector" panels={panels}>
          <EditorInspectorPanel
            rightPanelTab={rightPanelTab}
            setRightPanelTab={setRightPanelTab}
            selection={{
              selectedNode,
              transitionGroup: selectedTransitionGroupRequest ? transitionGroupView : null,
              selectedTransition: selectedTransitionGroupRequest ? null : selectedIndividualTransitionView,
              onInspectSelectedTransition: handleIndividualTransitionInspect,
              onInspectGroupMember: handleTransitionGroupInspect,
              cloneSourceNode: selectedCloneSourceNode,
              cloneNodes: selectedNodeClones,
              containerOutgoingTransitions: selectedContainerTransitionDetails,
              skillOutgoingTransitions: selectedSkillOutgoingTransitions,
              skillSharedExits: selectedSkillSharedExits,
              parallelLanes: selectedParallelLanes,
              hasInitialNode,
              actionDataModel: selectedActionDataModel,
              actionExpressionVariables: selectedActionExpressionVariables,
              slotDetails: selectedSlotDetails,
            }}
            dataModel={{
              global: globalDataModel,
              inherited: inheritedGlobalDataModel,
              descendant: descendantGlobalDataModel,
              onUpdateParameter: updateGlobalParameter,
              onAddParameter: addGlobalParameter,
              onDeleteParameter: deleteGlobalParameter,
            }}
            problems={{
              items: editorProblems,
              status: validationStatus,
              errorCount: errorProblemCount,
              onClick: handleProblemClick,
            }}
            runtime={{
              log: runtimeLog,
              panelOpen: runtimeChangesPanelOpen,
              setPanelOpen: setRuntimeChangesPanelOpen,
              playback: runtimePlayback,
              changes: activeRuntimeChanges,
            }}
            details={{
              callbacks: detailsCallbacks,
              fetchSkillData,
              skillLibraryRefreshVersion,
              activeTab,
              setActiveTab,
              availableTargetNodes: semanticNodes,
              availableSlotPaths: canvasSlotPathOptions,
              parameterFocusRequest,
              slotFocusRequest,
              transitionFocusRequest,
            }}
          />
        </EditorPanel>
        <EditorPanelLedge side="library" panels={panels} />
        <div className="right-panel-ledges" aria-label="Right sidebar tabs">
          <EditorPanelLedge side="inspector" panels={panels} />
          {(isRuntimeCommanderOpen || runtimeEventTimeline.frames.length > 0) && (
            <RuntimeAssignmentsLedge open={runtimeAssignmentsOpen} onToggle={toggleRuntimeAssignments} />
          )}
        </div>
        {(isRuntimeCommanderOpen || runtimeEventTimeline.frames.length > 0) && (
          <RuntimeAssignmentsDrawer
            timeline={runtimeEventTimeline}
            frame={selectedRuntimeFrame}
            memory={runtimeMemory}
            configuredSlots={runtimeConfiguredSlots}
            selectedSkill={runtimeManualSkillSelection ? selectedNode : runtimeTimelineSkill?.node || selectedNode}
            selectedSkillState={runtimeManualSkillSelection ? null : runtimeTimelineSkill?.state}
            declaredVariables={runtimeDeclaredVariables}
            onSeek={handleRuntimeSeek}
            onFocusSnapshot={focusRuntimeSnapshot}
            invocationSuffixes={snapshotInvocationSuffixes}
            onLive={handleRuntimeGoLive}
            open={runtimeAssignmentsOpen}
          />
        )}
        {!panels.isDocked && panels.drawer && !panels.libraryDragging && (
          <button
            type="button"
            className="editor-panel-backdrop"
            tabIndex={-1}
            aria-label="Close side panel"
            onClick={() => panels.closePanel(panels.drawer)}
          />
        )}
      </div>

      <EditorOverlays
        runtimeCommander={{
          isOpen: isRuntimeCommanderOpen,
          onClose: () => {
            // Closing Run ends this visualization session immediately, even
            // before the engine acknowledges Stop. Do not let a saved history
            // frame or a late event restore execution highlights.
            liveRunRef.current = null;
            setRunHighlightEnabled(false);
            clearTimeout(runtimeTransitionTimerRef.current);
            handleRuntimeReset();
            setRuntimeExpandedContainers({});
            setRuntimeHistoryOverviewKey(null);
            setRuntimeAssignmentsOpen(false);
            setIsRuntimeCommanderOpen(false);
          },
          onRuntimeStarted: () => {
            setRunHighlightEnabled(true);
            showRuntimeAssignments();
          },
          // A terminal *confirmation*, never the Stop button click, ends Live.
          onRuntimeStopRequested: () => {
            setRunHighlightEnabled(false);
            setRecentRuntimeTransition(null);
            clearTimeout(runtimeTransitionTimerRef.current);
          },
          onRuntimeControlState: updateLiveRuntimeControl,
          onStopError: (message) => notify({ tone: "danger", title: "Run stop", message }),
          replayActive: modeAvailability.replayActive,
          onBeforeRuntimeStart: () => runtimeMemoryRef.current.prepareStart(),
          workflowTab: activeWorkflowTab,
          workflowFingerprint: activeWorkflowFingerprint,
          getTabSnapshot,
          getTabsSnapshot,
          getActiveDocumentIdentity,
          onExecutionUpdate: handleExecutionUpdate,
          onRuntimeEvent: handleRuntimeEvent,
          onRuntimeReset: handleRuntimeReset,
          onLogLoadRequested: handleRunLogLoad,
          onRuntimeGap: handleRuntimeGap,
          onRuntimeBaseline: seedRuntimeBaseline,
          runtimeTimeline: runtimeEventTimeline,
          selectedRuntimeFrame,
          onRuntimeSeek: handleRuntimeSeek,
          onRuntimeLive: handleRuntimeGoLive,
          onRuntimeFocusSnapshot: focusRuntimeSnapshot,
          focusCameraRequest: runtimeFocusRequest,
          unresolvedStates,
          runtimeParallelViews,
          runtimeLaneTimelineIndices,
                runtimeExitedParallelKeys,
          classifyRuntimeParallelExit,
          runtimeParallelKeysForPendingState,
          runtimeParallelKeysForContainerExit,
          onRequestRuntimeFocus: requestRuntimeCameraFocus,
          focusSuspensionRequest: runtimeFocusSuspensionRequest,
          focusResumeRequest: runtimeFocusResumeRequest,
          runtimeActiveSubMachines,
          onOpenRuntimeSubMachine: handleOpenSubMachine,
          behaviorDirectories,
        }}
        slotRename={
          pendingSlotRename
            ? {
                pending: pendingSlotRename,
                onCancel: cancelSlotRename,
                onConfirm: () => confirmSlotRename(pendingSlotRename.id),
              }
            : null
        }
        documentGuard={documentGuard}
        containerDeletion={pendingContainerDeletion ? { request: pendingContainerDeletion, onResolve: resolveContainerDeletion } : null}
        loading={stateMachineLoading}
        runtimePreparation={runtimePreparation}
        hint={{ isOpen: isHintPageOpen, onClose: () => setIsHintPageOpen(false) }}
        subMachine={{
          pending: pendingSubMachineCreation,
          onCancel: () => setPendingSubMachineCreation(null),
          onConfirm: (fileConfig) => {
            if (!pendingSubMachineCreation) return false;
            return pendingSubMachineCreation.fromSelection
              ? handleCreateSubMachineFromSelected(fileConfig)
              : handleCreateEmptySubMachine(pendingSubMachineCreation.flowPosition, fileConfig);
          },
        }}
        tabPathTooltip={tabPathTooltip}
        transitionGroup={transitionGroupRequest && transitionGroupView ? {
          ...transitionGroupView,
          onClose: () => setTransitionGroupRequest(null),
          onApply: handleTransitionGroupAction,
          onInspect: handleTransitionGroupInspect,
        } : null}
        condition={{
          drawer: drawerData,
          liveCandidateTransitions: liveDrawerData?.candidateTransitions,
          sharedContainerExits: liveDrawerData?.sharedContainerExits || drawerData.sharedContainerExits || [],
          variables: availableDataModelParameters,
          onAddParameter: addGlobalParameter,
          graphEdges: edges,
          onConfirm: (...args) => {
            hoverTransitionEdge(null);
            return handleConfirmDrawer(...args);
          },
          onHoverTransitionEdge: hoverTransitionBadge,
          onClose: () => {
            hoverTransitionEdge(null);
            setDrawerData((prev) => ({ ...prev, isOpen: false }));
            clearTransitionSelection();
          },
        }}
        slots={{
          isOpen: isCreateSlotModalOpen,
          onClose: () => setIsCreateSlotModalOpen(false),
          onCreate: createManualSlot,
          options: canvasSkillSlotOptions,
        }}
      />
    </div>
  );
}

export default function App() {
  return (
    <FeedbackProvider>
      <ReactFlowProvider>
        <AppContent />
      </ReactFlowProvider>
    </FeedbackProvider>
  );
}
