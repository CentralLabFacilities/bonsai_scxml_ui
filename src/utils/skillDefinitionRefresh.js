/** Keep editor identity separate from skill API data: a refresh must not remount the canvas. */
export function getRefreshableSkillNodeIds(nodes = []) {
  return nodes
    .filter(
      (node) =>
        node.type === "custom" &&
        !node.data?.isSkillClone &&
        !node.data?.isStateClone &&
        String(node.data?.fullSkillName || "").trim(),
    )
    .map((node) => node.id);
}

/**
 * Update supplied exit descriptors without throwing away connected or explicitly
 * configured transitions when a running skill installation changes its API.
 * Unused API-removed events disappear; used events stay available for inspection
 * and SCXML round trips instead of silently losing their handle.
 */
export function reconcileRefreshedSkillEvents(previous = [], requested = [], linkedHandles = []) {
  const oldById = new Map(previous.filter((entry) => entry?.id).map((entry) => [entry.id, entry]));
  const used = new Set(linkedHandles);
  const result = [];
  const seen = new Set();
  const append = (id, description, retired = false) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    const old = oldById.get(id);
    result.push({
      ...old,
      id,
      description: description ?? old?.description ?? "",
      selectedPackage: old?.selectedPackage || "",
      selectedSkill: old?.selectedSkill || "",
      target: old?.target ?? null,
      cond: old?.cond || "",
      assignments: old?.assignments || [],
      assignLocation: old?.assignLocation || "",
      assignExpr: old?.assignExpr || "",
      ...(retired ? { definitionMissing: true } : { definitionMissing: false }),
    });
  };
  requested.forEach((entry) => append(entry?.event, entry?.description || ""));
  append("fatal");
  append("*");
  previous.forEach((old) => {
    if (!old?.id || seen.has(old.id)) return;
    const hasSettings = Boolean(
      old.target ||
      old.cond ||
      old.assignLocation ||
      old.assignExpr ||
      old.selectedPackage ||
      old.selectedSkill ||
      old.assignments?.length,
    );
    if (used.has(old.id) || hasSettings || old.id.includes("*")) {
      append(old.id, old.description, true);
    }
  });
  return result;
}

/**
 * ReactFlow slot handles contain the array index, not just the key. Keep old
 * indices stable on an API refresh, or existing edges suddenly attach to a
 * different slot when a new request is inserted ahead of them.
 */
export function reconcileRefreshedSlotRequests(
  previous = [],
  requested = [],
  normalizeType = (type) => String(type || "").trim(),
) {
  const used = new Set();
  const configured = requested.map((slot, index) => ({ slot, index }));
  const matched = previous.map((old) => {
    const entry = configured.find(
      ({ slot, index }) =>
        !used.has(index) && slot?.key === old?.key && normalizeType(slot?.type) === normalizeType(old?.type),
    );
    if (!entry) {
      // Retaining a removed declaration preserves its handle index and
      // existing SCXML binding until a user explicitly disconnects it.
      return { ...old, definitionMissing: true };
    }
    used.add(entry.index);
    return {
      ...entry.slot,
      key: entry.slot?.key || "",
      type: entry.slot?.type || "Unknown",
      description: entry.slot?.description ?? old?.description ?? "",
      path: old?.path || "",
      inherited: old?.inherited || null,
      definitionMissing: false,
    };
  });
  configured.forEach(({ slot, index }) => {
    if (used.has(index)) return;
    matched.push({
      ...slot,
      key: slot?.key || "",
      type: slot?.type || "Unknown",
      description: slot?.description || "",
      path: "",
      inherited: null,
      definitionMissing: false,
    });
  });
  return matched;
}

/**
 * A parameter supplied explicitly by the editor is not necessarily in a base
 * definition. It stays in the manual section even when reinspection requests
 * it, and stays in the SCXML when the API does not request it.
 * `unused` is trusted only for a successful, complete inspection response.
 */
export function reconcileRefreshedSkillParameters(currentParams = [], requestedParams = []) {
  const requested = Array.isArray(requestedParams) ? requestedParams : [];
  const existing = new Map((currentParams || []).filter((entry) => entry?.key).map((entry) => [entry.key, entry]));
  const result = [];
  const seen = new Set();
  for (const definition of requested) {
    const key = String(definition?.key || "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const previous = existing.get(key);
    result.push({
      ...definition,
      key,
      type: definition.type || previous?.type || "Unknown",
      required: Boolean(definition.required),
      description: definition.description ?? previous?.description ?? "",
      expr: previous?.expr ?? "",
      manual: Boolean(previous?.manual),
      unused: false,
    });
  }
  for (const previous of currentParams || []) {
    if (!previous?.manual || !previous?.key || seen.has(previous.key)) continue;
    result.push({ ...previous, unused: true });
    seen.add(previous.key);
  }
  return result;
}

/** Only a fresh successful inspection may authorize destructive interface cleanup. */
export function removedSkillInterfaceKeys(previous = [], requested = []) {
  if (!Array.isArray(requested)) return new Set();
  const available = new Set(requested.map((entry) => String(entry?.key ?? entry?.event ?? entry?.id ?? "")));
  return new Set((previous || [])
    .filter((entry) => !entry?.definitionMissing)
    .map((entry) => String(entry?.key ?? entry?.id ?? ""))
    .filter((key) => key && key !== "*" && key !== "fatal" && !available.has(key)));
}

/** Only successfully inspected, supplied parameters can be diagnosed as unused. */
export function importedManualParameterStatus(key, baseParams, requestedParams, inspectionSucceeded) {
  const manual = Array.isArray(baseParams) && !baseParams.some((param) => param?.key === key);
  return {
    manual,
    unused: manual && inspectionSucceeded && Array.isArray(requestedParams)
      ? !requestedParams.some((param) => param?.key === key)
      : null,
  };
}

/** A manually added key is intentional even if its value is empty. */
export function getConfiguredSkillParameters(parameterList = []) {
  const params = {};
  for (const param of parameterList || []) {
    if (!param?.key) continue;
    const expr = param.expr;
    if (!param.manual && (expr === undefined || expr === null || String(expr).trim() === "")) continue;
    params[param.key] = expr ?? "";
  }
  return params;
}
