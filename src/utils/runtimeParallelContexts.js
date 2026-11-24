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
      skill: state || (lane.previouslyActive?.at(-1) || "No confirmed active skill"),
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

/** Never use events after the selected frame. Only surface an older transition
 * when the entry into the current invocation of the parallel is recorded.
 * A prior invocation of the same parallel must not bleed into this run. */
export function lastConfirmedParallelLaneTransitions(model, views, frames, frame) {
  if (!model || !frame?.stateEntryHistory || !frames?.length) return [];
  const cursorSequence = Number(frame.sequence);
  if (!Number.isFinite(cursorSequence)) return [];
  const laneOwners = new Map();
  for (const view of views || []) {
    if (view.exiting) continue;
    const parallelId = canonicalRuntimeId(view.node.data?.scxmlStateId || view.node.data?.label || view.node.id) + view.context.suffix;
    const entry = [...frame.stateEntryHistory].reverse().find((item) => canonicalRuntimeId(item.state) === parallelId);
    if (!entry || !Number.isFinite(Number(entry.sequence))) continue;
    for (const lane of view.lanes) if (lane.id) {
      laneOwners.set(`${view.key}:${lane.id}`, Number(entry.sequence));
    }
  }
  if (!laneOwners.size) return [];
  const results = new Map();
  for (let index = frames.length - 1; index >= 0 && results.size < laneOwners.size; index -= 1) {
    const step = frames[index];
    const sequence = Number(step.sequence);
    if (!step.transition || !Number.isFinite(sequence) || sequence > cursorSequence) continue;
    const sourceId = canonicalRuntimeId(step.transition.source);
    const matches = model.states.get(sourceId) || model.containerStates?.get(sourceId) || [];
    if (matches.length !== 1) continue;
    const owner = parallelOf(matches[0].context, matches[0].group.id);
    if (!owner?.lane) continue;
    const key = `${owner.key}:${owner.lane.id}`;
    const startSequence = laneOwners.get(key);
    if (startSequence == null || sequence < startSequence || results.has(key)) continue;
    results.set(key, step.transition);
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
    const lanes = [...view.lanes.values()].map((lane) => ({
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
 * previews: an unseen lane is Awaiting update, never an invented active skill.
 * Maintain one snapshot per resolved transition, with structural sharing for
 * unchanged parallel views. The same user-facing lane names and identities are
 * taken from the original editor graph as the live parallel presentation.
 */
export function buildOfflineParallelFrames(steps = [], contexts = []) {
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

  let active = null;
  const frames = [];
  const stepScopes = [];
  for (const step of steps || []) {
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
            skill: "Awaiting update",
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
