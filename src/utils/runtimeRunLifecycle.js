/** One execution per Run window. HTTP Stop acknowledgement alone is not termination. */
export const RUNTIME_STOP_COOLDOWN_MS = 1000;
export const isConfirmedStopped = (status) => String(status || "").toUpperCase() === "STOPPED";
export const isRuntimeStopEvent = (message) =>
  message?.type === "stopped" ||
  (message?.type === "status" && isConfirmedStopped(message?.details?.value ?? message?.data?.value));

/** Run history is inspectable after STOPPED; Live is not. Close is a hard boundary. */
export function runCanvasMayHighlight({ windowOpen, hasFrame, watching, started, confirmedStopped }) {
  return Boolean(windowOpen && hasFrame && (!watching || (started && !confirmedStopped)));
}

/** A cooldown is a pragmatic UI guard, not a substitute for event identity. */
export function mayStartAfterStop(now, stoppedAt) {
  return !stoppedAt || now >= stoppedAt + RUNTIME_STOP_COOLDOWN_MS;
}

/** Snapshot selection is separate from the engine lifecycle. STOPPED selects
 * the final Stop frame only when the user was following Live. A historical
 * inspection remains pinned to its exact event ID across new arrivals. */
export function selectRunFrameAfterEvent(previous, next, isStop) {
  const priorId = previous.frames[previous.index]?.id;
  const retained = priorId ? next.frames.findIndex((item) => item.id === priorId) : -1;
  const stopped = isStop && next.stopConfirmed;
  return {
    index: previous.watching && stopped
      ? next.frames.findIndex((item) => item.id === "run:stopped")
      : previous.watching ? next.frames.length - 1 : Math.max(0, retained),
    watching: previous.watching && !stopped,
  };
}

/** A direct history click selects its uniquely recorded owning lane. Global
 * or ambiguously attributed events return to Overview instead of guessing. */
export function historyLaneForIndex(indicesByLane, index) {
  if (!Number.isInteger(index)) return null;
  const owners = [...(indicesByLane?.entries() || [])]
    .filter(([, indices]) => indices.includes(index))
    .map(([key]) => key);
  if (owners.length !== 1) return null;
  const key = owners[0];
  const delimiter = key.lastIndexOf(":");
  return delimiter < 0 ? null : {
    parallelKey: key.slice(0, delimiter), laneId: key.slice(delimiter + 1),
  };
}
