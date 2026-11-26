/** SCXML source-transformation-aware view metadata. Runtime state names are
 * associated with exact invocation suffixes, never display labels across tabs.
 */
export function ancestorContainers(context, nodeId) {
  const result = [];
  const visited = new Set();
  let current = context;
  let id = nodeId;
  while (current && id) {
    const byId = current.document.byId;
    let node = byId.get(id);
    while (node?.parentId && !visited.has(`${current.suffix}:${node.parentId}`)) {
      visited.add(`${current.suffix}:${node.parentId}`);
      node = byId.get(node.parentId);
      if (!node) break;
      if (["parallel", "parallelLane", "compound"].includes(node.type)) {
        result.push({ node, context: current });
      }
    }
    id = current.wrapper?.id;
    current = current.parent;
  }
  return result;
}

export const parallelKey = ({ node, context }) => `${context.document.tab.id}:${context.suffix}:${node.id}`;
const canonicalRuntimeId = (value) => {
  const id = String(value || "").trim();
  const hash = id.indexOf("#");
  const skill = hash < 0 ? id : id.slice(0, hash);
  return skill.slice(skill.lastIndexOf(".") + 1) + (hash < 0 ? "" : id.slice(hash));
};

/** All enclosing Parallels, outermost last. A nested Parallel must not hide
 * its parent's active lane from the camera or the runtime overview. */
function enclosingParallels(context, nodeId) {
  const self = context.document.byId.get(nodeId);
  const ancestors = ancestorContainers(context, nodeId);
  const parents = self?.type === "parallel" ? [{ node: self, context }] : [];
  return [...parents, ...ancestors.filter(({ node }) => node.type === "parallel")].map((parallel) => {
    const lane = ancestors.find(({ node, context: owner }) =>
      node.type === "parallelLane" && owner === parallel.context && node.parentId === parallel.node.id,
    );
    return { ...parallel, lane: lane?.node || null, key: parallelKey(parallel) };
  });
}

export function parallelOf(context, nodeId) {
  return enclosingParallels(context, nodeId)[0] || null;
}

/** Shared read-only lane labels for Run and offline Replay. Resolve names from
 * the exact runtime invocation instead of guessing from a short skill name. */
export function describeParallelLane(lane, model) {
  const state = lane.states?.at(-1) || "";
  const matches = state ? (model?.states.get(state) || []) : [];
  if (matches.length !== 1) {
    return {
      skill: state || lane.previouslyActive?.at(-1) || "",
      hierarchy: [],
      confirmed: false,
    };
  }
  const { context, group } = matches[0];
  const skillNode = context.document.byId.get(group.id);
  const skill = skillNode?.data?.fullSkillName || group.identity || state;
  const hierarchy = [];
  let currentContext = context;
  let nodeId = group.id;
  while (currentContext && nodeId) {
    const byId = currentContext.document.byId;
    const visited = new Set();
    let node = byId.get(nodeId);
    while (node?.parentId && !visited.has(node.parentId)) {
      visited.add(node.parentId);
      node = byId.get(node.parentId);
      if (node?.type === "compound") hierarchy.push({
        id: node.id, type: "compound", name: node.data?.label || node.id,
      });
    }
    if (currentContext.wrapper) hierarchy.push({
      id: currentContext.wrapper.id,
      type: "submachine",
      name: currentContext.wrapper.identity || currentContext.wrapper.id,
    });
    nodeId = currentContext.wrapper?.id;
    currentContext = currentContext.parent;
  }
  return { skill, hierarchy: hierarchy.reverse(), confirmed: true };
}

/** Return the exact, invocation-qualified owner for a runtime endpoint.
 * Event names and short skill labels alone cannot identify a parallel lane. */
function parallelOwnersOfState(model, state) {
  const id = canonicalRuntimeId(state);
  const matches = model.states.get(id) || model.containerStates?.get(id) || [];
  if (matches.length !== 1) return [];
  return enclosingParallels(matches[0].context, matches[0].group.id);
}

/** Map selectable history frames to their *owning* lanes, not the other
 * concurrently active lanes in frame.activeStates. Transition sources carry
 * the action; state-entry frames carry the entering skill. Unknown or
 * ambiguous owners are omitted rather than assigned by event name. */
export function indexParallelTimelineByLane(model, frames) {
  const indices = new Map();
  if (!model || !Array.isArray(frames)) return indices;
  const ownerCache = new Map();
  frames.forEach((frame, index) => {
    const rawState = frame?.kind === "transition" ? frame.transition?.source : frame?.state;
    const state = canonicalRuntimeId(rawState);
    if (!state) return;
    if (!ownerCache.has(state)) ownerCache.set(state, parallelOwnersOfState(model, state));
    for (const owner of ownerCache.get(state)) {
      if (!owner.lane?.id) continue;
      const key = `${owner.key}:${owner.lane.id}`;
      if (!indices.has(key)) indices.set(key, []);
      indices.get(key).push(index);
    }
  });
  return indices;
}

/** Stable, source-verified lane choices for historical Previous/Next.
 * A lane can be selected even when the inspected snapshot is outside its
 * Parallel, so the Run UI must not derive the picker from active lane rows. */
export function listParallelHistoryLanes(model, laneIndices) {
  if (!model || !laneIndices?.size) return [];
  const choices = [];
  const seen = new Set();
  for (const context of model.contexts || []) {
    const nodes = context.document?.tab?.nodes || [];
    for (const parallel of nodes) {
      if (parallel.type !== "parallel") continue;
      const key = parallelKey({ node: parallel, context });
      for (const lane of nodes) {
        if (lane.type !== "parallelLane" || lane.parentId !== parallel.id) continue;
        const value = `${key}:${lane.id}`;
        if (seen.has(value) || !(laneIndices.get(value) || []).length) continue;
        seen.add(value);
        choices.push({
          value, parallelKey: key, laneId: lane.id,
          parallelName: parallel.data?.label || parallel.id,
          laneName: lane.data?.label || lane.id,
          eventCount: laneIndices.get(value).length,
        });
      }
    }
  }
  return choices;
}

/** The engine does not necessarily emit a state_entered event for the Parallel
 * container. In that case use recorded entries into its lanes, bounded by the
 * last *confirmed* transition leaving this exact Parallel invocation.
 * Never guess a lane from the event name or use an event after the cursor. */
function parallelInvocationStart(model, view, history, frames, cursorSequence, ownersOfState) {
  let lastExit = -Infinity;
  for (const step of frames) {
    const sequence = Number(step.sequence);
    if (!step.transition || !Number.isFinite(sequence) || sequence > cursorSequence) continue;
    const sourceOwners = ownersOfState(step.transition.source);
    if (!sourceOwners.some((owner) => owner.key === view.key)) continue;
    const targetOwners = ownersOfState(step.transition.target);
    // An unresolved target cannot establish a Parallel exit.
    const targetId = canonicalRuntimeId(step.transition.target);
    const targetMatches = model.states.get(targetId) || model.containerStates?.get(targetId) || [];
    if (targetMatches.length === 1 && !targetOwners.some((owner) => owner.key === view.key)) {
      lastExit = Math.max(lastExit, sequence);
    }
  }

  const entries = (history || []).filter((entry) => {
    const sequence = Number(entry.sequence);
    return Number.isFinite(sequence) && sequence > lastExit && sequence <= cursorSequence;
  });
  const parallelId = canonicalRuntimeId(view.node.data?.scxmlStateId || view.node.data?.label || view.node.id) + view.context.suffix;
  const containerEntries = entries.filter((entry) => canonicalRuntimeId(entry.state) === parallelId);
  if (containerEntries.length) return Number(containerEntries.at(-1).sequence);

  // Some engines only announce the skills. An entry into a uniquely resolved
  // lane is still recorded proof of activity in this parallel. Use the first
  // such entry since its last confirmed exit, not the last lane to advance.
  // Otherwise the first lane's highlight would disappear as siblings start.
  const firstLaneEntry = entries.find((entry) => ownersOfState(entry.state)
    .some((owner) => owner.key === view.key && owner.lane));
  return firstLaneEntry ? Number(firstLaneEntry.sequence) : null;
}

/** Retain the last recorded transition *per lane*, independent of camera
 * selection. A confirmed Parallel entry is preferred; lane entries are a
 * conservative fallback for backends that never publish container entries.
 * Historical cutoffs and recorded exits exclude older/future invocations. */
export function lastConfirmedParallelLaneTransitions(model, views, frames, frame) {
  if (!model || !frame?.stateEntryHistory || !frames?.length) return [];
  const cursorSequence = Number(frame.sequence);
  if (!Number.isFinite(cursorSequence)) return [];
  const laneOwners = new Map();
  // Event streams repeatedly reference the same few skill identities. Resolve
  // each invocation-qualified owner once per projection, not 5,000 times.
  const cachedOwners = new Map();
  const ownersOfState = (state) => {
    const id = canonicalRuntimeId(state);
    if (!cachedOwners.has(id)) cachedOwners.set(id, parallelOwnersOfState(model, id));
    return cachedOwners.get(id);
  };
  for (const view of views || []) {
    if (view.exiting) continue;
    const startSequence = parallelInvocationStart(
      model, view, frame.stateEntryHistory, frames, cursorSequence, ownersOfState,
    );
    if (startSequence == null) continue;
    for (const lane of view.lanes) if (lane.id) {
      laneOwners.set(`${view.key}:${lane.id}`, startSequence);
    }
  }
  if (!laneOwners.size) return [];
  const results = new Map();
  for (let index = frames.length - 1; index >= 0 && results.size < laneOwners.size; index -= 1) {
    const step = frames[index];
    const sequence = Number(step.sequence);
    if (!step.transition || !Number.isFinite(sequence) || sequence > cursorSequence) continue;
    const owners = ownersOfState(step.transition.source);
    for (const owner of owners) {
      if (!owner.lane) continue;
      const key = `${owner.key}:${owner.lane.id}`;
      const startSequence = laneOwners.get(key);
      if (startSequence == null || sequence < startSequence || results.has(key)) continue;
      results.set(key, step.transition);
    }
  }
  return [...results.values()];
}

export function getActiveParallelViews(model, activeStates, options = {}) {
  if (!model) return [];
  const exitingStates = options.exitingStates || [];
  const exitedParallelKeys = new Set(options.exitedParallelKeys || []);
  const current = new Set(activeStates || []);
  const views = new Map();
  // Include recently exited states ONLY for a proven transition leaving the
  // enclosing Parallel; a normal within-lane transition is not cancellation.
  for (const state of [...new Set([...current, ...exitingStates])]) {
    const matches = model.states.get(state) || model.containerStates?.get(state) || [];
    if (matches.length !== 1) continue;
    const { context, group } = matches[0];
    for (const parallel of enclosingParallels(context, group.id)) {
      if (!current.has(state) && !exitedParallelKeys.has(parallel.key)) continue;
      if (!views.has(parallel.key))
        views.set(parallel.key, { ...parallel, lanes: new Map(), exiting: exitedParallelKeys.has(parallel.key) });
      const view = views.get(parallel.key);
      if (group.id === parallel.node.id) continue;
      const laneId = parallel.lane?.id || "";
      const lane = view.lanes.get(laneId) || {
        id: laneId,
        name: parallel.lane?.data?.label || "Lane",
        states: [],
        previouslyActive: [],
        status: "pending",
      };
      if (current.has(state)) lane.states.push(state);
      else lane.previouslyActive.push(state);
      view.lanes.set(laneId, lane);
    }
  }
  return [...views.values()].map((view) => {
    // Display the complete lane list, including lanes not entered yet.
    for (const node of view.context.document.containers || []) {
      if (node.type === "parallelLane" && node.parentId === view.node.id && !view.lanes.has(node.id)) {
        view.lanes.set(node.id, {
          id: node.id,
          name: node.data?.label || "Lane",
          states: [],
          previouslyActive: [],
          status: "pending",
        });
      }
    }
    const structuralOrder = new Map(
      (view.context.document.containers || [])
        .filter((node) => node.type === "parallelLane" && node.parentId === view.node.id)
        .map((node, index) => [node.id, index]),
    );
    const lanes = [...view.lanes.values()]
      .sort((a, b) =>
        (structuralOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
          (structuralOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER) ||
        a.id.localeCompare(b.id),
      )
      .map((lane) => ({
        ...lane,
        status: lane.states.length ? "active" : view.exiting ? "exiting" : "pending",
      }));
    return { ...view, lanes };
  });
}

/** Choose one stable camera owner. Concurrent sibling activity must not change
 * the whole-Parallel key, nor the selected lane's camera target. The caller
 * resolves runtime state IDs against its loaded, invocation-qualified model. */
export function parallelCameraPlan(views, selection, tabId, resolveStateIds) {
  const visible = (views || []).filter(
    (view) => !view.exiting && view.context.document.tab.id === tabId,
  ).sort((a, b) => {
    const depth = (view) => {
      let ancestor = view.context;
      let n = 0;
      while (ancestor.parent) { n += 1; ancestor = ancestor.parent; }
      return n + ancestorContainers(view.context, view.node.id).length;
    };
    return depth(a) - depth(b);
  });
  // The selected lane might be executing in a sub-SM tab. In that case
  // project just its states into the current document; never follow siblings.
  const selectedView = (views || []).find((view) => !view.exiting && view.key === selection?.parallelKey);
  const selectedLane = selectedView?.lanes.find((item) => item.id === selection?.laneId);
  if (selectedLane && selectedView.context.document.tab.id !== tabId) {
    const states = [...new Set(selectedLane.states || [])].sort();
    const ids = [...new Set(states.flatMap((state) => resolveStateIds(state) || []))];
    return {
      view: selectedView,
      lane: selectedLane,
      cameraIds: ids,
      key: `lane:${selectedView.key}:${selectedLane.id}:${tabId}:${states.join("|")}`,
    };
  }
  const view = visible.find((item) => item.key === selection?.parallelKey) || visible[0];
  if (!view) {
    // The user manually opened another document while the parent Parallel is
    // active. Keep this tab stationary rather than following sibling events.
    const elsewhere = (views || []).find((item) => !item.exiting);
    return elsewhere ? {
      view: elsewhere,
      lane: null,
      cameraIds: [],
      key: `parallel:${elsewhere.key}:other-tab:${tabId}`,
    } : null;
  }
  const lane = selection?.parallelKey === view.key
    ? view.lanes.find((item) => item.id === selection?.laneId)
    : null;
  if (!lane) {
    return {
      view,
      lane: null,
      cameraIds: [view.node.id],
      key: `parallel:${view.key}`,
    };
  }
  const stateIds = [...new Set(lane.states || [])].sort();
  const cameraIds = [...new Set(stateIds.flatMap((state) => resolveStateIds(state) || []))];
  return {
    view,
    lane,
    cameraIds: cameraIds.length ? cameraIds : [lane.id || view.node.id],
    key: `lane:${view.key}:${lane.id}:${tabId}:${stateIds.join("|")}`,
  };
}

/** A brief empty active-state set between callbacks is not proof that a
 * Parallel exited. Keep the last camera owner until a verified exit or a
 * state outside the Parallel takes over. */
export function retainParallelCameraPlan(current, previous, exitingKeys, activeStates, model, status) {
  if (current) return current;
  if (!previous || status !== "RUNNING" || (exitingKeys || []).includes(previous.view.key)) return null;
  if (!(activeStates || []).length) return previous;
  let hasUnresolved = false;
  const stillInside = activeStates.some((state) => {
    const matches = model?.states.get(state) || model?.containerStates?.get(state) || [];
    if (matches.length !== 1) {
      // A child tab may not be compiled yet. Do not release the Parallel
      // lock merely because an invocation-qualified state is unresolved.
      hasUnresolved = true;
      return false;
    }
    return enclosingParallels(matches[0].context, matches[0].group.id)
      .some((parallel) => parallel.key === previous.view.key);
  });
  return stillInside || hasUnresolved ? previous : null;
}

/** Check the actual source/target hierarchy. Only a transition with a source
 * inside a Parallel and a target outside it cancels sibling lanes. */
export function getExitedParallelKeys(model, transitions = []) {
  if (!model) return [];
  const result = new Set();
  for (const edge of transitions || []) {
    const sources = model.states.get(edge.source) || model.containerStates?.get(edge.source) || [];
    const targets = model.states.get(edge.target) || model.containerStates?.get(edge.target) || [];
    if (sources.length !== 1 || targets.length !== 1) continue;
    const sourceParallels = enclosingParallels(sources[0].context, sources[0].group.id);
    const targetKeys = new Set(enclosingParallels(targets[0].context, targets[0].group.id).map((view) => view.key));
    for (const from of sourceParallels) if (!targetKeys.has(from.key)) result.add(from.key);
  }
  return [...result];
}

/** Proven invocation-scoped Parallel ownership for a runtime state. A short
 * skill/event name must never be used as a lane identifier. */
export function runtimeParallelKeysForState(model, state) {
  if (!model || !state) return [];
  return [...new Set(parallelOwnersOfState(model, state).map((owner) => owner.key))];
}

/** A recorded exit of the Parallel container itself proves that every lane
 * has exited, even if the transition feed did not resolve its exit target.
 * Exiting an ordinary compound, wrapper or skill does NOT prove this. */
export function runtimeParallelKeysForExplicitContainerExit(model, state) {
  const id = canonicalRuntimeId(state);
  const matches = model?.containerStates?.get(id) || [];
  if (matches.length !== 1) return [];
  const { context, group } = matches[0];
  const node = context.document.byId.get(group.id);
  return node?.type === "parallel" ? [parallelKey({ node, context })] : [];
}

/** Possible emitting skills recorded at the moment a send was observed.
 * This is a set of candidates, NOT a claim that any one lane sent the event. */
export function possibleRuntimeSourcesForSkillEvent(eventName, activeStates = []) {
  const skill = String(eventName || "").split(".")[0];
  if (!skill) return [];
  return [...new Set(activeStates)].filter((state) => canonicalRuntimeId(state).split("#")[0] === skill);
}

/** Two same-class skills in separate lanes may emit the same event. We cannot
 * identify the emitting lane, but when EVERY plausible source is within one
 * Parallel, the pending event can safely be tied to that Parallel invocation.
 * This does not claim an exact source or enable source-specific dispatch. */
export function commonParallelKeysForEmittedSkillEvent(model, eventName, activeStates = []) {
  if (!model) return [];
  const matchingStates = possibleRuntimeSourcesForSkillEvent(eventName, activeStates);
  if (!matchingStates.length) return [];
  const owners = matchingStates.map((state) => runtimeParallelKeysForState(model, state));
  return owners[0].filter((key) => owners.every((keys) => keys.includes(key)));
}

/** Classify one recorded exit transition against the compiled SCXML hierarchy.
 * When the target is outside a Parallel, ALL active states owned by that
 * Parallel are cancelled (including siblings waiting in Manual Events mode).
 * Unknown/ambiguous endpoints never prove an exit. */
export function classifyConfirmedParallelExit(model, transition, activeStates = []) {
  const exitedParallelKeys = getExitedParallelKeys(model, transition ? [{
    source: canonicalRuntimeId(transition.source),
    target: canonicalRuntimeId(transition.target),
  }] : []);
  if (!exitedParallelKeys.length) return { exitedParallelKeys: [], cancelledStates: [] };
  const exited = new Set(exitedParallelKeys);
  const cancelledStates = [...new Set(activeStates)].filter((state) =>
    parallelOwnersOfState(model, state).some((owner) => exited.has(owner.key)));
  return { exitedParallelKeys, cancelledStates };
}

/** Pending manual completion events belong to the invocation that emitted
 * them, not merely to an event name (which may also be used outside a lane).
 * Never release a cancelled sibling's pending completion on Manual -> Auto. */
export function prunePendingManualEventsForParallelExit(events, exitedParallelKeys, resolveStateKeys = () => []) {
  if (!exitedParallelKeys?.length || !events?.length) return events;
  const exited = new Set(exitedParallelKeys);
  return events.filter((entry) => {
    const keys = entry.parallelKeys?.length ? entry.parallelKeys : (entry.sourceState ? resolveStateKeys(entry.sourceState) : []);
    if (keys.some((key) => exited.has(key))) return false;
    // An ambiguous same-name event can have several possible emitters. It is
    // safe to discard only when EVERY recorded candidate belongs to an exited
    // Parallel. Otherwise an unrelated active skill could still own it.
    const candidates = entry.possibleSourceStates || [];
    return !candidates.length || !candidates.every((state) =>
      resolveStateKeys(state).some((key) => exited.has(key)));
  });
}

/** A recorded state exit invalidates its pending completion even if no
 * source/target transition could be resolved. For an ambiguous same-name send,
 * keep it until all possible emitting skills have exited. */
/** A manual fire_event acknowledgement may arrive after the next skill has
 * emitted the SAME event name. Consume only entries present when the HTTP
 * request was issued, never newer Ready records. Entries are immutable objects
 * in the Run queue; reference identity denotes one observed occurrence. */
export function consumePendingManualEventsForDispatch(currentEvents, dispatchedEntries = []) {
  if (!dispatchedEntries.length) return currentEvents;
  const dispatched = new Set(dispatchedEntries);
  return currentEvents.filter((entry) => !dispatched.has(entry));
}

export function prunePendingManualEventsForStateExit(events, exitedState, remainingActiveStates = []) {
  if (!events?.length || !exitedState) return events;
  const active = new Set(remainingActiveStates);
  return events.filter((entry) => {
    if (entry.sourceState) return entry.sourceState !== exitedState;
    const candidates = entry.possibleSourceStates || [];
    return !candidates.length || candidates.some((state) => active.has(state));
  });
}

/** The earliest entered invocation wins; other parallel lanes remain tracked
 * without stealing navigation. 'states' MUST be in WebSocket entry order. */
export function firstActiveSubMachine(model, states, parallelKeyFilter = null) {
  if (!model) return null;
  for (const state of states || []) {
    const wrappers = model.wrappers.filter(
      (wrapper) => state.length > wrapper.suffix.length && state.endsWith(wrapper.suffix),
    );
    wrappers.sort((a, b) => a.suffix.length - b.suffix.length);
    for (const wrapper of wrappers) {
      const parallel = parallelOf(wrapper.context, wrapper.group.id);
      if (parallelKeyFilter && parallel?.key !== parallelKeyFilter) continue;
      return { wrapper, parallel };
    }
  }
  return null;
}

/** Only a proven ROOT final state may stop the whole engine. A terminal
 * emitted by a final node inside a Parallel lane must not stop its siblings.
 */
export function isRootTerminalState(workflow, state) {
  const full = String(state || "").trim();
  if (!full || !workflow?.nodes) return false;
  const identity = (value) => {
    const text = String(value || "").trim();
    const index = text.indexOf("#");
    const name = index < 0 ? text : text.slice(0, index);
    return `${name.split(".").at(-1)}${index < 0 ? "" : text.slice(index)}`;
  };
  const matches = workflow.nodes.filter((node) => {
    const name = String(node.data?.fullSkillName || node.data?.label || "");
    const base = name.split("#")[0].split(".").at(-1).toLowerCase();
    const final = node.data?.isFinal || ["end", "fatal"].includes(base);
    return (
      node.type === "custom" &&
      final &&
      [node.data?.scxmlStateId, node.data?.fullSkillName, node.data?.label].some(
        (value) => identity(value) === identity(full),
      )
    );
  });
  return matches.length === 1 && !matches[0].parentId;
}

/**
 * Offline Replay has a transition log rather than the live engine's authoritative
 * active-state set. Project only *recorded, Rust-resolved* targets into lane
 * previews: an unseen lane has no skill label. Never invent active skills.
 * Maintain one snapshot per resolved transition, with structural sharing for
 * unchanged parallel views. The same user-facing lane names and identities are
 * taken from the original editor graph as the live parallel presentation.
 */
export function buildOfflineParallelFrames(steps = [], contexts = [], firstEntry = null, stateEvents = []) {
  const byTab = new Map((contexts || []).map((context) => [
    context.tabId,
    {
      context,
      byId: new Map((context.nodes || []).map((node) => [node.id, node])),
    },
  ]));
  const ownerOf = (tabId, id) => {
    const document = byTab.get(tabId);
    if (!document || !id) return null;
    const { byId } = document;
    let node = byId.get(id);
    let lane = null;
    let guard = 0;
    while (node && guard++ < byId.size) {
      if (node.type === "parallelLane") lane = node;
      if (node.type === "parallel" && lane) {
        return { parallel: node, lane, document, key: `${tabId}:${node.id}`, tabId };
      }
      node = byId.get(node.parentId);
    }
    return null;
  };

  // Legacy logs record an explicit first OnEntry even before the first
  // transition. Use it only when it uniquely identifies a skill inside one
  // lane; identical skill names across lanes are intentionally ambiguous.
  // This is not an inference that every lane entered its initial state.
  let active = null;
  const firstState = String(firstEntry?.state || "").trim();
  const firstLine = Number(firstEntry?.line);
  const firstTransitionLine = Number(steps?.[0]?.line);
  if (firstState && (!Number.isFinite(firstLine) || !Number.isFinite(firstTransitionLine) || firstLine <= firstTransitionLine)) {
    const candidates = [];
    for (const [tabId, document] of byTab) {
      for (const node of document.context.nodes || []) {
        if (node.type !== "custom" || ![
          node.data?.scxmlStateId, node.data?.fullSkillName, node.data?.label,
        ].some((name) => String(name || "").trim() === firstState)) continue;
        const owner = ownerOf(tabId, node.id);
        if (owner) candidates.push({ owner, node });
      }
    }
    if (candidates.length === 1) {
      const { owner, node } = candidates[0];
      const hierarchy = [];
      let parent = owner.document.byId.get(node.parentId);
      let guard = 0;
      while (parent && guard++ < owner.document.byId.size) {
        if (["compound", "submachine"].includes(parent.type)) hierarchy.push({
          id: parent.id, name: parent.data?.label || parent.id, type: parent.type,
        });
        if (parent.id === owner.parallel.id) break;
        parent = owner.document.byId.get(parent.parentId);
      }
      active = {
        key: owner.key, tabId: owner.tabId, parallelId: owner.parallel.id,
        name: owner.parallel.data?.label || owner.parallel.id,
        lanes: (owner.document.context.nodes || [])
          .filter((lane) => lane.type === "parallelLane" && lane.parentId === owner.parallel.id)
          .map((lane) => ({
            id: lane.id, name: lane.data?.label || lane.id,
            skill: lane.id === owner.lane.id ? firstState : "",
            targetNodeId: lane.id === owner.lane.id ? node.id : null,
            lastEdgeId: null,
            hierarchy: lane.id === owner.lane.id ? hierarchy.reverse() : [],
            confirmed: lane.id === owner.lane.id,
            uncertain: false,
          })),
      };
    }
  }
  // Rust preserves every observed OnEntry/OnExit with its original log
  // line. A legacy firstEntry can establish only one lane; concurrent initial
  // skills need their own observations, independent of the followed camera.
  const entriesByState = new Map();
  for (const [tabId, document] of byTab) {
    for (const node of document.context.nodes || []) {
      if (node.type !== "custom") continue;
      const owner = ownerOf(tabId, node.id);
      if (!owner) continue;
      for (const name of new Set([
        node.data?.scxmlStateId, node.data?.fullSkillName, node.data?.label,
      ].map((value) => String(value || "").trim()).filter(Boolean))) {
        if (!entriesByState.has(name)) entriesByState.set(name, []);
        entriesByState.get(name).push({ owner, node });
      }
    }
  }
  const eventOwner = (state) => {
    const candidates = entriesByState.get(String(state || "").trim()) || [];
    return candidates.length === 1 ? candidates[0] : null;
  };
  const startParallel = (owner) => ({
    key: owner.key,
    tabId: owner.tabId,
    parallelId: owner.parallel.id,
    name: owner.parallel.data?.label || owner.parallel.id,
    lanes: (owner.document.context.nodes || [])
      .filter((lane) => lane.type === "parallelLane" && lane.parentId === owner.parallel.id)
      .map((lane) => ({
        id: lane.id, name: lane.data?.label || lane.id,
        skill: "", targetNodeId: null, lastEdgeId: null,
        hierarchy: [], confirmed: false, uncertain: false,
      })),
  });
  const hierarchyFor = (owner, node) => {
    const hierarchy = [];
    let parent = owner.document.byId.get(node.parentId);
    let guard = 0;
    while (parent && guard++ < owner.document.byId.size) {
      if (["compound", "submachine"].includes(parent.type)) hierarchy.push({
        id: parent.id, name: parent.data?.label || parent.id, type: parent.type,
      });
      if (parent.id === owner.parallel.id) break;
      parent = owner.document.byId.get(parent.parentId);
    }
    return hierarchy.reverse();
  };
  const applyStateEvent = (event) => {
    const match = eventOwner(event?.state);
    if (!match) return; // Never guess from an ambiguous skill label.
    const { owner, node } = match;
    if (event.kind === "entered") {
      if (!active || active.key !== owner.key) active = startParallel(owner);
      active = {
        ...active,
        lanes: active.lanes.map((lane) => lane.id === owner.lane.id ? {
          ...lane,
          skill: String(event.state), targetNodeId: node.id,
          hierarchy: hierarchyFor(owner, node), confirmed: true, uncertain: false,
        } : lane),
      };
    } else if (event.kind === "exited" && active?.key === owner.key) {
      // A log without an exit retains its last observed skill. An explicit
      // exit clears only that skill, not a sibling lane or the whole Parallel.
      active = {
        ...active,
        lanes: active.lanes.map((lane) =>
          lane.id === owner.lane.id && lane.targetNodeId === node.id
            ? { ...lane, skill: "", targetNodeId: null, hierarchy: [], confirmed: false }
            : lane),
      };
    }
  };
  let stateEventIndex = 0;
  const orderedEvents = (stateEvents || []).filter((event) =>
    Number.isFinite(Number(event?.line)) && Number(event.line) > 0,
  ).sort((a, b) => Number(a.line) - Number(b.line));
  const frames = [];
  const stepScopes = [];
  for (const step of steps || []) {
    // Only recorded observations at or before this transition belong in
    // its historical frame. Looking ahead would invent concurrent activity.
    const stepLine = Number(step?.line);
    while (Number.isFinite(stepLine) && stateEventIndex < orderedEvents.length &&
        Number(orderedEvents[stateEventIndex].line) <= stepLine) {
      applyStateEvent(orderedEvents[stateEventIndex]);
      stateEventIndex += 1;
    }
    const source = ownerOf(step?.tabId, step?.sourceNodeId);
    const target = ownerOf(step?.tabId, step?.targetNodeId);
    const scope = source || target;
    stepScopes.push(scope ? {
      parallelKey: scope.key, laneId: scope.lane.id,
      laneName: scope.lane.data?.label || scope.lane.id,
    } : null);

    // A transition from a lane to outside its Parallel exits the entire
    // Parallel. Another lane must not remain falsely active afterward.
    if (step?.resolved && source && (!target || source.key !== target.key)) active = null;

    if (target && step?.resolved) {
      if (!active || active.key !== target.key) {
        const lanes = (target.document.context.nodes || [])
          .filter((node) => node.type === "parallelLane" && node.parentId === target.parallel.id)
          .map((lane) => ({
            id: lane.id,
            name: lane.data?.label || lane.id,
            skill: "",
            targetNodeId: null,
            lastEdgeId: null,
            hierarchy: [],
            confirmed: false,
            uncertain: false,
          }));
        active = {
          key: target.key,
          tabId: target.tabId,
          parallelId: target.parallel.id,
          name: target.parallel.data?.label || target.parallel.id,
          lanes,
        };
      }
      active = {
        ...active,
        lanes: active.lanes.map((lane) => {
          if (lane.id !== target.lane.id) {
            // A transition from an active lane may replace only that lane's
            // last confirmed edge. Other lanes retain their own evidence.
            if (source?.key === target.key && source.lane.id === lane.id && step.edgeId) {
              return { ...lane, lastEdgeId: step.edgeId };
            }
            return lane;
          }
          const targetNode = target.document.byId.get(step.targetNodeId);
          const hierarchy = [];
          let parentNode = target.document.byId.get(targetNode?.parentId);
          let depth = 0;
          while (parentNode && depth++ < target.document.byId.size) {
            if (["compound", "submachine"].includes(parentNode.type)) hierarchy.push({
              id: parentNode.id,
              name: parentNode.data?.label || parentNode.id,
              type: parentNode.type,
            });
            if (parentNode.id === target.parallel.id) break;
            parentNode = target.document.byId.get(parentNode.parentId);
          }
          return {
            ...lane,
            hierarchy: hierarchy.reverse(),
            targetNodeId: step.targetNodeId,
            skill: targetNode?.data?.fullSkillName || targetNode?.data?.label || step.target || lane.skill,
            uncertain: false,
            // A recorded transition target is not proof that an inner skill
            // entered if the target is a Compound or sourced sub-SM.
            confirmed: Boolean(targetNode && !["compound", "parallel", "submachine"].includes(targetNode.type)),
            lastEdgeId: source?.key === target.key && source.lane.id === target.lane.id && step.edgeId
              ? step.edgeId : lane.lastEdgeId,
          };
        }),
      };
    } else if (active && !step?.resolved && scope?.key === active.key) {
      active = {
        ...active,
        lanes: active.lanes.map((lane) => lane.id === scope.lane.id ?
          { ...lane, confirmed: false, uncertain: true } : lane),
      };
    }
    frames.push(active);
  }
  return { frames, stepScopes };
}
