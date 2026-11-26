import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  FiAlertCircle,
  FiAlertTriangle,
  FiChevronDown,
  FiChevronLeft,
  FiChevronRight,
  FiFolder,
  FiPlay,
  FiRefreshCw,
  FiSettings,
  FiSquare,
  FiX,
  FiSkipBack,
  FiSkipForward,
  FiRadio,
  FiCrosshair,
} from "react-icons/fi";
import { isTauri, openFile } from "../../tauri-client.js";
import {
  classifyWebCommanderMessages,
  getWebCommanderSnapshot,
  getWebCommanderStatus,
  loadWebCommander,
  requestWebCommander,
} from "../../utils/webCommander.js";
import { loadRuntimeConfiguration, saveRuntimeConfiguration } from "../../utils/editorPreferences.js";
import { Button, InlineFeedback, TextInput } from "../ui/index.js";
import { useBonsaiRuntimeSocket } from "../../hooks/editor/useBonsaiRuntimeSocket.js";
import { emittedRuntimeEventName, emittingRuntimeState, runtimePayload } from "../../utils/runtimeEventFrames.js";
import { matchesLoadedInitial, initialWorkflowStateIds } from "../../utils/runtimeWorkflowIdentity.js";
import { getManualRuntimeEvents, resolveManualEventInput } from "../../utils/runtimeLiveValues.js";
import {
  runtimeConnectionNeedsStatusRefresh,
  shouldReplaceControlStatusBaseline,
  shouldRetryControlStatusSnapshot,
} from "../../utils/runtimeControlRecovery.js";
import { runtimeControlAvailability, runtimeBadgeStatus, isRuntimeInitializedForStart } from "../../utils/runtimeControlAvailability.js";
import { findDuplicateSubmachineStateName } from "../../utils/stateNameValidation.js";
import { isConfirmedStopped, isStaleRunStopEvent } from "../../utils/runtimeRunLifecycle.js";
import {
  consumePendingManualEventsForDispatch,
  possibleRuntimeSourcesForSkillEvent,
  prunePendingManualEventsForParallelExit,
  prunePendingManualEventsForStateExit,
} from "../../utils/runtimeParallelContexts.js";

export default function RuntimeCommander({
  isOpen,
  onClose,
  workflowTab,
  workflowFingerprint,
  getTabSnapshot,
  getTabsSnapshot,
  getActiveDocumentIdentity,
  onExecutionUpdate,
  onRuntimeEvent,
  onRuntimeReset,
  onLogLoadRequested,
  onRuntimeGap,
  runtimeTimeline,
  selectedRuntimeFrame,
  onRuntimeSeek,
  onRuntimeLive,
  onRuntimeFocusSnapshot,
  focusCameraRequest,
  runtimeParallelViews = [],
  runtimeLaneTimelineIndices = new Map(),
  runtimeExitedParallelKeys = [],
  classifyRuntimeParallelExit,
  runtimeParallelKeysForPendingState,
  runtimeParallelKeysForContainerExit,
  onRequestRuntimeFocus,
  focusSuspensionRequest = 0,
  focusResumeRequest = 0,
  onRuntimeStarted,
  onRuntimeStopRequested,
  onBeforeRuntimeStart,
  onRuntimeControlState,
  onStopError,
  replayActive = false,
  behaviorDirectories = [],
}) {
  const [configuration, setConfiguration] = useState(loadRuntimeConfiguration);
  const [forceConfigure, setForceConfigure] = useState(false);
  const [eventName, setEventName] = useState("");
  const [lastSentEvent, setLastSentEvent] = useState("");
  const [pendingSkillEvents, setPendingSkillEvents] = useState([]);
  const [eventMenuOpen, setEventMenuOpen] = useState(false);
  const [snapshot, setSnapshot] = useState(null);
  const [loadedWorkflow, setLoadedWorkflow] = useState(null);
  const [loadMessages, setLoadMessages] = useState([]);
  const [loadSucceeded, setLoadSucceeded] = useState(null);
  // A failed Load may still leave the engine initialized. This is only a
  // post-response readiness observation, never proof of workflow identity.
  const [failedLoadInitialized, setFailedLoadInitialized] = useState(false);
  const [isFollowing, setIsFollowing] = useState(false);
  const [followCamera, setFollowCamera] = useState(true);
  const [parallelFocus, setParallelFocus] = useState(null);
  // Collapse the Run lane list without changing its camera target or global Autofocus.
  const [collapsedParallels, setCollapsedParallels] = useState(() => new Set());
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [timelineExpanded, setTimelineExpanded] = useState(false);
  // Keep timeline navigation discoverable in history; lane selection lives
  // in the compact parallel rows, not in a second History lane dropdown.
  useEffect(() => {
    if (runtimeTimeline?.watching === false) setTimelineExpanded(true);
  }, [runtimeTimeline?.watching]);
  const [diagnosticsPopupOpen, setDiagnosticsPopupOpen] = useState(false);
  const [autoOpenSubMachines, setAutoOpenSubMachines] = useState(true);
  const [autoExpandCompounds, setAutoExpandCompounds] = useState(true);
  const [autoExpandParallels, setAutoExpandParallels] = useState(true);
  const [automaticEnabled, setAutomaticEnabled] = useState(true);
  const manualModeRef = useRef(false);
  const pendingSkillEventsRef = useRef([]);
  // WebSocket state_entered -> send can be delivered in one React batch. The
  // latest React render's snapshot/parallelViews may not contain the emitter
  // yet. Use the event-ordered observations for pending-event provenance.
  const observedRuntimeStatesRef = useRef(new Set());
  const exitedRuntimeStatesRef = useRef(new Set());
  const hasObservedRuntimeStatesRef = useRef(false);
  const replacePendingSkillEvents = (events) => {
    pendingSkillEventsRef.current = events;
    setPendingSkillEvents(events);
  };
  const traceManualEvents = (stage, details = {}) => {
    // Off by default: do not allocate history or add render work in normal Run.
    if (typeof window === "undefined" || window.BONSAI_MANUAL_DEBUG !== true) return;
    const target = window;
    const entries = target.__BONSAI_MANUAL_TRACE_ENTRIES__ || (target.__BONSAI_MANUAL_TRACE_ENTRIES__ = []);
    // Only record explicit runtime identities/control states, never arbitrary
    // WebSocket payloads (which can contain slot/parameter values).
    const entry = { id: (target.__BONSAI_MANUAL_TRACE_ID__ = (target.__BONSAI_MANUAL_TRACE_ID__ || 0) + 1),
      at: new Date().toISOString(), stage, ...details };
    entries.push(entry);
    if (entries.length > 600) entries.splice(0, entries.length - 600);
    if (!target.__BONSAI_MANUAL_TRACE__) target.__BONSAI_MANUAL_TRACE__ = {
      json: () => JSON.stringify(target.__BONSAI_MANUAL_TRACE_ENTRIES__ || [], null, 2),
      clear: () => { target.__BONSAI_MANUAL_TRACE_ENTRIES__ = []; target.__BONSAI_MANUAL_TRACE_ID__ = 0; },
      download: () => {
        const blob = new Blob([target.__BONSAI_MANUAL_TRACE__.json()], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "bonsai-manual-events-trace.json";
        document.body.append(link);
        try { link.click(); } finally {
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
      },
    };
    console.debug(`[Bonsai manual #${entry.id}] ${stage}`, details);
  };
  const eventManuallyEditedRef = useRef(false);
  const [error, setError] = useState("");
  const [statusError, setStatusError] = useState("");
  // Verified by the HTTP status endpoint, not the runtime-event WebSocket.
  const [httpConnected, setHttpConnected] = useState(null);
  const [runtimeNotice, setRuntimeNotice] = useState("");
  const [busyAction, setBusyAction] = useState("");
  const [queuedLoad, setQueuedLoad] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  // A WebSocket reconnect does not imply that the HTTP control server is ready.
  // Retry only while recovering; never poll a healthy running state machine.
  const [statusRecoveryPending, setStatusRecoveryPending] = useState(false);
  const previousEventConnectionRef = useRef(null);
  const [isBrowsing, setIsBrowsing] = useState(false);
  const [previouslyOpen, setPreviouslyOpen] = useState(isOpen);
  const configurationRef = useRef(null);
  const panelRef = useRef(null);
  const eventPickerRef = useRef(null);
  const [optionsPosition, setOptionsPosition] = useState(null);
  const openerRef = useRef(null);
  const ownerRef = useRef(null);
  const operationRef = useRef(null);
  const readRef = useRef(null);
  const browseRef = useRef(null);
  const loadedWorkflowRef = useRef(null);
  const followingRef = useRef(false);
  const followCameraRef = useRef(true);
  // Double-clicking a snapshot in Run Assignments also activates Follow focus here.
  useEffect(() => {
    if (!focusCameraRequest) return;
    setFollowCamera(true);
    followCameraRef.current = true;
  }, [focusCameraRequest]);
  // App sends these only for explicit user camera/tab actions; programmatic
  // fitView and runtime-driven sub-SM navigation never generate them.
  const seenFocusSignalsRef = useRef({ suspended: focusSuspensionRequest, resumed: focusResumeRequest });
  useEffect(() => {
    if (seenFocusSignalsRef.current.suspended === focusSuspensionRequest) return;
    seenFocusSignalsRef.current.suspended = focusSuspensionRequest;
    setFollowCamera(false);
    followCameraRef.current = false;
  }, [focusSuspensionRequest]);
  useEffect(() => {
    if (seenFocusSignalsRef.current.resumed === focusResumeRequest) return;
    seenFocusSignalsRef.current.resumed = focusResumeRequest;
    setFollowCamera(true);
    followCameraRef.current = true;
  }, [focusResumeRequest]);
  const displayOptionsRef = useRef({
    autoOpenSubMachines: true,
    autoExpandCompounds: true,
    autoExpandParallels: true,
    parallelFocus: null,
  });
  const observedRunningRef = useRef(false);
  const terminalStopRequestedRef = useRef(false);
  // A stopped engine may publish its execution stop before control status is ready.
  // During this brief interval, poll only /status (never expensive state lists).
  const stopReadyPendingRef = useRef(false);
  const [terminalStopPending, setTerminalStopPending] = useState(false);
  const acceptedRunRef = useRef(false);
  const eventVersionRef = useRef(0);
  const eventRef = useRef(null);
  // Closing Run ends its execution session, not merely its floating UI.
  // A Stop queued behind an in-flight command prevents request-order races.
  const runClosedRef = useRef(false);
  const stopAfterOperationRef = useRef(false);
  const stopConfirmedRef = useRef(false);
  // A delayed `started` event from an earlier execution must never create a
  // fresh Run. Only the Start button arms a new execution acceptance window.
  const startIssuedRef = useRef(false);
  const acceptedStartSequenceRef = useRef(null);
  // Only confirmed STOPPED can end a Run. Afterwards, observe the engine's
  // readiness directly instead of imposing a fixed delay before Start.
  const stoppedAtRef = useRef(0);
  const [stopPending, setStopPending] = useState(false);
  const stopRequestAtRef = useRef(0);
  const stopFailureNotifiedRef = useRef(false);
  useEffect(() => {
    if (!stopPending) return undefined;
    // A Stop acknowledgement is not proof of termination. Give the server a
    // bounded period to publish STOPPED, even if the Run window is hidden.
    const elapsed = Date.now() - stopRequestAtRef.current;
    const timeout = setTimeout(() => {
      if (stopConfirmedRef.current || stopFailureNotifiedRef.current) return;
      stopFailureNotifiedRef.current = true;
      const message = "Stop could not be confirmed within 10 seconds. The engine may still be running; refresh status or Retry Stop.";
      setStatusError(message);
      if (runClosedRef.current) onStopError?.(message);
      setStopPending(false);
    }, Math.max(0, 10000 - elapsed));
    return () => clearTimeout(timeout);
  }, [stopPending]);
  const confirmStopped = (recordedEvent = null) => {
    const firstConfirmation = !stopConfirmedRef.current;
    if (firstConfirmation) {
      stopConfirmedRef.current = true;
      stopFailureNotifiedRef.current = false;
      stoppedAtRef.current = Date.now();
    }
    // HTTP status has no runtime event sequence. Only synthesize a stop record
    // for a still-owned Run; a later `stopped` WS event upgrades its provenance.
    if (!runClosedRef.current && acceptedRunRef.current && !recordedEvent) {
      onRuntimeEvent?.({ type: "status", details: { value: "STOPPED" }, timestamp: new Date().toISOString() });
    }
    if (!runClosedRef.current && (acceptedRunRef.current || firstConfirmation)) onRuntimeStopRequested?.();
    acceptedRunRef.current = false;
    observedRuntimeStatesRef.current.clear();
    exitedRuntimeStatesRef.current.clear();
    hasObservedRuntimeStatesRef.current = false;
    replacePendingSkillEvents([]);
    followingRef.current = false;
    observedRunningRef.current = false;
    setIsFollowing(false);
    stopReadyPendingRef.current = false;
    // STOPPED is the termination boundary, but Java may report INITIALIZED
    // only shortly afterwards. Check lightweight HTTP status until ready.
    setStatusRecoveryPending(Boolean(!runClosedRef.current && loadedWorkflowRef.current));
    setStopPending(false);
    terminalStopRequestedRef.current = false;
    setTerminalStopPending(false);
  };
  const id = useId();
  // Observe a pending Stop even after Run itself has closed.
  const shouldObserve = isOpen || isFollowing || Boolean(busyAction) || stopPending;

  // Mode ownership is published even when this floating panel is hidden.
  // A running engine must continue blocking offline Replay while observed.
  useEffect(() => {
    onRuntimeControlState?.({
      status: snapshot?.status ?? null,
      statusStale: Boolean(snapshot?.statusStale),
      busy: Boolean(busyAction),
      following: isFollowing,
    });
  }, [onRuntimeControlState, snapshot?.status, snapshot?.statusStale, busyAction, isFollowing]);

  const updateConfiguration = (path) => {
    setConfiguration(path);
    saveRuntimeConfiguration(path);
  };

  useLayoutEffect(() => {
    if (!isOpen) return;
    if (!panelRef.current?.contains(document.activeElement)) openerRef.current = document.activeElement;
    panelRef.current?.focus();
    return () => {
      if (browseRef.current) browseRef.current.cancelled = true;
      browseRef.current = null;
    };
  }, [isOpen]);

  // The options panel is portaled to <body> to stay above all editor ledges.
  // Position it using the actual Run window, rather than viewport constants.
  useLayoutEffect(() => {
    if (!isOpen || !optionsOpen) return;
    const positionOptions = () => {
      const rect = panelRef.current?.getBoundingClientRect();
      if (!rect) return;
      const margin = 10;
      const width = Math.min(460, window.innerWidth - 24);
      const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12));
      setOptionsPosition({
        left: `${left}px`,
        right: "auto",
        top: "auto",
        bottom: `${Math.max(12, window.innerHeight - rect.top + margin)}px`,
        maxHeight: `${Math.max(100, rect.top - margin - 12)}px`,
        width: `${width}px`,
      });
    };
    positionOptions();
    window.addEventListener("resize", positionOptions);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(positionOptions) : null;
    if (panelRef.current) observer?.observe(panelRef.current);
    return () => {
      window.removeEventListener("resize", positionOptions);
      observer?.disconnect();
    };
  }, [isOpen, optionsOpen]);

  // The native <option> popup is rendered by WebKitGTK and does not reliably
  // honor custom option colors. Use an in-app listbox so emitted events are
  // visibly orange both in the closed picker and inside its dropdown.
  useEffect(() => {
    if (!eventMenuOpen) return undefined;
    const onPointerDown = (event) => {
      if (!eventPickerRef.current?.contains(event.target)) setEventMenuOpen(false);
    };
    const onKeyDown = (event) => {
      if (event.key === "Escape") setEventMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [eventMenuOpen]);

  // The drawer is a sibling portal, so Escape must work regardless of whether
  // keyboard focus is inside the Run window or the options drawer.
  useEffect(() => {
    if (!optionsOpen || !isOpen) return;
    const onEscape = (event) => {
      if (event.key !== "Escape" || diagnosticsPopupOpen) return;
      event.preventDefault();
      event.stopPropagation();
      setOptionsOpen(false);
    };
    document.addEventListener("keydown", onEscape, true);
    return () => document.removeEventListener("keydown", onEscape, true);
  }, [isOpen, optionsOpen, diagnosticsPopupOpen]);

  const publishOptions = (changes) => {
    displayOptionsRef.current = { ...displayOptionsRef.current, ...changes };
    onExecutionUpdate?.({
      workflow: loadedWorkflowRef.current,
      snapshot,
      following: followingRef.current,
      followCamera: followCameraRef.current,
      ...displayOptionsRef.current,
    });
  };

  const selectParallelFocus = (selection, overviewKey = null) => {
    eventManuallyEditedRef.current = false;
    setEventName("");
    setParallelFocus(selection);
    // The compact lane rows are the *only* selection for both camera focus
    // and historical Previous/Next. Selection never changes global Autofocus.
    publishOptions({ parallelFocus: selection });
    if (!followCameraRef.current) return;
    if (runtimeTimeline?.watching === false) {
      // Resolve the selected lane from this very snapshot, not from whichever
      // sibling happened to emit the timeline event. Overview targets its
      // parallel container instead of enabling a hidden history filter.
      onRuntimeFocusSnapshot?.(runtimeTimeline.index, {
        preserveAutofocus: true,
        focusTarget: selection || (overviewKey ? { parallelKey: overviewKey, laneId: null } : null),
      });
    } else {
      onRequestRuntimeFocus?.();
    }
  };
  useEffect(() => {
    if (!parallelFocus || runtimeTimeline?.watching === false ||
      !runtimeExitedParallelKeys.includes(parallelFocus.parallelKey)) return;
    setParallelFocus(null);
    displayOptionsRef.current.parallelFocus = null;
    onExecutionUpdate?.({
      workflow: loadedWorkflowRef.current,
      following: followingRef.current,
      followCamera: followCameraRef.current,
      ...displayOptionsRef.current,
    });
  }, [parallelFocus, runtimeExitedParallelKeys, runtimeTimeline?.watching, onExecutionUpdate]);

  useLayoutEffect(() => {
    if (!shouldObserve) return;
    const owner = {};
    ownerRef.current = owner;
    return () => {
      if (ownerRef.current === owner) ownerRef.current = null;
      readRef.current?.controller.abort();
      readRef.current = null;
      operationRef.current?.controller.abort();
      operationRef.current = null;
      if (browseRef.current) browseRef.current.cancelled = true;
      browseRef.current = null;
    };
  }, [shouldObserve]);

  const refreshStatus = async () => {
    const owner = ownerRef.current;
    if (!owner) return;
    readRef.current?.controller.abort();
    const request = { controller: new AbortController() };
    readRef.current = request;
    setIsRefreshing(true);
    const startedAtVersion = eventVersionRef.current;
    try {
      const statusOnly = stopReadyPendingRef.current ||
        (stopConfirmedRef.current && isConfirmedStopped(snapshot?.status));
      const next = statusOnly
        ? { status: await getWebCommanderStatus(request.controller.signal), currentStates: [], stateIds: [], transitions: [], checkedAt: Date.now() }
        : await getWebCommanderSnapshot(request.controller.signal);
      if (ownerRef.current !== owner || readRef.current !== request) return;
      setSnapshot((current) => {
        if (stopConfirmedRef.current && ["RUNNING", "PAUSED", "LOADING"].includes(next.status) && !runClosedRef.current) return current;
        // Preserve newer live-event state, but never retain an obsolete
        // or missing control baseline just because events arrived during
        // the HTTP request (common immediately after reconnecting).
        if (!shouldReplaceControlStatusBaseline(startedAtVersion, eventVersionRef.current, current)) return current;
        return { ...next,
          currentStates: statusOnly && !isConfirmedStopped(next.status) ? (current?.currentStates || []) : next.currentStates,
          statusStale: false,
        };
      });
      setStatusError("");
      setHttpConnected(true);
      if (isConfirmedStopped(next.status)) confirmStopped();
      const retryStoppedStatus = stopReadyPendingRef.current && ["RUNNING", "PAUSED", "LOADING"].includes(next.status);
      stopReadyPendingRef.current = retryStoppedStatus;
      setStatusRecoveryPending(retryStoppedStatus || shouldRetryControlStatusSnapshot(next) ||
        (stopConfirmedRef.current && isConfirmedStopped(next.status) && Boolean(loadedWorkflowRef.current) && !runClosedRef.current));
      if (followingRef.current && ["RUNNING", "PAUSED"].includes(next.status)) observedRunningRef.current = true;
      else if (followingRef.current && observedRunningRef.current) {
        followingRef.current = false;
        observedRunningRef.current = false;
        setIsFollowing(false);
      }
      onExecutionUpdate?.({
        workflow: runClosedRef.current ? null : loadedWorkflowRef.current,
        snapshot: next,
        following: followingRef.current,
        followCamera: followCameraRef.current,
        ...displayOptionsRef.current,
        event: eventRef.current,
      });
      eventRef.current = null;
    } catch (reason) {
      if (ownerRef.current !== owner || readRef.current !== request || request.controller.signal.aborted) return;
      let status;
      try {
        status = await getWebCommanderStatus(request.controller.signal);
      } catch {
        // A stale status must not enable controls when the status endpoint also fails.
      }
      if (ownerRef.current !== owner || readRef.current !== request || request.controller.signal.aborted) return;
      onExecutionUpdate?.({
        workflow: runClosedRef.current ? null : loadedWorkflowRef.current,
        snapshot: null,
        following: false,
        followCamera: followCameraRef.current,
        ...displayOptionsRef.current,
      });
      if (status) {
        setHttpConnected(true);
        if (isConfirmedStopped(status)) confirmStopped();
        setSnapshot({
          status,
          currentStates: [],
          stateIds: [],
          transitions: [],
          checkedAt: Date.now(),
          detailsUnavailable: true,
          statusStale: false,
        });
        setStatusError(
          `Engine status is available, but state/transition details could not be read. ${String(reason?.message || reason)}`,
        );
        setStatusRecoveryPending(true);
      } else {
        setHttpConnected(false);
        setSnapshot((previous) => (previous ? { ...previous, statusStale: true } : null));
        setStatusError(
          `Could not get engine status. ${String(reason?.message || reason)} Check that WebCommander is running on localhost:8080.`,
        );
        setStatusRecoveryPending(true);
      }
    } finally {
      if (readRef.current === request) {
        readRef.current = null;
        if (ownerRef.current === owner) setIsRefreshing(false);
      }
    }
  };

  // Snapshot is an initial/resync baseline only. No 500ms polling during execution.
  useEffect(() => {
    if (shouldObserve) void refreshStatus();
    // A newly opened session needs one baseline; live values arrive over WebSocket.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldObserve]);

  // Recheck lightweight status promptly after confirmed STOPPED; Java can
  // return to INITIALIZED asynchronously. No arbitrary cooldown or full
  // state/transition snapshot is necessary to detect Start readiness.
  useEffect(() => {
    if (!shouldObserve || !statusRecoveryPending) return undefined;
    const afterStop = stopConfirmedRef.current && isConfirmedStopped(snapshot?.status);
    const timer = setInterval(() => {
      if (afterStop && Date.now() - stoppedAtRef.current > 8000) {
        // Do not poll indefinitely if the engine remains STOPPED. The manual
        // Reconnect control still permits another explicit status refresh.
        setStatusRecoveryPending(false);
        return;
      }
      if (!readRef.current && !operationRef.current) void refreshStatus();
    }, afterStop ? 400 : 2000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldObserve, statusRecoveryPending, snapshot?.status]);

  const {
    connection: eventConnection,
    diagnostic: eventSocketDiagnostic,
    reconnectNow,
  } = useBonsaiRuntimeSocket({
    // Listen even when the floating Run panel is closed: external runs
    // must still reach the timeline and follow-focus projection.
    enabled: true,
    onEvent: (message) => {
      // Never reattach a late started/state event to a Run session that the
      // user explicitly ended. In particular, it must not reopen Assignments.
      if (runClosedRef.current && (message.type !== "status" || !isOpen)) return;
      const payload = runtimePayload(message);
      const stopNotification = message.type === "stopped" ||
        (message.type === "status" && isConfirmedStopped(payload.value));
      if (stopNotification && (startIssuedRef.current ||
        isStaleRunStopEvent(message, acceptedStartSequenceRef.current))) {
        // Ignore late stop records from the previous run; a fresh HTTP
        // readiness check, not a timer, determines when another Start is safe.
        return;
      }
      eventVersionRef.current += 1;
      const emittedEvent = emittedRuntimeEventName(message);
      let explicitParallelCancelledStates = [];
      if (acceptedRunRef.current && message.type === "state_entered" && payload.state) {
        observedRuntimeStatesRef.current.add(String(payload.state));
        exitedRuntimeStatesRef.current.delete(String(payload.state));
        hasObservedRuntimeStatesRef.current = true;
      } else if (acceptedRunRef.current && message.type === "state_exited" && payload.state) {
        observedRuntimeStatesRef.current.delete(String(payload.state));
        exitedRuntimeStatesRef.current.add(String(payload.state));
        hasObservedRuntimeStatesRef.current = true;
        const exitedContainerKeys = runtimeParallelKeysForContainerExit?.(String(payload.state)) || [];
        if (exitedContainerKeys.length) {
          explicitParallelCancelledStates = [...new Set([
            ...observedRuntimeStatesRef.current,
            ...(snapshot?.currentStates || []),
            ...pendingSkillEventsRef.current.flatMap((entry) => [entry.sourceState, ...(entry.possibleSourceStates || [])]).filter(Boolean),
          ])].filter((state) => (runtimeParallelKeysForPendingState?.(state, "", []) || [])
            .some((key) => exitedContainerKeys.includes(key)));
          const cancelled = new Set(explicitParallelCancelledStates);
          for (const state of cancelled) {
            observedRuntimeStatesRef.current.delete(state);
            exitedRuntimeStatesRef.current.add(state);
          }
          setLastSentEvent("");
          if (cancelled.size) setSnapshot((current) => current ? {
            ...current,
            currentStates: (current.currentStates || []).filter((state) => !cancelled.has(state)),
          } : current);
        }
        const remaining = prunePendingManualEventsForParallelExit(
          prunePendingManualEventsForStateExit(
            pendingSkillEventsRef.current, String(payload.state), [...observedRuntimeStatesRef.current],
          ), exitedContainerKeys, runtimeParallelKeysForPendingState,
        );
        if (remaining.length !== pendingSkillEventsRef.current.length) {
          traceManualEvents("state-exit-pruned", {
            state: payload.state, exitedContainerKeys,
            removed: pendingSkillEventsRef.current.filter((entry) => !remaining.includes(entry)),
          });
          replacePendingSkillEvents(remaining);
        } else if (pendingSkillEventsRef.current.length) {
          traceManualEvents("state-exit-no-ready-match", {
            state: payload.state, exitedContainerKeys, pending: pendingSkillEventsRef.current,
          });
        }
      }
      if (["started", "state_entered", "send", "send_event", "event_sent", "event_send",
        "send_dispatched", "scxml_send", "state_exited", "transition"].includes(message.type) || emittedEvent) {
        traceManualEvents("runtime-frame", {
          sequence: message.sequence, type: message.type, state: payload.state || "",
          source: payload.source || payload.sourceState || "", target: payload.target || "",
          event: emittedEvent || payload.event || "", acceptedRun: acceptedRunRef.current,
          manualSelected: manualModeRef.current, automaticSelected: !manualModeRef.current,
          observedStates: [...observedRuntimeStatesRef.current],
          knownExitedStates: [...exitedRuntimeStatesRef.current].slice(-20),
          pendingReady: pendingSkillEventsRef.current.map((item) => ({ name: item.name, sourceState: item.sourceState })),
        });
      }
      // A real transition leaving a Parallel cancels the OTHER lanes too.
      // Handle it directly from the recorded event: a subsequent state entry
      // may arrive in the same React batch and hide a transient exit frame.
      const parallelExit = message.type === "transition" && acceptedRunRef.current
        ? classifyRuntimeParallelExit?.(payload, [
            ...(hasObservedRuntimeStatesRef.current
              ? [...observedRuntimeStatesRef.current]
              : [...(snapshot?.currentStates || []), ...runtimeParallelViews.flatMap((view) => view.lanes.flatMap((lane) => lane.states || []))]),
            ...pendingSkillEventsRef.current.flatMap((entry) => [entry.sourceState, ...(entry.possibleSourceStates || [])]).filter(Boolean),
          ])
        : null;
      if (message.type === "transition" && pendingSkillEventsRef.current.length) {
        traceManualEvents("transition-classification", {
          sequence: message.sequence, source: payload.source, target: payload.target,
          exitedParallelKeys: parallelExit?.exitedParallelKeys || [],
          pending: pendingSkillEventsRef.current,
        });
      }
      if (parallelExit?.exitedParallelKeys?.length) {
        for (const state of parallelExit.cancelledStates) {
          observedRuntimeStatesRef.current.delete(state);
          exitedRuntimeStatesRef.current.add(state);
        }
        const remaining = prunePendingManualEventsForParallelExit(
          pendingSkillEventsRef.current, parallelExit.exitedParallelKeys,
          runtimeParallelKeysForPendingState,
        );
        if (remaining.length !== pendingSkillEventsRef.current.length) {
          traceManualEvents("parallel-exit-pruned", {
            keys: parallelExit.exitedParallelKeys,
            removed: pendingSkillEventsRef.current.filter((entry) => !remaining.includes(entry)),
          });
          replacePendingSkillEvents(remaining);
        }
        // A prior sent-event marker is no longer relevant to this exited
        // invocation. Preserve unrelated pending events from other scopes.
        setLastSentEvent("");
        eventRef.current = null;
        if (parallelExit.cancelledStates.length) {
          const cancelled = new Set(parallelExit.cancelledStates);
          setSnapshot((current) => current ? {
            ...current,
            currentStates: (current.currentStates || []).filter((state) => !cancelled.has(state)),
          } : current);
        }
      }
      if (emittedEvent && manualModeRef.current && acceptedRunRef.current) {
        // Keep all distinct outstanding skill completion events. The event
        // bus may publish concurrent sends from separate Parallel lanes.
        // Once this run has observed state-entered/state-exited events, avoid
        // the stale React snapshot. A cancelled lane may still be present in
        // that snapshot until the next React commit.
        const observed = hasObservedRuntimeStatesRef.current
          ? [...observedRuntimeStatesRef.current]
          : [...new Set([
              ...(snapshot?.currentStates || []),
              ...(runtimeTimeline?.watching === false ? [] : runtimeParallelViews.flatMap((view) => view.lanes.flatMap((lane) => lane.states || []))),
            ])];
        const sourceState = emittingRuntimeState(message, observed) || "";
        const possibleSourceStates = possibleRuntimeSourcesForSkillEvent(emittedEvent, observed);
        const parallelKeys = runtimeParallelKeysForPendingState?.(sourceState, emittedEvent, observed) || [];
        const entries = pendingSkillEventsRef.current;
        // Only a recorded exit (or confirmed Parallel cancellation) proves
        // this emitter is gone. A missing entry is NOT an exit: events can be
        // dropped by the transport or arrive during reconnection.
        const explicitlyExitedSource = String(payload.sourceState || payload.state || "");
        if (explicitlyExitedSource && exitedRuntimeStatesRef.current.has(explicitlyExitedSource)) {
          traceManualEvents("send-ignored-exited-source", { event: emittedEvent, sourceState: explicitlyExitedSource });
        } else if (!entries.some((entry) => entry.name === emittedEvent && entry.sourceState === sourceState)) {
          const pending = { name: emittedEvent, sourceState, parallelKeys, possibleSourceStates };
          traceManualEvents("send-ready", {
            sequence: message.sequence, pending, observed,
            unresolved: !sourceState && !parallelKeys.length && !possibleSourceStates.length,
          });
          replacePendingSkillEvents([...entries, pending]);
        }
        // A newly emitted event does not overwrite an active typed filter.
      }
      // Status notifications are not a user-requested Load. A nested SCXML
      // may initialize while its parent remains active, and even an unexpected
      // LOADING notification must not erase recorded snapshots. Explicit Load
      // and Start perform their own reset in runAction below.
      if (message.type === "status" && payload.value === "LOADING" && acceptedRunRef.current) return;
      if (message.type === "started") {
        if (!acceptedRunRef.current && !startIssuedRef.current) return;
        // An already accepted run owns the stream. Another `started` can be
        // emitted for a nested SCXML: never treat it as a new top-level run,
        // even when its initial state happens to have the same name.
        if (acceptedRunRef.current) return;
        const currentWorkflow = loadedWorkflowRef.current || getTabSnapshot?.() || workflowTab;
        if (!matchesLoadedInitial(currentWorkflow, payload.initial)) {
          // A non-matching, unsolicited run must not erase historical data.
          const expected = initialWorkflowStateIds(currentWorkflow);
          setRuntimeNotice(`Ignored run: backend started at ${String(payload.initial || "(missing)")}.
                        Loaded workflow initial: ${expected.join(" / ") || "not available"}.`);
          acceptedRunRef.current = false;
          followingRef.current = false;
          setIsFollowing(false);
          setSnapshot((current) => ({ ...current, status: "RUNNING", currentStates: [], checkedAt: Date.now() }));
          return;
        }
        acceptedRunRef.current = true;
        acceptedStartSequenceRef.current = Number.isFinite(Number(message.sequence))
          ? Number(message.sequence) : null;
        startIssuedRef.current = false;
        stopConfirmedRef.current = false;
        setRuntimeNotice("");
        if (!loadedWorkflowRef.current) {
          const tabsSnapshot = getTabsSnapshot?.() || [currentWorkflow];
          loadedWorkflowRef.current = currentWorkflow;
          setLoadedWorkflow(currentWorkflow);
          onExecutionUpdate?.({
            workflow: currentWorkflow,
            tabsSnapshot,
            following: true,
            action: "load",
            ...displayOptionsRef.current,
          });
        }
        followingRef.current = true;
        setIsFollowing(true);
        onRuntimeStarted?.();
        setSnapshot((current) => ({
          ...current,
          status: "RUNNING",
          statusStale: false,
          currentStates: [],
          transitions: [],
          checkedAt: Date.now(),
        }));
      }
      if (message.type === "status") {
        if (stopConfirmedRef.current && ["RUNNING", "PAUSED", "LOADING"].includes(payload.value) && !acceptedRunRef.current && !runClosedRef.current) return;
        if (acceptedRunRef.current && ["RUNNING", "PAUSED"].includes(payload.value)) observedRunningRef.current = true;
        const reportedStatus = String(payload.value || "UNKNOWN");
        setSnapshot((current) => ({
          ...current,
          status: reportedStatus,
          statusStale: false,
          currentStates: current?.currentStates || [],
          checkedAt: Date.now(),
        }));
        setStatusRecoveryPending(reportedStatus === "LOADING" ||
          (stopConfirmedRef.current && isConfirmedStopped(reportedStatus) && Boolean(loadedWorkflowRef.current) && !runClosedRef.current));
      } else if (acceptedRunRef.current && (message.type === "state_entered" || message.type === "state_exited")) {
        setSnapshot((current) => {
          const states = new Set(current?.currentStates || []);
          if (message.type === "state_entered") states.add(payload.state);
          else states.delete(payload.state);
          return {
            ...current,
            status: current?.status || "RUNNING",
            currentStates: [...states],
            checkedAt: Date.now(),
          };
        });
      } else if (message.type === "stopped" || message.type === "completed") {
        if (acceptedRunRef.current && message.type === "stopped") {
          setSnapshot((current) => ({ ...current, status: "STOPPED", currentStates: [], checkedAt: Date.now(), statusStale: false }));
        }
        // A completion outcome may precede Stop and is not proof that all
        // parallel skills have exited. Keep currentStates until actual exits
        // or a confirmed STOPPED status.
      }
      // Initial attachment to an in-progress run is deliberately ignored.
      // After reconnecting, a previously observed run remains accepted.
      if (acceptedRunRef.current) {
        // Keep manual-mode context with this event so the timeline can stop
        // only the emitting skill's ring without changing SCXML active states.
        // The timeline uses this proven cancellation to clear cancelled
        // siblings' ready/running decoration without waiting for a possibly
        // delayed series of state_exited notifications.
        const cancelledParallelStates = [
          ...(parallelExit?.cancelledStates || []), ...explicitParallelCancelledStates,
        ];
        const eventForTimeline = cancelledParallelStates.length
          ? { ...message, cancelledParallelStates }
          : message;
        onRuntimeEvent?.(emittedEvent
          ? { ...eventForTimeline, manualMode: manualModeRef.current }
          : eventForTimeline);
      } else if (stopConfirmedRef.current && message.type === "stopped" && !runClosedRef.current) {
        // Upgrade a status-derived stop snapshot when the real event arrives.
        onRuntimeEvent?.(message);
      } else if (stopConfirmedRef.current && !runClosedRef.current && message.type !== "status") {
        // The reducer admits provably older messages to history only; never
        // reactivate the canvas from a buffered post-stop event.
        onRuntimeEvent?.({ ...message, historicalOnly: true });
      }
      if (message.type === "stopped" || (message.type === "status" && isConfirmedStopped(payload.value))) {
        // The runtime event has already been delivered to the reducer. Do not
        // synthesize a duplicate Stop for a WebSocket status confirmation.
        confirmStopped(message);
      }
    },
    onGap: (reason) => {
      if (acceptedRunRef.current) {
        onRuntimeGap?.();
        setSnapshot((current) => ({ ...current, statusStale: true }));
      }
      setStatusError(reason);
      setStatusRecoveryPending(true);
    },
    onConnectionLost: () => {
      setStatusRecoveryPending(true);
      if (acceptedRunRef.current) {
        onRuntimeGap?.();
        setSnapshot((current) => ({ ...current, statusStale: true }));
      }
    },
    onRestart: () => {
      // A sequence regression may indicate a backend restart, but the event
      // stream has no replay API. Keep the existing snapshots for inspection
      // and mark the gap instead of silently erasing the whole history.
      onRuntimeGap?.();
      acceptedRunRef.current = false;
      followingRef.current = false;
      setIsFollowing(false);
      // A new engine session invalidates any post-failure readiness check.
      setFailedLoadInitialized(false);
      setSnapshot((current) => current ? { ...current, statusStale: true } : current);
      setStatusRecoveryPending(true);
      setRuntimeNotice("SCXML event sequence restarted; previous snapshots are retained, but the history may be incomplete.");
    },
    onConnectionIssue: (reason) => setStatusError(reason),
  });

  useEffect(() => {
    const previousConnection = previousEventConnectionRef.current;
    previousEventConnectionRef.current = eventConnection;
    if (eventConnection !== "connected") return;
    // Clear status error when WebSocket reconnects.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setStatusError("");
    if (runtimeConnectionNeedsStatusRefresh(previousConnection, eventConnection)) {
      // The WebSocket can reconnect without changing shouldObserve, so
      // the initial-only status effect above would otherwise never run.
      setStatusRecoveryPending(true);
      if (shouldObserve) void refreshStatus();
    }
    // Reconnect resynchronizes control status, not the historical event stream.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventConnection, shouldObserve]);

  // The loaded workflow is the engine's run identity, not the currently
  // selected editor tab. Opening a sub-SM (or another editor document) while
  // running must not detach the WebSocket listener from that run.

  const close = () => {
    const inFlight = operationRef.current;
    const requiresStop = Boolean(
      (inFlight && inFlight.action !== "stop") ||
      acceptedRunRef.current || followingRef.current || observedRunningRef.current ||
      ["RUNNING", "PAUSED", "LOADING"].includes(snapshot?.status)
    );
    runClosedRef.current = true;
    startIssuedRef.current = false;
    stopAfterOperationRef.current = Boolean(requiresStop && inFlight && inFlight.action !== "stop");
    if (requiresStop) {
      stopRequestAtRef.current = Date.now();
      stopFailureNotifiedRef.current = false;
      setStopPending(true);
    }
    acceptedRunRef.current = false;
    followingRef.current = false;
    observedRunningRef.current = false;
    terminalStopRequestedRef.current = false;
    eventRef.current = null;
    setIsFollowing(false);
    setTerminalStopPending(false);
    setQueuedLoad(false);
    observedRuntimeStatesRef.current.clear();
    exitedRuntimeStatesRef.current.clear();
    hasObservedRuntimeStatesRef.current = false;
    replacePendingSkillEvents([]);
    setOptionsOpen(false);
    setDiagnosticsPopupOpen(false);
    setEventMenuOpen(false);
    if (browseRef.current) browseRef.current.cancelled = true;
    // File-picker cancellation must not block the Stop command: execute()
    // intentionally rejects commands while browseRef still exists.
    browseRef.current = null;
    setIsBrowsing(false);
    // Let any in-flight Start/Load reach its terminal acknowledgement before
    // stopping: aborting a client request does NOT cancel an engine command
    // already in progress, and a raced Start could otherwise beat Stop.
    // Its finally block queues Stop. Late events and UI updates are ignored.
    // Send Stop before hiding the window so the runtime owner remains alive.
    // No await: window/panel/highlight cleanup is immediate even if HTTP stalls.
    if (requiresStop && !inFlight) void execute("stop");
    if (panelRef.current?.contains(document.activeElement) && openerRef.current?.isConnected) {
      openerRef.current.focus();
    }
    onClose();
  };

  const chooseConfiguration = async () => {
    if (operationRef.current || browseRef.current) return;
    const owner = ownerRef.current;
    const request = { cancelled: false };
    browseRef.current = request;
    setIsBrowsing(true);
    try {
      const path = await openFile("Choose Bonsai configuration");
      if (ownerRef.current !== owner || request.cancelled || !path) return;
      updateConfiguration(path);
      setError("");
    } catch (reason) {
      if (ownerRef.current === owner && !request.cancelled) {
        setError(
          `Could not choose configuration. ${String(reason?.message || reason)} Enter a path or try Browse again.`,
        );
      }
    } finally {
      if (browseRef.current === request) {
        browseRef.current = null;
        setIsBrowsing(false);
      }
    }
  };
  // The live engine's active state is authoritative, even with auto events off.
  // Never offer exit tokens from a manually scrubbed historical snapshot.
  const currentStates = snapshot?.currentStates || [];
  const manualMode = !automaticEnabled;
  const liveParallelViews = runtimeTimeline?.watching === false ? []
    : runtimeParallelViews.filter((view) => !view.exiting && !runtimeExitedParallelKeys.includes(view.key));
  const allActiveStates = [...new Set([
    ...currentStates,
    ...liveParallelViews.flatMap((view) => view.lanes.flatMap((lane) => lane.states || [])),
  ])];
  const configuredManualEvents = getManualRuntimeEvents(loadedWorkflow, allActiveStates);
  const observedReady = manualMode ? pendingSkillEvents : [];
  const readyEventNames = new Set(observedReady.map((entry) => entry.name));
  const manualEvents = [...configuredManualEvents];
  // The engine's observed send is authoritative even when it came from a
  // sourced sub-SM not represented in the root workflow's event definitions.
  for (const entry of observedReady) {
    if (!manualEvents.some((item) => item.value === entry.name)) {
      manualEvents.push({ value: entry.name, label: entry.name });
    }
  }
  // Timeline events never select a lane. Only clicking a compact lane row
  // changes parallelFocus; history seeking preserves that explicit choice.
  const selectedLane = liveParallelViews.flatMap((view) => view.lanes)
    .find((lane) => lane.id === parallelFocus?.laneId);
  const seekHistorySnapshot = (index) => {
    onRuntimeSeek?.(index);
  };
  const historyLaneIndices = parallelFocus
    ? runtimeLaneTimelineIndices.get(`${parallelFocus.parallelKey}:${parallelFocus.laneId}`) || []
    : null;
  const historyIndex = runtimeTimeline?.index ?? -1;
  const previousHistoryIndex = historyLaneIndices
    ? [...historyLaneIndices].reverse().find((index) => index < historyIndex)
    : historyIndex - 1;
  const nextHistoryIndex = historyLaneIndices
    ? historyLaneIndices.find((index) => index > historyIndex)
    : historyIndex + 1;
  const canGoPrevious = previousHistoryIndex != null && previousHistoryIndex >= 0;
  const canGoNext = nextHistoryIndex != null && nextHistoryIndex < (runtimeTimeline?.frames?.length || 0);
  const selectedLaneStates = new Set(selectedLane?.states || []);
  const laneReady = observedReady.find((entry) => entry.sourceState && selectedLaneStates.has(entry.sourceState));
  const laneConfiguredEvents = getManualRuntimeEvents(loadedWorkflow, [...selectedLaneStates]);
  const readyDefault = laneReady?.name || observedReady[0]?.name || "";
  const defaultManualEvent = readyDefault || laneConfiguredEvents[0]?.value || manualEvents[0]?.value || "";
  // Ready events appear as the input's actual value, not only as a placeholder.
  // Never overwrite a user-entered filter or explicit dropdown selection.
  const { displayValue: displayedEventName, selectedEventName } = resolveManualEventInput(
    eventName, eventManuallyEditedRef.current, manualMode ? readyDefault : "", defaultManualEvent,
  );
  const eventFieldReady = manualMode && readyEventNames.has(selectedEventName);
  const orderedManualEvents = [...manualEvents].sort((a, b) => {
    const rank = (item) => item.value === defaultManualEvent ? 0 : readyEventNames.has(item.value) ? 1 : 2;
    return rank(a) - rank(b);
  });
  const filteredManualEvents = orderedManualEvents.filter((entry) =>
    entry.value.toLowerCase().includes(eventName.trim().toLowerCase()),
  );
  const noEventChoices = manualMode && acceptedRunRef.current && !manualEvents.length;
  const noEventChoiceSignatureRef = useRef("");
  useEffect(() => {
    if (!noEventChoices || typeof window === "undefined" || window.BONSAI_MANUAL_DEBUG !== true) {
      noEventChoiceSignatureRef.current = "";
      return;
    }
    // A millisecond-long skill may enter, send, and exit between two paints.
    // Separate no observed SEND from a SEND that was pruned, and distinguish
    // these from missing event definitions for a sourced child SCXML.
    const signature = JSON.stringify({
      active: allActiveStates, ready: pendingSkillEvents.map((item) => item.name),
      snapshotStatus: snapshot?.status, tab: loadedWorkflow?.id,
    });
    if (signature === noEventChoiceSignatureRef.current) return;
    noEventChoiceSignatureRef.current = signature;
    const recentState = runtimeTimeline?.lastEvent?.state || "";
    const openTabs = getTabsSnapshot?.() || [];
    traceManualEvents("picker.no-event-choices", {
      status: snapshot?.status || "", activeStates: allActiveStates,
      loadedRootTab: loadedWorkflow?.id || "", rootSkillCount: (loadedWorkflow?.nodes || [])
        .filter((node) => node.type === "custom" || node.type === "submachine").length,
      openTabs: openTabs.map((tab) => ({
        id: tab.id,
        recentStateSuggestions: getManualRuntimeEvents(tab, recentState ? [recentState] : [])
          .map((option) => option.value),
      })),
      readyEvents: pendingSkillEvents.map((item) => item.name),
      lastSentEvent, lastRecordedEvent: runtimeTimeline?.lastEvent?.type || "",
      lastRecordedState: recentState,
    });
  // Only the signature of meaningful picker input should produce diagnostics.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noEventChoices, allActiveStates.join("\0"), pendingSkillEvents, snapshot?.status, loadedWorkflow?.id]);

  const execute = async (action, enabled) => {
    if (operationRef.current || browseRef.current || !ownerRef.current) {
      if (action === "load" && operationRef.current && ownerRef.current) {
        // Coalesce repeated clicks while the existing request finishes.
        setQueuedLoad(true);
      } else if (action === "load" && browseRef.current) {
        setError("Finish choosing the configuration before loading.");
      }
      return;
    }
    if (action === "load" && httpConnected !== true) {
      setError("Connect to WebCommander before loading.");
      return;
    }
    if (replayActive && (action === "load" || action === "start")) {
      setError("Close the offline Replay before loading or starting a live state machine.");
      return;
    }
    if (action === "load" && ["RUNNING", "PAUSED"].includes(snapshot?.status)) {
      setError("Stop the running state machine before loading another configuration.");
      return;
    }
    if (action === "start" && (
      !(loadSucceeded === true || (loadSucceeded === false && failedLoadInitialized)) ||
      snapshot?.statusStale || !isRuntimeInitializedForStart(snapshot?.status)
    )) {
      setError("An initialized engine and a current Load are required before starting.");
      return;
    }
    if (["load", "start", "resume"].includes(action)) runClosedRef.current = false;
    if (action === "stop") {
      stopRequestAtRef.current = Date.now();
      stopFailureNotifiedRef.current = false;
      setStopPending(true);
      stopReadyPendingRef.current = true;
    }
    // Stop is a request, not confirmation. Keep consuming and presenting all
    // lane events until the engine actually reports STOPPED.
    const owner = ownerRef.current;
    const operation = { action, controller: new AbortController() };
    operationRef.current = operation;
    readRef.current?.controller.abort();
    readRef.current = null;
    setIsRefreshing(false);
    setBusyAction(action);
    setEventMenuOpen(false);
    setError("");
    let sent = false;
    try {
      if (action === "load") {
        terminalStopRequestedRef.current = false;
        setTerminalStopPending(false);
        stopReadyPendingRef.current = false;
        stopConfirmedRef.current = false;
        const pathToConfig = configuration.trim();
        if (!pathToConfig) throw new Error("Choose a Bonsai configuration first.");
        const identity = getActiveDocumentIdentity();
        const workflow = getTabSnapshot();
        if (!workflow) throw new Error("Open a state machine first.");
        const conflictingName = findDuplicateSubmachineStateName(workflow.nodes || []);
        if (conflictingName) {
          throw new Error(
            `Duplicate SCXML state name "${conflictingName}". Rename one sub-state machine before loading. Nothing was sent to the engine; Load remains available.`,
          );
        }
        const tabsSnapshot = getTabsSnapshot?.() ?? [workflow];
        if (getActiveDocumentIdentity() !== identity) {
          throw new Error("The open workflow changed before loading. Nothing was sent to the engine.");
        }
        if (ownerRef.current !== owner) return;
        const includeMapping = Object.fromEntries(
          behaviorDirectories
            .filter((directory) => directory.key?.trim() && directory.path?.trim())
            .map((directory) => [directory.key.trim(), (directory.resolvedPath || directory.path).trim()]),
        );
        onLogLoadRequested?.();
        sent = true;
        followingRef.current = false;
        observedRunningRef.current = false;
        eventRef.current = null;
        loadedWorkflowRef.current = null;
        setLoadedWorkflow(null);
        setIsFollowing(false);
        setLoadMessages([]);
        setLoadSucceeded(null);
        setFailedLoadInitialized(false);
        setDiagnosticsPopupOpen(false);
        setTimelineExpanded(false);
        setParallelFocus(null);
        setCollapsedParallels(new Set());
        displayOptionsRef.current.parallelFocus = null;
        setAutomaticEnabled(true);
        manualModeRef.current = false;
        eventManuallyEditedRef.current = false;
        setEventName("");
        setLastSentEvent("");
        observedRuntimeStatesRef.current.clear();
        exitedRuntimeStatesRef.current.clear();
        hasObservedRuntimeStatesRef.current = false;
        replacePendingSkillEvents([]);
        setSnapshot(null);
        setStatusError("");
        acceptedRunRef.current = false;
        startIssuedRef.current = false;
        onRuntimeReset?.();
        onExecutionUpdate?.({
          workflow: null,
          snapshot: null,
          following: false,
          followCamera: followCameraRef.current,
          ...displayOptionsRef.current,
        });
        const result = await loadWebCommander(
          { pathToConfig, pathToTask: workflow.filePath || "", includeMapping, forceConfigure },
          operation.controller.signal,
          workflow,
        );
        if (ownerRef.current !== owner || runClosedRef.current) return;
        // Even a failed configuration response proves the HTTP service responded.
        setHttpConnected(true);
        // Loading a workflow always restores the default: automatic events ON.
        // Apply it to the engine as well as to the toggle (no stale previous run state).
        if (result.success) {
          await requestWebCommander("stop_events", {
            method: "POST",
            body: "true",
            signal: operation.controller.signal,
          });
          if (ownerRef.current !== owner || runClosedRef.current) return;
        }
        // An unsuccessful HTTP load cannot establish workflow identity. Some
        // engine versions nevertheless remain INITIALIZED with recoverable
        // configuration diagnostics. Check status AFTER this response, and
        // allow an explicitly confirmed Start in that case only. The warning
        // must explain that INITIALIZED could still refer to an older load.
        let initializedAfterFailure = false;
        if (!result.success) {
          try {
            const freshStatus = await getWebCommanderStatus(operation.controller.signal);
            if (ownerRef.current !== owner || runClosedRef.current) return;
            initializedAfterFailure = isRuntimeInitializedForStart(freshStatus);
          } catch {
            // A failed/unavailable status check must not unlock Start.
          }
          if (ownerRef.current !== owner || operation.controller.signal.aborted || runClosedRef.current) return;
        }
        setFailedLoadInitialized(initializedAfterFailure);
        if (result.success || initializedAfterFailure) {
          const loaded = {
            ...workflow,
            generation: workflow.documentGeneration,
            configuration: pathToConfig,
            includeMapping,
          };
          loadedWorkflowRef.current = loaded;
          setLoadedWorkflow(loaded);
          if (result.success) onExecutionUpdate?.({
            workflow: loaded,
            tabsSnapshot,
            snapshot: null,
            following: false,
            followCamera: followCameraRef.current,
            ...displayOptionsRef.current,
            action: "load",
          });
        }
        // Loading Results are sourced exclusively from the HTTP load response.
        setLoadMessages(result.messages);
        setLoadSucceeded(result.success);
        const severity = classifyWebCommanderMessages(result.messages);
        // The HTTP success flag is separate from diagnostic severity. A
        // negative acknowledgement with only informational messages must not
        // pop up a fake errors dialog; actual diagnostics remain accessible.
        if (severity.warnings.length || severity.errors.length) setDiagnosticsPopupOpen(true);
      } else {
        if (action === "start") {
          const current = getTabSnapshot();
          if (
            !loadedWorkflow ||
            current?.id !== loadedWorkflow.id ||
            current.documentGeneration !== loadedWorkflow.generation ||
            current.fingerprint !== loadedWorkflow.fingerprint
          ) {
            throw new Error("Load the current version of the open state machine before starting it.");
          }
        }
        // stop_events forwards its Boolean directly to enableAutomaticEvents.
        const body =
          action === "fire_event" ? selectedEventName : action === "stop_events" ? JSON.stringify(enabled) : undefined;
        if (action === "fire_event" && !body) throw new Error("Enter a transition event first.");
        // Capture the Ready occurrences before awaiting HTTP. An old skill and
        // its successor can emit the same global SCXML event while this request
        // is in flight; a later acknowledgement must not consume the new one.
        const dispatchedReady = action === "fire_event"
          ? pendingSkillEventsRef.current.filter((entry) => entry.name === body)
          : [];
        if (action === "start") {
          // A new run starts with whole-Parallel focus, not an old lane lock.
          setParallelFocus(null);
          displayOptionsRef.current.parallelFocus = null;
          stopReadyPendingRef.current = false;
          stopConfirmedRef.current = false;
          acceptedStartSequenceRef.current = null;
          setTimelineExpanded(false);
          setLastSentEvent("");
          observedRuntimeStatesRef.current.clear();
          exitedRuntimeStatesRef.current.clear();
          hasObservedRuntimeStatesRef.current = false;
          replacePendingSkillEvents([]);
          terminalStopRequestedRef.current = false;
          setTerminalStopPending(false);
          onRuntimeReset?.();
          // Complete the all-slot baseline before the engine can enter its
          // initial state. Missing Memory WebSupport does not block Start.
          await onBeforeRuntimeStart?.();
          if (ownerRef.current !== owner || operation.controller.signal.aborted || runClosedRef.current) return;
          // A successful Load resets the engine's default to automatic ON,
          // while WebCommander/Java may reset controls at initialization.
          // Reassert the explicitly selected mode immediately BEFORE Start,
          // including when Load succeeded only with an initialized status.
          // Do not begin executing if the requested mode cannot be applied.
          traceManualEvents("start.apply-event-mode", { manualSelected: manualModeRef.current });
          await requestWebCommander("stop_events", {
            method: "POST",
            body: JSON.stringify(!manualModeRef.current),
            signal: operation.controller.signal,
          });
          traceManualEvents("start.event-mode-acknowledged", { manualSelected: manualModeRef.current });
          if (ownerRef.current !== owner || operation.controller.signal.aborted || runClosedRef.current) return;
        }
        sent = true;
        if (action === "start") startIssuedRef.current = true;
        // Release every distinct *observed* pending skill event while
        // automatic forwarding is still off. A SCXML event name is global:
        // sending identical names twice may advance both lanes twice.
        if (action === "stop_events" && enabled) {
          const pendingNames = [...new Set(pendingSkillEventsRef.current.map((entry) => entry.name))];
          for (const pending of pendingNames) {
            const dispatched = pendingSkillEventsRef.current.filter((entry) => entry.name === pending);
            await requestWebCommander("fire_event", {
              method: "POST", body: pending, signal: operation.controller.signal,
            });
            if (ownerRef.current !== owner || operation.controller.signal.aborted) return;
            eventRef.current = { name: pending, sentAt: Date.now() };
            setLastSentEvent(pending);
            replacePendingSkillEvents(consumePendingManualEventsForDispatch(
              pendingSkillEventsRef.current, dispatched,
            ));
          }
        }
        const controlSentAt = performance.now();
        await requestWebCommander(action, { method: "POST", body, signal: operation.controller.signal });
        if (action === "start" || action === "stop_events") {
          traceManualEvents("control.acknowledged", {
            action, manualSelected: action === "stop_events" ? !enabled : manualModeRef.current,
          });
        }
        if (action === "stop" && performance.now() - controlSentAt > 1500) {
          console.info(`[Bonsai Runtime] Stop HTTP acknowledgement took ${Math.round(performance.now() - controlSentAt)} ms after the request was sent.`);
        }
        if (ownerRef.current !== owner || (runClosedRef.current && action !== "stop")) return;
        if (action === "stop_events") {
          manualModeRef.current = !enabled;
          setAutomaticEnabled(enabled);
          if (enabled) {
            replacePendingSkillEvents([]);
          }
        }
        // The engine may not publish a live status event while paused.
        // A successful control acknowledgment must still expose the
        // matching Resume/Pause action immediately; the HTTP snapshot
        // below reconciles this optimistic control status.
        if (action === "pause" || action === "resume") {
          const expected = action === "pause" ? "PAUSED" : "RUNNING";
          setSnapshot((current) => ({ ...current, status: expected, statusStale: false }));
        }
        if ((action === "start" || action === "resume") && loadedWorkflowRef.current) {
          followingRef.current = true;
          setIsFollowing(true);
          if (action === "start") onRuntimeStarted?.();
          onExecutionUpdate?.({
            workflow: loadedWorkflowRef.current,
            snapshot: null,
            following: true,
            followCamera: followCameraRef.current,
            ...displayOptionsRef.current,
            action,
          });
        }
        if (action === "fire_event") {
          eventRef.current = { name: body, sentAt: Date.now() };
          setLastSentEvent(body);
          const remaining = consumePendingManualEventsForDispatch(
            pendingSkillEventsRef.current, dispatchedReady,
          );
          traceManualEvents("manual-send-acknowledged", {
            event: body,
            dispatchedReady: dispatchedReady.map((entry) => ({ name: entry.name, sourceState: entry.sourceState })),
            remainingReady: remaining.map((entry) => ({ name: entry.name, sourceState: entry.sourceState })),
          });
          if (remaining !== pendingSkillEventsRef.current) replacePendingSkillEvents(remaining);
          eventManuallyEditedRef.current = false;
          setEventName("");
          setEventMenuOpen(false);
        }
        // Stop's HTTP acknowledgement is not an execution-end event. Do not
        // clear the workflow, following state, timeline or lane highlights.
      }
      if (ownerRef.current === owner) {
        if (action === "stop") {
          // Stop is already acknowledged. The states/all_states/transitions
          // requests do not affect readiness, and can be slow after shutdown.
          const status = await getWebCommanderStatus(operation.controller.signal);
          if (ownerRef.current === owner) {
            setSnapshot((current) => stopConfirmedRef.current && ["RUNNING", "PAUSED", "LOADING"].includes(status)
              ? current
              : { ...current, status,
                  currentStates: isConfirmedStopped(status) ? [] : (current?.currentStates || []),
                  checkedAt: Date.now(), statusStale: false });
            setHttpConnected(true);
            setStatusError("");
            if (isConfirmedStopped(status)) confirmStopped();
            const retryStoppedStatus = !stopConfirmedRef.current && !isConfirmedStopped(status);
            stopReadyPendingRef.current = retryStoppedStatus;
            setStopPending(retryStoppedStatus);
            setStatusRecoveryPending(retryStoppedStatus ||
              (stopConfirmedRef.current && isConfirmedStopped(status) && Boolean(loadedWorkflowRef.current) && !runClosedRef.current));
          }
        } else {
          await refreshStatus();
        }
      }
    } catch (reason) {
      if (ownerRef.current === owner && (!runClosedRef.current || action === "stop")) {
        const message = `${String(reason?.message || reason)}${sent ? " A request may have reached the engine. Refresh status before retrying." : ""}`;
        if (runClosedRef.current && action === "stop") {
          stopFailureNotifiedRef.current = true;
          console.error("[Bonsai Runtime] Stop on close could not be confirmed:", reason);
          onStopError?.(`Stop could not be confirmed. ${String(reason?.message || reason)} The engine may still be running.`);
        }
        setError(message);
        if (action === "load") {
          setLoadSucceeded(false);
          setFailedLoadInitialized(false);
          setLoadMessages([`Error: ${message}`]);
          setDiagnosticsPopupOpen(true);
        }
        if (action === "stop") {
          setStopPending(false);
          stopReadyPendingRef.current = false;
        }
        if (sent) {
          if (action === "stop") setStatusRecoveryPending(true);
          await refreshStatus();
        }
      }
    } finally {
      if (operationRef.current === operation) {
        operationRef.current = null;
        if (stopAfterOperationRef.current && action !== "stop") {
          stopAfterOperationRef.current = false;
          // The previous control request has settled, so Stop cannot race
          // behind a still-running Start or native Load command.
          void execute("stop");
        } else if (ownerRef.current === owner) {
          setBusyAction("");
        }
      }
    }
  };

  useEffect(() => {
    if (!queuedLoad || busyAction || operationRef.current) return;
    setQueuedLoad(false);
    if (httpConnected === true && !replayActive) void execute("load");
  }, [queuedLoad, busyAction, httpConnected, replayActive]);

  if (previouslyOpen !== isOpen) {
    setPreviouslyOpen(isOpen);
    setIsBrowsing(false);
    if (!isFollowing && !operationRef.current && !stopPending) {
      setIsRefreshing(false);
      setSnapshot(null);
    }
  }
  // A terminal event is published before the automatic stop request. Waiting
  // for any in-flight start/load request to settle avoids dropping the stop.
  useEffect(() => {
    if (!terminalStopRequestedRef.current || busyAction || !loadedWorkflowRef.current) return;
    if (!["RUNNING", "PAUSED"].includes(snapshot?.status)) return;
    terminalStopRequestedRef.current = false;
    // Reset pending stop when the engine is no longer running.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTerminalStopPending(false);
    void execute("stop");
    // execute is intentionally recreated with current request/status state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busyAction, snapshot?.status, terminalStopPending]);

  if (!isOpen) return null;
  const busy = Boolean(busyAction);
  const ready = snapshot && !snapshot.statusStale && !["UNKNOWN", "LOADING"].includes(snapshot.status);
  const canControl = !busy && !isBrowsing && ready;
  const loadedCurrent =
    loadedWorkflow &&
    workflowTab?.id === loadedWorkflow.id &&
    workflowTab.documentGeneration === loadedWorkflow.generation &&
    workflowFingerprint === loadedWorkflow.fingerprint &&
    configuration.trim() === loadedWorkflow.configuration;
  const availability = runtimeControlAvailability({
    status: snapshot?.status ?? null,
    statusStale: Boolean(snapshot?.statusStale),
    loadedCurrent: Boolean(loadedCurrent),
    configuration,
    busy,
    browsing: isBrowsing,
    eventConnection,
    refreshing: isRefreshing,
    loadSucceeded,
    failedLoadInitialized,
    replayActive,
    httpConnected,
  });
  const canLoad = availability.canLoad;
  const canStart = availability.canStart;
  const reconnectControls = () => {
    setRuntimeNotice("");
    setStatusRecoveryPending(true);
    reconnectNow();
    if (shouldObserve) void refreshStatus();
  };
  const diagnostics = classifyWebCommanderMessages(loadMessages);
  const totalIssues = diagnostics.warnings.length + diagnostics.errors.length;
  const totalMessages = totalIssues + diagnostics.diagnostics.length;
  const { label: baseStatusLabel, tone: baseStatusTone } = runtimeBadgeStatus({
    configuration,
    httpConnected,
    engineStatus: snapshot?.status,
    loadSucceeded,
    diagnosticCounts: { errors: diagnostics.errors.length, warnings: diagnostics.warnings.length },
    loading: busyAction === "load",
  });

  const statusLabel = stopPending && !isConfirmedStopped(snapshot?.status) ? "Stopping" : baseStatusLabel;
  const statusTone = stopPending && !isConfirmedStopped(snapshot?.status) ? "loading" : baseStatusTone;

  return createPortal(
    <>
      <section
        ref={panelRef}
        tabIndex={-1}
        role="region"
        aria-label="Run state machine"
        data-editor-shortcut-scope
        aria-busy={busy}
        className="runtime-commander-dialog nodrag nopan"
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape") {
            if (diagnosticsPopupOpen) setDiagnosticsPopupOpen(false);
            else if (optionsOpen) setOptionsOpen(false);
            else close();
          }
        }}
      >
        {optionsOpen &&
          createPortal(
            <div
              className="runtime-commander-drawer nodrag nopan"
              id={`${id}-options`}
              style={optionsPosition || undefined}
              data-editor-shortcut-scope
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === "Escape") setOptionsOpen(false);
              }}
            >
              <div className="runtime-commander-drawer-header">
                <strong>
                  <FiSettings aria-hidden="true" /> Run options
                </strong>
                <button
                  type="button"
                  className="runtime-commander-icon-button"
                  onClick={close}
                  title="Stop execution and close Run"
                  aria-label="Close Run window"
                >
                  <FiX />
                </button>
                <button
                  type="button"
                  className="runtime-commander-icon-button"
                  onClick={() => setOptionsOpen(false)}
                  aria-label="Close options"
                >
                  <FiX />
                </button>
              </div>
              <div className="runtime-commander-drawer-body">
                <section className="runtime-commander-section">
                  <label className="runtime-commander-field">
                    <span>Configuration file</span>
                    <div className="runtime-commander-path-row">
                      <TextInput
                        ref={configurationRef}
                        value={configuration}
                        spellCheck={false}
                        placeholder="/path/to/bonsai-config.xml"
                        disabled={busy}
                        onChange={(event) => {
                          if (browseRef.current) browseRef.current.cancelled = true;
                          updateConfiguration(event.target.value);
                        }}
                      />
                      {isTauri() && (
                        <Button leadingIcon={<FiFolder />} onClick={chooseConfiguration} disabled={busy || isBrowsing}>
                          Browse
                        </Button>
                      )}
                    </div>
                  </label>
                  <label className="runtime-commander-switch">
                    <input
                      type="checkbox"
                      checked={forceConfigure}
                      disabled={busy}
                      onChange={(event) => setForceConfigure(event.target.checked)}
                    />
                    <span>Force configuration reload</span>
                  </label>
                  {loadedWorkflow && !loadedCurrent && (
                    <InlineFeedback tone="warning">
                      The open workflow has changed. Load the current version before Start.
                    </InlineFeedback>
                  )}
                  {!["RUNNING", "PAUSED"].includes(snapshot?.status) ? null : (
                    <p className="runtime-commander-note">Stop execution before loading another workflow.</p>
                  )}
                </section>
                <section className="runtime-commander-section runtime-loading-results-section">
                  <button
                    type="button"
                    className="runtime-commander-results-toggle"
                    onClick={() => setDiagnosticsPopupOpen(true)}
                    title="Open the last loading results"
                  >
                    <span>Loading results</span>
                    {totalMessages > 0 && <span className="runtime-commander-count">{totalMessages}</span>}
                    <FiChevronRight aria-hidden="true" />
                  </button>
                </section>
                <section className="runtime-commander-section">
                  <h4>Live visualization</h4>
                  <div className="runtime-commander-choice" role="group" aria-label="Live navigation mode">
                    <button
                      type="button"
                      className={!followCamera ? "selected" : ""}
                      aria-pressed={!followCamera}
                      onClick={() => {
                        setFollowCamera(false);
                        followCameraRef.current = false;
                        publishOptions({});
                      }}
                    >
                      Highlight only
                    </button>
                    <button
                      type="button"
                      className={followCamera ? "selected" : ""}
                      aria-pressed={followCamera}
                      onClick={() => {
                        setFollowCamera(true);
                        followCameraRef.current = true;
                        publishOptions({});
                      }}
                    >
                      Follow focus
                    </button>
                  </div>
                  <div
                    className="runtime-commander-toggle-stack"
                    role="group"
                    aria-label="Automatic navigation and expansion"
                  >
                    <button
                      type="button"
                      className="runtime-commander-toggle"
                      aria-pressed={autoOpenSubMachines}
                      onClick={() => {
                        const next = !autoOpenSubMachines;
                        setAutoOpenSubMachines(next);
                        publishOptions({ autoOpenSubMachines: next });
                      }}
                    >
                      <span>Open sub-state machines</span>
                      <span className="runtime-commander-toggle-indicator">{autoOpenSubMachines ? "On" : "Off"}</span>
                    </button>
                    <button
                      type="button"
                      className="runtime-commander-toggle"
                      aria-pressed={autoExpandCompounds}
                      onClick={() => {
                        const next = !autoExpandCompounds;
                        setAutoExpandCompounds(next);
                        publishOptions({ autoExpandCompounds: next });
                      }}
                    >
                      <span>Expand compounds</span>
                      <span className="runtime-commander-toggle-indicator">{autoExpandCompounds ? "On" : "Off"}</span>
                    </button>
                    <button
                      type="button"
                      className="runtime-commander-toggle"
                      aria-pressed={autoExpandParallels}
                      onClick={() => {
                        const next = !autoExpandParallels;
                        setAutoExpandParallels(next);
                        publishOptions({ autoExpandParallels: next });
                      }}
                    >
                      <span>Expand parallels</span>
                      <span className="runtime-commander-toggle-indicator">{autoExpandParallels ? "On" : "Off"}</span>
                    </button>
                  </div>
                </section>
              </div>
            </div>,
            document.body,
          )}
        <div className="runtime-commander-main">
          <div className="runtime-commander-main-header">
            <div className="runtime-log-file-info">
              <strong>Run state machine</strong>
              <span title={loadedWorkflow?.filePath || workflowTab?.filePath || ""}>
                {loadedWorkflow?.fileName || workflowTab?.fileName || workflowTab?.title || "No workflow open"}
              </span>
            </div>
            <span className={`runtime-commander-status-pill ${statusTone}`} role="status" aria-live="polite">
              <span className="runtime-commander-status-dot" />
              {statusLabel}
            </span>
            <button
              type="button"
              className={`runtime-autofocus-button${followCamera ? " enabled" : ""}`}
              aria-pressed={followCamera}
              title={followCamera ? "Autofocus enabled — click to suspend" : "Enable Autofocus and focus the current execution"}
              onClick={() => {
                const next = !followCamera;
                setFollowCamera(next);
                followCameraRef.current = next;
                publishOptions({});
                if (next) onRequestRuntimeFocus?.();
              }}
            >
              <FiCrosshair aria-hidden="true" /> {followCamera ? "Autofocus on" : "Enable Autofocus"}
            </button>
            {totalIssues > 0 && (
              <button
                type="button"
                className="runtime-commander-issue-button"
                title="View loading diagnostics"
                onClick={() => setDiagnosticsPopupOpen(true)}
              >
                <FiAlertTriangle /> {totalIssues}
              </button>
            )}
            <button
              type="button"
              className="runtime-commander-icon-button"
              aria-label="Close Run window"
              title="Stop execution and close Run"
              onClick={(event) => { event.stopPropagation(); close(); }}
            >
              <FiX />
            </button>
          </div>
          {(runtimeNotice || (eventConnection !== "connected" && eventSocketDiagnostic)) && (
            <div className="runtime-event-stream-state" role="status">
              {runtimeNotice && <p className="runtime-event-stream-warning">{runtimeNotice}</p>}
              {eventConnection !== "connected" && eventSocketDiagnostic && (
                <p className="runtime-event-stream-warning" role="alert">
                  {eventSocketDiagnostic}
                </p>
              )}
            </div>
          )}
          {stopPending && (
            <p className="runtime-event-stream-warning" role="status">
              {statusError ? "Stop unconfirmed · check connection or Retry Stop" : "Stopping · awaiting confirmed STOPPED status"}
            </p>
          )}
          {runtimeParallelViews.filter((view) => !view.exiting && view.lanes?.length > 0).map((view) => (
            <section key={view.key} className="runtime-parallel-lanes runtime-run-parallel" aria-label={`Parallel ${view.node.data?.label || "execution"}`}>
              <div className="runtime-parallel-lanes-header">
                <button
                  type="button"
                  className="runtime-parallel-collapse-toggle"
                  aria-expanded={!collapsedParallels.has(view.key)}
                  aria-label={`${collapsedParallels.has(view.key) ? "Expand" : "Collapse"} ${view.node.data?.label || "Parallel"} lanes`}
                  onClick={() => setCollapsedParallels((current) => {
                    const next = new Set(current);
                    if (next.has(view.key)) next.delete(view.key);
                    else next.add(view.key);
                    return next;
                  })}
                >
                  {collapsedParallels.has(view.key) ? <FiChevronRight aria-hidden="true" /> : <FiChevronDown aria-hidden="true" />}
                  <strong>{view.node.data?.label || "Parallel"}</strong>
                </button>
                <button
                  type="button"
                  className={`runtime-run-overview-select${parallelFocus?.parallelKey !== view.key ? " selected" : ""}`}
                  aria-pressed={parallelFocus?.parallelKey !== view.key}
                  title="Select the whole parallel as the camera target; Autofocus is controlled separately"
                  onClick={() => selectParallelFocus(null, view.key)}
                >
                  Overview
                </button>
              </div>
              {!collapsedParallels.has(view.key) && (
                <div className="runtime-run-parallel-rows">
                  {view.lanes.filter((lane) => lane.id).map((lane) => {
                    const selected = parallelFocus?.parallelKey === view.key && parallelFocus?.laneId === lane.id;
                    return (
                      <button
                        key={`${view.key}:${lane.id}`}
                        type="button"
                        className={`runtime-lane-follow runtime-run-lane${selected ? " selected" : ""}`}
                        aria-pressed={selected}
                        title={`${lane.name}${lane.skill ? ` — ${lane.skill}` : ""}`}
                        onClick={() => selectParallelFocus(selected ? null : { parallelKey: view.key, laneId: lane.id }, view.key)}
                      >
                        <span className="runtime-run-lane-name">{lane.name}</span>
                        <span className="runtime-run-lane-skill">{lane.skill || ""}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          ))}
          {runtimeTimeline?.frames?.length > 0 && (
            <div className="runtime-event-timeline" aria-label="Runtime event timeline">
              <button
                type="button"
                className="runtime-event-timeline-toggle"
                aria-expanded={timelineExpanded}
                aria-controls={`${id}-timeline-content`}
                onClick={() => setTimelineExpanded((value) => !value)}
              >
                {timelineExpanded ? <FiChevronDown aria-hidden="true" /> : <FiChevronRight aria-hidden="true" />}
                <strong>Timeline</strong>
                <span>
                  Snapshot {runtimeTimeline.index + 1} / {runtimeTimeline.frames.length}
                </span>
              </button>
              {timelineExpanded && (
                <div id={`${id}-timeline-content`} className="runtime-event-timeline-content">
                  <div
                    className="runtime-event-timeline-header"
                    onDoubleClick={() => onRuntimeFocusSnapshot?.(runtimeTimeline.index)}
                    title="Double-click to enable Autofocus and focus this snapshot"
                  >
                    <strong>
                      {selectedRuntimeFrame?.kind === "stop"
                        ? selectedRuntimeFrame.statusDerived ? "Stop · status-derived" : "Stop"
                        : selectedRuntimeFrame?.kind === "state"
                        ? String(selectedRuntimeFrame.state || "Skill")
                            .split(".")
                            .pop()
                            .replace(/#1$/, "")
                        : selectedRuntimeFrame?.transition
                          ? `${String(selectedRuntimeFrame.transition.source || "?")
                              .split(".")
                              .pop()
                              .replace(/#1$/, "")} → ${String(selectedRuntimeFrame.transition.target || "?")
                              .split(".")
                              .pop()
                              .replace(/#1$/, "")}`
                          : "Transition"}
                    </strong>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max={Math.max(0, runtimeTimeline.frames.length - 1)}
                    value={Math.max(0, runtimeTimeline.index)}
                    onChange={(event) => seekHistorySnapshot(Number(event.target.value))}
                    aria-label="Select runtime snapshot"
                    onDoubleClick={() => onRuntimeFocusSnapshot?.(runtimeTimeline.index)}
                  />
                  <div className="runtime-event-timeline-navigation">
                    <button
                      type="button"
                      disabled={!canGoPrevious}
                      onClick={() => seekHistorySnapshot(previousHistoryIndex)}
                    >
                      <FiSkipBack /> Previous
                    </button>
                    <button type="button" aria-pressed={runtimeTimeline.watching} onClick={onRuntimeLive}
                      disabled={runtimeTimeline.stopConfirmed || isConfirmedStopped(snapshot?.status)}
                      title={runtimeTimeline.stopConfirmed ? "No live execution after Stop; inspect recorded snapshots" : "Follow live execution"}>
                      <FiRadio /> Live
                    </button>
                    <button
                      type="button"
                      disabled={!canGoNext}
                      onClick={() => seekHistorySnapshot(nextHistoryIndex)}
                    >
                      Next <FiSkipForward />
                    </button>
                  </div>
                  {(runtimeTimeline.hasGap || runtimeTimeline.truncated) && (
                    <p className="runtime-event-timeline-alert">
                      {runtimeTimeline.hasGap
                        ? "Incomplete history · active-state set may be partially unknown."
                        : "Local event history limit reached."}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
          <div className="runtime-log-controls runtime-commander-toolbar" aria-label="Execution controls">
            <div className="runtime-commander-primary-actions">
              <button
                type="button"
                onClick={() => void execute("load")}
                disabled={!canLoad}
                className={busyAction === "load" || snapshot?.status === "LOADING" ? "runtime-commander-load-busy" : undefined}
                title={availability.loadReason || (busyAction === "load" ? "Queue another Load when the current one finishes" : "Load configuration and current state machine")}
              >
                <FiFolder />
                <span>Load</span>
              </button>
              <button
                type="button"
                className="runtime-log-play-button"
                onClick={() => void execute("start")}
                disabled={!canStart}
                title={availability.startReason || (loadSucceeded === false
                  ? "The engine is initialized, but the last Load was not confirmed. Check its identity before starting."
                  : "Start")}
              >
                <FiPlay />
                <span>Start</span>
              </button>
            </div>
            <button
              type="button"
              onClick={() => void execute("stop")}
              disabled={!canControl || !["RUNNING", "PAUSED", "LOADING"].includes(snapshot?.status)}
              title={runClosedRef.current ? "Retry Stop" : "Stop"}
            >
              <FiSquare />
              <span>Stop</span>
            </button>
            <button
              type="button"
              className="runtime-commander-manual-mode"
              aria-pressed={manualMode}
              disabled={!canControl || !loadedWorkflow}
              // stop_events sends the desired *automatic* state to the engine.
              // Turning Manual Events on sends false and disables automatic dispatch.
              onClick={() => void execute("stop_events", manualMode)}
              title={manualMode
                ? "Manual Events on: automatic transition events are disabled"
                : "Manual Events off: automatic transition events are enabled"}
            >
              <FiRadio />
              <span>Manual Events</span>
              <span className="runtime-commander-auto-state">{manualMode ? "On" : "Off"}</span>
            </button>
          </div>
          {(eventConnection !== "connected" || snapshot?.statusStale || statusError) && (
            <div className="runtime-commander-connection-help" role="status" aria-live="polite">
              <div className="runtime-commander-connection-message">
                {eventConnection !== "connected" && (
                  <span>
                    Runtime WebSocket {eventConnection === "connecting" ? "connecting" : "disconnected"}; automatic
                    retry active.
                  </span>
                )}
                {statusError && (
                  <span title={statusError}>Status check failed; verify the HTTP server on port 8080.</span>
                )}
              </div>
              {(eventConnection !== "connected" || snapshot?.statusStale || statusError) && (
                <button
                  type="button"
                  onClick={reconnectControls}
                  disabled={busy || isRefreshing}
                  title="Reconnect runtime WebSocket and refresh engine status"
                >
                  <FiRefreshCw aria-hidden="true" /> Reconnect
                </button>
              )}
            </div>
          )}
          <form
            className="runtime-commander-manual-event"
            aria-label="Send a transition event"
            onSubmit={(event) => {
              event.preventDefault();
              if (canControl && selectedEventName) void execute("fire_event");
            }}
          >
            <label htmlFor={`${id}-manual-event`}>Send event</label>
            <div className="runtime-commander-event-entry" ref={eventPickerRef}>
              <TextInput
                id={`${id}-manual-event`}
                value={displayedEventName}
                className={eventFieldReady ? "runtime-commander-event-ready" : ""}
                onFocus={() => setEventMenuOpen(true)}
                onChange={(event) => {
                  eventManuallyEditedRef.current = true;
                  setEventName(event.target.value);
                  setEventMenuOpen(true);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") { setEventMenuOpen(false); return; }
                  if (event.key !== "ArrowDown" || filteredManualEvents.length === 0) return;
                  event.preventDefault();
                  setEventName(filteredManualEvents[0].value);
                  setEventMenuOpen(false);
                }}
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={eventMenuOpen}
                aria-controls={`${id}-manual-event-options`}
                aria-label="Type or filter a transition event"
                placeholder={defaultManualEvent || "Type or filter an event"}
                spellCheck={false}
                disabled={!canControl}
              />
              {eventMenuOpen && filteredManualEvents.length > 0 && (
                <div id={`${id}-manual-event-options`} role="listbox" aria-label="Matching events" className="runtime-commander-event-options">
                  {filteredManualEvents.map((entry) => (
                    <button
                      key={entry.value}
                      type="button"
                      role="option"
                      aria-selected={entry.value === selectedEventName}
                      className={`runtime-commander-event-option${readyEventNames.has(entry.value) ? " runtime-commander-event-was-sent" : ""}`}
                      onClick={() => {
                        eventManuallyEditedRef.current = true;
                        setEventName(entry.value);
                        setEventMenuOpen(false);
                      }}
                    >
                      <span>{entry.label}</span>
                      {readyEventNames.has(entry.value) && <span className="runtime-commander-event-ready-label">Ready</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <button
              type="submit"
              className="runtime-commander-send-button"
              disabled={!canControl || !selectedEventName}
            >
              Send
            </button>
          </form>
          {(busy || error || (statusError && !optionsOpen)) && (
            <div className="runtime-commander-footer" role="status">
              {busy ? "Waiting for the engine..." : error || (statusError && !optionsOpen)}
            </div>
          )}
        </div>
        <button
          type="button"
          className="runtime-commander-ledge"
          aria-expanded={optionsOpen}
          aria-controls={`${id}-options`}
          title={optionsOpen ? "Close run options" : "Open run options"}
          onClick={() => setOptionsOpen(!optionsOpen)}
        >
          <FiSettings aria-hidden="true" />
          {optionsOpen ? <FiChevronRight aria-hidden="true" /> : <FiChevronLeft aria-hidden="true" />}
          <span>Options</span>
        </button>
      </section>
      {diagnosticsPopupOpen && (
        <div
          className="runtime-commander-popup-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setDiagnosticsPopupOpen(false);
          }}
        >
          <section
            className="runtime-commander-popup"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${id}-diagnostics-title`}
            data-editor-shortcut-scope
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Escape") setDiagnosticsPopupOpen(false);
            }}
          >
            <header>
              <div>
                <h3 id={`${id}-diagnostics-title`}>Loading results</h3>
                <p>
                  {loadSucceeded ? "The workflow was loaded with the following messages." :
                    totalIssues ? "The load reported these warnings or errors." :
                      "WebCommander did not confirm the Load. These messages are informational, not classified errors."}
                </p>
              </div>
              <button
                type="button"
                className="runtime-commander-icon-button"
                autoFocus
                aria-label="Close loading results"
                onClick={() => setDiagnosticsPopupOpen(false)}
              >
                <FiX />
              </button>
            </header>
            <div className="runtime-commander-popup-body">
              <LoadMessages diagnostics={diagnostics} />
            </div>
            <footer>
              <Button onClick={close}>Close Run window</Button>
              <Button onClick={() => setDiagnosticsPopupOpen(false)}>Close results</Button>
            </footer>
          </section>
        </div>
      )}
    </>,
    // Keep the Run controller inside the canvas, rather than allowing a
    // window-fixed overlay to cover the bottom-docked Run Logs panel.
    document.getElementById("workflow-tab-panel") || document.body,
  );
}

function LoadMessages({ diagnostics }) {
  return (
    <div className="runtime-commander-diagnostics">
      {diagnostics.errors.length > 0 && (
        <div className="runtime-commander-diagnostic error">
          <strong>
            <FiAlertCircle /> Errors ({diagnostics.errors.length})
          </strong>
          <ul>
            {diagnostics.errors.map((message, index) => (
              <li key={index}>{message}</li>
            ))}
          </ul>
        </div>
      )}
      {diagnostics.warnings.length > 0 && (
        <div className="runtime-commander-diagnostic warning">
          <strong>
            <FiAlertTriangle /> Warnings ({diagnostics.warnings.length})
          </strong>
          <ul>
            {diagnostics.warnings.map((message, index) => (
              <li key={index}>{message}</li>
            ))}
          </ul>
        </div>
      )}
      {diagnostics.diagnostics.length > 0 && (
        <div className="runtime-commander-diagnostic info">
          <strong>Other messages ({diagnostics.diagnostics.length})</strong>
          <ul>
            {diagnostics.diagnostics.map((message, index) => (
              <li key={index}>{message}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
