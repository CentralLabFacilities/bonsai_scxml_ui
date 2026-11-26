import { useEffect, useMemo, useRef, useState } from "react";
import { FiChevronDown, FiChevronRight, FiFolder, FiPause, FiPlay, FiRotateCcw, FiSkipBack, FiSkipForward, FiX } from "react-icons/fi";

// Sorted global log indexes; find the historical cursor without scanning the
// entire filtered log on every playback tick.
const lastIndexAtOrBefore = (indices, cursor) => {
  let low = 0, high = indices.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (indices[mid] <= cursor) low = mid + 1;
    else high = mid;
  }
  return low - 1;
};

export default function RuntimeLogPlayer({
  runtimePlayback,
  isDraggingNode = false,
  isRunPanelOpen = false,
  runDisabled = false,
  replayDisabled = false,
  onOpenRuntimeCommander,
  onLoadRuntimeLog,
  onRuntimePlayPause,
  onRuntimeRestart,
  onRuntimePrevious,
  onRuntimeNext,
  onRuntimeSeek,
  onRuntimeClear,
  onRuntimeDelayChange,
  onRuntimeResumeAutofocus,
  onRuntimeSelectLane,
}) {
  const runtimeLogInputRef = useRef(null);
  const loadRuntimeLogRef = useRef(onLoadRuntimeLog);
  loadRuntimeLogRef.current = onLoadRuntimeLog;
  const [expandedLanes, setExpandedLanes] = useState(() => new Set());
  const [parallelCollapsed, setParallelCollapsed] = useState(false);
  const [fileReadError, setFileReadError] = useState("");
  const [showTimeline, setShowTimeline] = useState(false);
  const [timelineFollowing, setTimelineFollowing] = useState(true);
  const [timelineAnchor, setTimelineAnchor] = useState(null);
  const [laneFilter, setLaneFilter] = useState("");
  const [subFilter, setSubFilter] = useState("");
  const timelineListRef = useRef(null);
  const steps = runtimePlayback?.steps || [];
  const stepScopes = runtimePlayback?.stepScopes || [];
  const laneOptions = useMemo(() => Array.from(new Set(stepScopes.map((scope) => scope?.laneName).filter(Boolean))).sort(), [stepScopes]);
  const subOptions = useMemo(() => Array.from(new Set(steps.map((step) => step?.tabTitle).filter(Boolean))).sort(), [steps]);
  const filteredIndices = useMemo(() => {
    const result = [];
    for (let index = 0; index < steps.length; index += 1) {
      if ((!laneFilter || stepScopes[index]?.laneName === laneFilter) &&
          (!subFilter || steps[index]?.tabTitle === subFilter)) result.push(index);
    }
    return result;
  }, [steps, stepScopes, laneFilter, subFilter]);
  const anchor = timelineFollowing ? (runtimePlayback?.started ? runtimePlayback.stepIndex : 0)
    : (timelineAnchor ?? runtimePlayback?.stepIndex ?? 0);
  const filteredPosition = lastIndexAtOrBefore(filteredIndices, anchor);
  const visibleIndices = filteredIndices.slice(Math.max(0, filteredPosition - 74), filteredPosition + 1);
  useEffect(() => {
    if (!showTimeline || !timelineFollowing) return;
    const node = timelineListRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [showTimeline, timelineFollowing, anchor, laneFilter, subFilter]);
  const runButton = onOpenRuntimeCommander && (
    <button
      type="button"
      className="runtime-run-button"
      onClick={onOpenRuntimeCommander}
      disabled={runDisabled}
      title={runDisabled ? "Close the offline Replay before opening Run" : "Run the open state machine with Bonsai WebCommander"}
      aria-haspopup="dialog"
    >
      <FiPlay aria-hidden="true" />
      <span>Run</span>
    </button>
  );

  return (
    <>
      <input
        ref={runtimeLogInputRef}
        type="file"
        accept=".log,.txt,text/plain"
        style={{ display: "none" }}
        onChange={async (event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (!file || replayDisabled) return;

          try {
            setFileReadError("");
            const text = await file.text();
            loadRuntimeLogRef.current?.(text, file.name);
          } catch (error) {
            console.error("Could not read runtime log:", error);
            setFileReadError(`Could not read runtime log: ${String(error?.message || error)}`);
          }
        }}
      />

      {!runtimePlayback?.loaded ? (
        <div className="runtime-launch-wrapper" hidden={isDraggingNode || isRunPanelOpen}>
          {(fileReadError || runtimePlayback?.error) &&
            <p className="runtime-log-error" role="alert">{fileReadError || runtimePlayback.error}</p>}
          <div className="runtime-launch-controls">
          {runButton}
          <button
            type="button"
            className="runtime-log-load-button"
            onClick={() => runtimeLogInputRef.current?.click()}
            disabled={replayDisabled}
            title={replayDisabled ? "Stop the live state machine before opening Replay" : "Load a SkillStateMachine runtime log"}
          >
            <FiFolder />
            <span>Load log</span>
          </button>
          </div>
        </div>
      ) : (
        <div
          className="runtime-log-player"
          role="region"
          aria-label="Runtime log playback"
          hidden={isDraggingNode || isRunPanelOpen}
        >
          {fileReadError && <p className="runtime-log-error" role="alert">{fileReadError}</p>}
          <div className="runtime-log-player-header">
            {runButton}
            <button
              type="button"
              className="runtime-log-file-button"
              onClick={() => runtimeLogInputRef.current?.click()}
              disabled={replayDisabled}
              title={replayDisabled ? "Stop the live state machine before opening Replay" : "Load another runtime log"}
            >
              <FiFolder />
            </button>
            <div className="runtime-log-file-info">
              <strong title={runtimePlayback.fileName}>{runtimePlayback.fileName || "Runtime log"}</strong>
              <span>
                {runtimePlayback.stepCount > 0
                  ? runtimePlayback.started
                    ? `${runtimePlayback.stepIndex + 1} / ${runtimePlayback.stepCount}`
                    : `Trace overview \u00b7 ${runtimePlayback.stepCount} transitions`
                  : "No transitions found"}
                {runtimePlayback.unresolvedCount > 0 ? ` \u00b7 ${runtimePlayback.unresolvedCount} unmatched` : ""}
                {runtimePlayback.unresolvedSlotSampleCount > 0
                  ? ` \u00b7 ${runtimePlayback.unresolvedSlotSampleCount} slot values unmatched`
                  : ""}
                {runtimePlayback.unresolvedParameterSampleCount > 0
                  ? ` \u00b7 ${runtimePlayback.unresolvedParameterSampleCount} parameter values unmatched`
                  : ""}
              </span>
            </div>
            <button
              type="button"
              className="runtime-log-close-button"
              onClick={onRuntimeClear}
              title="Close runtime log"
            >
              <FiX />
            </button>
          </div>

          {runtimePlayback.graphStale && <div className="runtime-log-stale" role="alert">
            The editor's semantic graph changed. Reload this log to refresh Replay's transition and slot mapping.
          </div>}
          {runtimePlayback.finished && <div className="runtime-log-replay-finished" role="status">Replay finished</div>}
          {!runtimePlayback.autofocus && runtimePlayback.started && (
            <div className="runtime-replay-autofocus">
              <span>Autofocus suspended</span>
              <button type="button" onClick={onRuntimeResumeAutofocus}>Resume Autofocus</button>
            </div>
          )}
          {!runtimePlayback.started && runtimePlayback.stepCount > 0 && (
            <div className="runtime-log-trace-overview">
              {"Executed route highlighted \u00b7 press Play to follow it step by step"}
            </div>
          )}

          {runtimePlayback.currentStep && (
            <div className="runtime-log-current-step">
              <div
                className="runtime-log-route"
                title={`${runtimePlayback.currentStep.source} \u2192 ${runtimePlayback.currentStep.target}`}
              >
                <span>{runtimePlayback.currentStep.source}</span>
                <span className="runtime-log-route-arrow">{"\u2192"}</span>
                <span>{runtimePlayback.currentStep.target}</span>
              </div>
              <div className="runtime-log-event-row">
                <code>{runtimePlayback.currentStep.event || "(no event)"}</code>
                <span>{runtimePlayback.currentStep.timestamp}</span>
                {!runtimePlayback.currentStep.resolved && <span className="runtime-log-unmatched">not matched</span>}
              </div>
            </div>
          )}


          {runtimePlayback.parallel && (
            <section className="runtime-parallel-lanes runtime-replay-lanes" aria-label={`Replay ${runtimePlayback.parallel.name} lanes`}>
              <div className="runtime-parallel-lanes-header">
                <button type="button" className="runtime-parallel-collapse-toggle"
                  aria-expanded={!parallelCollapsed}
                  aria-label={`${parallelCollapsed ? "Expand" : "Collapse"} ${runtimePlayback.parallel.name} lanes`}
                  onClick={() => setParallelCollapsed((value) => !value)}>
                  {parallelCollapsed ? <FiChevronRight aria-hidden="true" /> : <FiChevronDown aria-hidden="true" />}
                  <strong>{runtimePlayback.parallel.name}</strong>
                </button>
                <small>Recorded transitions</small>
              </div>
              {!parallelCollapsed && <>
              <button type="button"
                className={`runtime-lane-follow${!runtimePlayback.followedLane ? " selected" : ""}`}
                aria-pressed={!runtimePlayback.followedLane}
                onClick={() => onRuntimeSelectLane?.(null, null)} disabled={runtimePlayback.graphStale}>
                <span>Overview</span><span>All lanes</span>
              </button>
              {runtimePlayback.parallel.lanes.map((lane) => {
                const selected = runtimePlayback.followedLane?.parallelKey === runtimePlayback.parallel.key &&
                  runtimePlayback.followedLane?.laneId === lane.id;
                const expanded = expandedLanes.has(lane.id);
                return <div key={lane.id} className="runtime-replay-lane-item">
                  <div className="runtime-parallel-lane-row">
                    <button type="button" className={`runtime-lane-follow${selected ? " selected" : ""}`}
                      aria-pressed={selected}
                      onClick={() => onRuntimeSelectLane?.(runtimePlayback.parallel.key, lane.id)} disabled={runtimePlayback.graphStale}>
                      <span>{lane.name}{lane.skill && <small>{lane.skill}</small>}</span>
                    </button>
                    <button type="button" className="runtime-lane-expand"
                      aria-label={`${expanded ? "Collapse" : "Expand"} ${lane.name}`}
                      aria-expanded={expanded}
                      onClick={() => setExpandedLanes((current) => {
                        const next = new Set(current);
                        if (expanded) next.delete(lane.id); else next.add(lane.id);
                        return next;
                      })}>
                      {expanded ? "−" : "+"}
                    </button>
                  </div>
                  {expanded && <div className="runtime-lane-hierarchy">
                    {(lane.hierarchy || []).map((entry) => <div key={entry.id}>{entry.type}: {entry.name}</div>)}
                    {lane.skill && <div>{lane.skill}</div>}
                  </div>}
                </div>;
              })}
              </>}
            </section>
          )}

          <div className="runtime-replay-timeline-toggle">
            <button type="button" onClick={() => setShowTimeline((shown) => !shown)}
              aria-expanded={showTimeline}>{showTimeline ? "Hide" : "Show"} transition timeline</button>
            {showTimeline && !timelineFollowing && <button type="button" onClick={() => {
              setTimelineFollowing(true); setTimelineAnchor(null);
            }}>Return to Playhead</button>}
          </div>
          {showTimeline && <div className="runtime-replay-timeline-panel">
            <div className="runtime-replay-timeline-filters">
              <label>Lane <select value={laneFilter} onChange={(event) => setLaneFilter(event.target.value)}>
                <option value="">All lanes</option>
                {laneOptions.map((lane) => <option key={lane} value={lane}>{lane}</option>)}
              </select></label>
              <label>Sub-SM <select value={subFilter} onChange={(event) => setSubFilter(event.target.value)}>
                <option value="">All sub-SMs</option>
                {subOptions.map((name) => <option key={name} value={name}>{name}</option>)}
              </select></label>
            </div>
            <div className="runtime-replay-event-list" ref={timelineListRef} onScroll={(event) => {
              if (timelineFollowing && event.currentTarget.scrollTop + event.currentTarget.clientHeight <
                event.currentTarget.scrollHeight - 14) {
                setTimelineFollowing(false);
                setTimelineAnchor(runtimePlayback.stepIndex);
              }
            }}>
              {filteredPosition >= 75 && <button type="button" className="runtime-replay-more"
                onClick={() => {setTimelineFollowing(false);setTimelineAnchor(Math.max(0, anchor - 75));}}>
                Earlier events
              </button>}
              {visibleIndices.map((index) => {
                const step = steps[index];
                return <button type="button" key={`${index}:${step.line}`}
                  className={`runtime-replay-event${runtimePlayback.started && index === runtimePlayback.stepIndex ? " selected" : ""}`}
                  aria-current={runtimePlayback.started && index === runtimePlayback.stepIndex ? "step" : undefined}
                  onClick={() => {
                    setTimelineFollowing(false);
                    setTimelineAnchor(index);
                    onRuntimeSeek?.(index);
                  }} disabled={runtimePlayback.graphStale}>
                  <span>{index + 1}. {step.event || "Transition"}: {step.source} → {step.target}</span>
                  <small>{step.timestamp} · {stepScopes[index]?.laneName || "Global"} · {step.tabTitle || "SCXML"}</small>
                </button>;
              })}
              {!visibleIndices.length && <span className="runtime-replay-empty-filter">No recorded events match these filters.</span>}
              {!timelineFollowing && anchor < runtimePlayback.stepIndex && <button type="button" className="runtime-replay-more"
                onClick={() => setTimelineAnchor(Math.min(runtimePlayback.stepIndex, anchor + 75))}>Later events</button>}
            </div>
          </div>}

          {runtimePlayback.stepCount > 0 && (
            <div className="runtime-log-timeline">
              <div className="runtime-log-timeline-labels">
                <span>{runtimePlayback.started ? `Step ${runtimePlayback.stepIndex + 1}` : "Trace start"}</span>
                <span>{runtimePlayback.started ? runtimePlayback.currentStep?.timestamp || "" : "Click to jump"}</span>
                <span>{runtimePlayback.stepCount}</span>
              </div>
              <input
                className="runtime-log-timeline-range"
                type="range"
                min={0}
                max={Math.max(0, runtimePlayback.stepCount - 1)}
                step={1}
                value={runtimePlayback.started ? runtimePlayback.stepIndex : 0}
                onChange={(event) => onRuntimeSeek?.(Number(event.target.value))}
                disabled={runtimePlayback.graphStale}
                aria-label="Runtime transition timeline"
                title="Click or drag to jump to a transition"
              />
            </div>
          )}

          <div className="runtime-log-controls">
            <button
              type="button"
              onClick={onRuntimeRestart}
              disabled={runtimePlayback.stepCount === 0 || runtimePlayback.graphStale}
              title="Restart from first recorded transition (paused)"
            >
              <FiRotateCcw />
            </button>
            <button
              type="button"
              onClick={onRuntimePrevious}
              disabled={runtimePlayback.graphStale || runtimePlayback.stepCount === 0 || !runtimePlayback.started || runtimePlayback.stepIndex <= 0}
              title="Previous transition"
            >
              <FiSkipBack />
            </button>
            <button
              type="button"
              className="runtime-log-play-button"
              onClick={onRuntimePlayPause}
              disabled={runtimePlayback.stepCount === 0 || runtimePlayback.finished || runtimePlayback.graphStale}
              title={runtimePlayback.isPlaying ? "Pause" : "Play"}
            >
              {runtimePlayback.isPlaying ? <FiPause /> : <FiPlay />}
            </button>
            <button
              type="button"
              onClick={onRuntimeNext}
              disabled={
                runtimePlayback.graphStale ||
                runtimePlayback.stepCount === 0 ||
                !runtimePlayback.started ||
                runtimePlayback.stepIndex >= runtimePlayback.stepCount - 1
              }
              title="Next transition"
            >
              <FiSkipForward />
            </button>
            <select
              value={runtimePlayback.delay}
              onChange={(event) => onRuntimeDelayChange?.(Number(event.target.value))}
              title="Playback speed"
              aria-label="Playback speed"
            >
              <option value={1400}>{"0.5\u00d7"}</option>
              <option value={800}>{"1\u00d7"}</option>
              <option value={400}>{"2\u00d7"}</option>
              <option value={200}>{"4\u00d7"}</option>
            </select>
          </div>
        </div>
      )}
    </>
  );
}
