/** One execution per Run window. HTTP Stop acknowledgement alone is not termination. */
export const isConfirmedStopped = (status) => String(status || "").toUpperCase() === "STOPPED";
/** The event bus has monotonically increasing sequences. A delayed Stop from
 * a previous Run must never terminate a newly accepted Run. */
export function isStaleRunStopEvent(message, currentStartSequence) {
  const sequence = Number(message?.sequence);
  return Number.isFinite(currentStartSequence) && Number.isFinite(sequence) &&
    sequence < currentStartSequence;
}
export const isRuntimeStopEvent = (message) =>
  message?.type === "stopped" ||
  (message?.type === "status" && isConfirmedStopped(message?.details?.value ?? message?.data?.value));

/** Run history is inspectable after STOPPED; Live is not. Close is a hard boundary. */
export function runCanvasMayHighlight({ windowOpen, hasFrame, watching, started, confirmedStopped }) {
  return Boolean(windowOpen && hasFrame && (!watching || (started && !confirmedStopped)));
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
