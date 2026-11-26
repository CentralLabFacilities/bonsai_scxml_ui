/** An initialized engine can accept Start even when it reports validation warnings. */
export const isRuntimeInitializedForStart = (status) =>
  ["INITIALIZED", "INITIALIZED_BUT_WARNINGS"].includes(status);

/** Explain the real control prerequisites rather than leaving two grey buttons. */
export function runtimeControlAvailability({
  status = null,
  statusStale = false,
  loadedCurrent = false,
  configuration = "",
  busy = false,
  browsing = false,
  eventConnection = "disconnected",
  refreshing = false,
  loadSucceeded = null,
  failedLoadInitialized = false,
  replayActive = false,
  httpConnected = null,
  stopCooldownActive = false,
} = {}) {
  const running = ["RUNNING", "PAUSED"].includes(status);
  const loading = status === "LOADING";
  const available = status !== null && !statusStale;
  const readyToStart = isRuntimeInitializedForStart(status);
  const connected = eventConnection === "connected";

  // Load is a retry/reconfigure action, not subject to the Start gate.
  // A user must be able to try again after errors, warnings or while an
  // earlier Load is finishing. The caller serializes in-flight requests.
  const loadReason = (httpConnected === null ? !available : httpConnected !== true)
    ? "WebCommander HTTP connection is unavailable. Reconnect before loading."
    : "";
  let startReason = "";
  if (busy) {
    startReason = "Waiting for the engine to finish the current request.";
  } else if (browsing) {
    startReason = "Selecting a configuration file.";
  } else {
    if (stopCooldownActive) startReason = "Wait one second after confirmed Stop before starting again.";
    else if (replayActive) startReason = "Close the offline Replay before starting a live state machine.";
    else if (loadSucceeded !== true && !(loadSucceeded === false && failedLoadInitialized))
      startReason = "Load the workflow and confirm the engine is initialized before starting.";
    else if (!connected) startReason = "Runtime event connection is offline. Reconnect before starting.";
    else if (!available)
      startReason = refreshing ? "Checking engine status…" : "Engine status is unavailable. Reconnect to refresh it.";
    else if (!loadedCurrent) startReason = "Load the current version of this workflow first.";
    else if (!readyToStart)
      startReason = running
        ? "The state machine is already running."
        : loading
          ? "Wait for loading to complete."
          : "The engine must be initialized before starting.";
  }
  return { canLoad: !loadReason, canStart: !startReason, loadReason, startReason };
}

/**
 * Run badge meaning is driven by HTTP engine availability, the last load
 * response and the engine's execution status. The event WebSocket is not an
 * HTTP connectivity check and must not decide whether the engine is online.
 *
 * `loadSucceeded` is null until a load responds (or is reset on restart).
 */
export function runtimeBadgeStatus({
  configuration = "",
  httpConnected = null,
  engineStatus = null,
  loadSucceeded = null,
  diagnosticCounts = { errors: 0, warnings: 0 },
  loading = false,
} = {}) {
  if (httpConnected !== true) return { label: "No connection", tone: "warning" };
  if (loading || engineStatus === "LOADING") return { label: "Loading", tone: "loading" };
  if (engineStatus === "RUNNING") return { label: "Running", tone: "running" };
  if (engineStatus === "PAUSED") return { label: "Paused", tone: "paused" };
  if (!String(configuration).trim()) return { label: "No config selected", tone: "neutral" };
  // A negative load acknowledgement does not prove which workflow is in
  // memory. Do not present an unclassified informational message as an error.
  // Start remains guarded because INITIALIZED might refer to an older load.
  if (loadSucceeded === false) {
    if (diagnosticCounts.errors > 0) return { label: "Load reported errors", tone: "warning" };
    if (diagnosticCounts.warnings > 0) return { label: "Load reported warnings", tone: "warning" };
    // WebCommander can return success:false for a response containing only
    // informational messages. Badge severity follows explicit diagnostics,
    // while Start still verifies initialization and workflow identity.
    return { label: "Loaded", tone: "loaded" };
  }
  if (loadSucceeded === true) {
    if (diagnosticCounts.errors > 0) return { label: "Loaded with errors", tone: "warning" };
    if (diagnosticCounts.warnings > 0) return { label: "Loaded with warnings", tone: "warning" };
    // Ordinary informational messages must never produce an error badge.
    return { label: "Loaded", tone: "loaded" };
  }
  if (engineStatus === "INITIALIZED_BUT_WARNINGS")
    return diagnosticCounts.errors > 0
      ? { label: "Loaded with errors", tone: "warning" }
      : diagnosticCounts.warnings > 0
        ? { label: "Loaded with warnings", tone: "warning" }
        : { label: "Loaded", tone: "loaded" };
  if (engineStatus === "INITIALIZED") return { label: "Loaded", tone: "loaded" };
  return { label: "Nothing loaded", tone: "neutral" };
}

/** Run and offline Replay use one canvas but never execute concurrently.
 * A stale/disconnected control status must not unlock a run we were following.
 * A loaded (even paused) Replay owns the canvas until the log is closed.
 */
export function runtimeModeAvailability({
  liveStatus = null,
  liveFollowing = false,
  liveBusy = false,
  replayLoaded = false,
  replayPreparing = false,
} = {}) {
  const liveActive = Boolean(liveFollowing || liveBusy || ["RUNNING", "PAUSED", "LOADING"].includes(liveStatus));
  const replayActive = Boolean(replayLoaded || replayPreparing);
  return {
    liveActive,
    replayActive,
    canEnterRun: !replayActive,
    canEnterReplay: !liveActive,
    runReason: replayActive ? "Close the offline Replay before opening Run." : "",
    replayReason: liveActive ? "Stop the live state machine before opening Replay." : "",
  };
}
