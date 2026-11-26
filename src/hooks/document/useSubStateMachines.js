import { useCallback, useLayoutEffect, useRef } from "react";
import { isTauri, saveFile } from "../../tauri-client.js";
import { reserveSubmachineStateName } from "../../utils/libraryInitialState.js";
import { useFeedback } from "../../components/ui/index.js";
import { attachFileProblemsToNodes, notifyFileValidationErrors, validateFileLocalScxml } from "../../utils/fileLocalScxmlValidation.js";
import { reconcileWorkflowInterface } from "../../utils/workflowInterface.js";
import { getNodeId } from "../../utils/editorGeometry";
import {
  ensureSharedEditorInstanceIds,
  normalizeSharedScxmlStateIdentity,
  prepareGraphForScxml,
} from "../../utils/editorScxml";
import { serializeEditorGraphWithRust } from "../../utils/scxmlRustExport";
import {
  getWorkflowFileKey,
  inspectWorkflowForEditorSource,
  projectWorkflowInspectionForEditor,
} from "../../utils/workflowLoader";
import { traceRuntimeHistory } from "../../utils/runtimeSnapshotNavigation.js";

const IS_DESKTOP = isTauri();

const normalizeFsPath = (value) =>
  String(value || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");

const joinFsPath = (directory, fileName) => {
  const dir = normalizeFsPath(directory);
  return dir ? `${dir}/${fileName}` : fileName;
};

const getSymbolicBehaviorSource = (filePath, behaviorDirectories = []) => {
  const normalizedFile = normalizeFsPath(filePath);
  const matches = (behaviorDirectories || [])
    .map((entry) => ({
      entry,
      root: normalizeFsPath(entry?.resolvedPath || entry?.path),
    }))
    .filter(
      ({ entry, root }) => entry?.key && root && (normalizedFile === root || normalizedFile.startsWith(`${root}/`)),
    )
    .sort((a, b) => b.root.length - a.root.length);

  if (matches.length === 0) return normalizedFile;

  const { entry, root } = matches[0];
  const relative = normalizedFile.slice(root.length).replace(/^\/+/, "");
  const key = String(entry.key).trim().toUpperCase();
  return relative ? `\${${key}}/${relative}` : `\${${key}}`;
};

const DEFAULT_CHILD_DATA_MODEL = [{ id: "#_STATE_PREFIX", expr: "'de.unibi.citec.clf.bonsai.skills.'" }];

const buildEmptySubMachineXml = () => `<?xml version="1.0" encoding="UTF-8"?>
<scxml xmlns="http://www.w3.org/2005/07/scxml"
       xmlns:editor="http://bonsai.cit-ec.uni-bielefeld.de/editor"
       version="1.0">
    <datamodel>
        <data id="#_STATE_PREFIX" expr="'de.unibi.citec.clf.bonsai.skills.'"/>
    </datamodel>
</scxml>
`;

const writeNewSubMachineFile = async ({ filePath, nodes = [], edges = [] }) => {
  if (!IS_DESKTOP) return { success: true, filePath };

  let xml = buildEmptySubMachineXml();
  if (nodes.length > 0) {
    // Creating a populated Sub-SM is a persisted semantic operation. In
    // desktop mode Rust is authoritative, so serialization errors abort the
    // creation instead of writing independently-generated JavaScript XML.
    xml = await serializeEditorGraphWithRust({
      nodes,
      edges,
      globalDataModel: DEFAULT_CHILD_DATA_MODEL,
      manualSlots: [],
    });
  }

  const result = await saveFile(xml, filePath, null);
  if (!result?.success) {
    throw new Error(result?.error || "The sub-state-machine file could not be created.");
  }

  return {
    success: true,
    filePath: result.path || filePath,
    fileName: result.file_name || filePath.split(/[\\/]/).pop(),
    fileVersion: result.fileVersion,
  };
};

const getSelectionBoundingBox = (selectedList) => {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  selectedList.forEach((node) => {
    const x = node.position.x;
    const y = node.position.y;
    const width = node.style?.width || 180;
    const height = node.style?.height || 80;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + width);
    maxY = Math.max(maxY, y + height);
  });

  return { minX, minY, maxX, maxY };
};

const buildInheritedGlobalsForChild = (inheritedGlobals, parentDataModel, parentName) => {
  const inherited = [];
  const seen = new Set();

  (inheritedGlobals || []).forEach((parameter) => {
    if (!String(parameter.id || "").startsWith("_")) return;
    if (seen.has(parameter.id)) return;
    seen.add(parameter.id);
    inherited.push(parameter);
  });

  (parentDataModel || []).forEach((parameter) => {
    if (!String(parameter.id || "").startsWith("_")) return;
    if (seen.has(parameter.id)) return;
    seen.add(parameter.id);
    inherited.push({
      ...parameter,
      inheritedFrom: parentName || "Parent",
    });
  });

  return inherited;
};

export function useSubStateMachines({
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
  onStateMachineLoadStart,
  onStateMachineLoadEnd,
  onExternalRevalidate,
}) {
  const { notify } = useFeedback();
  const activeTabIdRef = useRef(activeTabId);
  useLayoutEffect(() => { activeTabIdRef.current = activeTabId; }, [activeTabId]);
  const mappingEpoch = useRef(0);
  const mappingKey = JSON.stringify(behaviorDirectories || []);
  useLayoutEffect(() => {
    mappingEpoch.current += 1;
    return () => {
      mappingEpoch.current += 1;
    };
  }, [mappingKey]);

  const hydrateSubMachineInheritedSlots = async (targetNodes, parentFilePath = null, edges = []) => {
    return Promise.all(
      (targetNodes || []).map(async (node) => {
        if (node.type !== "submachine" || !node.data?.src) {
          return node;
        }

        try {
          const loaded = await inspectWorkflowForEditorSource({
            src: node.data.src,
            directories: behaviorDirectories,
            currentFilePath: parentFilePath,
          });
          // Slot access (read/write) and datatypes of inherited slots come from
          // the projected child's skill nodes; the inspection DTO alone cannot
          // provide them, so edges stay hidden without this projection.
          const parsed = await projectWorkflowInspectionForEditor(loaded, { fetchSkillData, getNodeId });
          return reconcileWorkflowInterface(node, loaded, { edges, childNodes: parsed.nodes });
        } catch (error) {
          console.warn(`Could not inspect inheritSlot declarations for ${node.data.src}:`, error);
          return reconcileWorkflowInterface(node, null, { state: "unreadable", error });
        }
      }),
    );
  };

  const handleOpenSubMachineImpl = async (srcPath, label, options = {}) => {
    if (!srcPath) {
      if (options.runtimeNavigation) traceRuntimeHistory("open.rejected", { reason: "missing-src-path" });
      return false;
    }

    const originTab = getTabSnapshot(activeTabId);
    if (!originTab) {
      if (options.runtimeNavigation) traceRuntimeHistory("open.rejected", { reason: "origin-tab-missing", activeTabId, srcPath });
      return false;
    }
    const epoch = mappingEpoch.current;
    const historyOpen = (stage, details = {}) => {
      if (options.runtimeNavigation) traceRuntimeHistory(stage, {
        originTabId: originTab.id, srcPath, epoch, ...details,
      });
    };
    historyOpen("open.begin", { originFilePath: originTab.filePath || null, label,
      documentGeneration: originTab.documentGeneration,
      fingerprintPresent: originTab.fingerprint != null });

    const fileName = srcPath.split(/[\\/]/).pop();
    const baseName = fileName.replace(/\.(xml|scxml)$/i, "");

    onStateMachineLoadStart?.(label || baseName || "State machine");
    await new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));

    let tabId = `tab-sub-${baseName}`;
    try {
      if (epoch !== mappingEpoch.current) {
        historyOpen("open.rejected", { reason: "behavior-mapping-changed-before-inspection" });
        return false;
      }
      // Inspect first so an already-open tab can be selected without
      // rebuilding its React Flow projection or refetching skill data.
      const inspection = await inspectWorkflowForEditorSource({
        src: srcPath,
        directories: behaviorDirectories,
        currentFilePath: originTab.filePath || null,
      });
      historyOpen("open.inspected", { resolvedFilePath: inspection?.path || null,
        hasContent: Boolean(inspection?.content), mappingCurrent: epoch === mappingEpoch.current });
      if (epoch !== mappingEpoch.current) {
        historyOpen("open.rejected", { reason: "behavior-mapping-changed-after-inspection" });
        return false;
      }
      const resolvedFilePath = inspection.path;
      if (resolvedFilePath) {
        tabId = `tab-sub-${resolvedFilePath}`;
      }

      const resolvedFileKey = getWorkflowFileKey(resolvedFilePath);
      const getExistingChild = () =>
        getTabsSnapshot().find((tab) =>
          resolvedFileKey ? getWorkflowFileKey(tab.filePath) === resolvedFileKey : tab.id === tabId,
        );
      const existingTab = getExistingChild();
      if (options.runtimeNavigation && (activeTabIdRef.current !== originTab.id || options.isNavigationCurrent?.() === false)) {
        historyOpen("open.rejected", { reason: "origin-tab-or-history-request-changed", stage: "after-inspection",
          currentTabId: activeTabIdRef.current, requestCurrent: options.isNavigationCurrent?.() });
        return false;
      }
      if (existingTab) {
        historyOpen("open.use-existing-tab", { tabId: existingTab.id, parentTabId: existingTab.parentTabId || null,
          sourcePath: existingTab.sourcePath || null });
        switchTab(existingTab.id);
        onExternalRevalidate?.();
        return true;
      }

      if (!inspection.content || !inspection.content.includes("<scxml")) {
        throw new Error("The selected file does not contain a valid <scxml> document.");
      }

      // Reconciliation consumes the exact captured disk inspection.
      const parsed = await projectWorkflowInspectionForEditor(inspection, {
        fetchSkillData,
        getNodeId,
      });
      historyOpen("open.projected", { nodeCount: parsed?.nodes?.length ?? 0 });

      const currentTabPatch = (liveOriginSnapshot) => ({
        nodes: liveOriginSnapshot.nodes.map((node) => {
          if (node.type !== "submachine" || String(node.data?.src || "") !== String(srcPath)) {
            return node;
          }

          // parsedNodes are the hydrated child nodes (patch runs at openTab
          // time, after hydration completed) and carry the bubbled
          // grandchild slot usages needed for parent slot edges.
          return reconcileWorkflowInterface(node, inspection, {
            edges: liveOriginSnapshot.edges,
            childNodes: parsedNodes,
          });
        }),
      });
      const parsedNodes = ensureSharedEditorInstanceIds(
        (await hydrateSubMachineInheritedSlots(parsed.nodes, resolvedFilePath, parsed.edges)).map(
          normalizeSharedScxmlStateIdentity,
        ),
      );
      historyOpen("open.hydrated", { nodeCount: parsedNodes.length, mappingCurrent: epoch === mappingEpoch.current });
      if (epoch !== mappingEpoch.current) {
        historyOpen("open.rejected", { reason: "behavior-mapping-changed-during-hydration" });
        return false;
      }

      // Another load may have opened this child during hydration. Keep
      // its live graph and slot metadata instead of applying this load.
      const existingAfterHydration = getExistingChild();
      if (options.runtimeNavigation && (activeTabIdRef.current !== originTab.id || options.isNavigationCurrent?.() === false)) {
        historyOpen("open.rejected", { reason: "origin-tab-or-history-request-changed", stage: "after-hydration",
          currentTabId: activeTabIdRef.current, requestCurrent: options.isNavigationCurrent?.() });
        return false;
      }
      if (existingAfterHydration) {
        historyOpen("open.use-existing-tab", { tabId: existingAfterHydration.id,
          parentTabId: existingAfterHydration.parentTabId || null, stage: "after-hydration" });
        switchTab(existingAfterHydration.id);
        onExternalRevalidate?.();
        return true;
      }

      const inheritedForChild = buildInheritedGlobalsForChild(
        originTab.inheritedGlobalDataModel,
        originTab.globalDataModel,
        originTab.title || originTab.fileName || "Parent",
      );

      const fileValidationProblems = attachFileProblemsToNodes(
        validateFileLocalScxml(inspection.content),
        parsedNodes,
      );
      const newTabObj = {
        id: tabId,
        title: label || baseName,
        fileName: resolvedFilePath?.split(/[\\/]/).pop() || fileName,
        fileHandle: null,
        filePath: resolvedFilePath,
        sourcePath: srcPath,
        diskVersion: inspection.fileVersion,
        diskSource: { src: srcPath, currentFilePath: originTab.filePath || null },
        observedDiskVersion: inspection.fileVersion,
        externalFileState: "current",
        nodes: parsedNodes,
        edges: parsed.edges,
        slotNodes: [],
        slotEdges: [],
        manualSlots: parsed.manualSlots || [],
        fileValidationProblems,
        parentTabId: originTab.id,
        selectedNodeId: null,
        viewport: null,
        inheritedGlobalDataModel: inheritedForChild,
        globalDataModel: parsed.globalDataModel,
      };

      if (options.runtimeNavigation && (activeTabIdRef.current !== originTab.id || options.isNavigationCurrent?.() === false)) {
        historyOpen("open.rejected", { reason: "origin-tab-or-history-request-changed", stage: "before-open-tab",
          currentTabId: activeTabIdRef.current, requestCurrent: options.isNavigationCurrent?.() });
        return false;
      }
      historyOpen("open.tab-commit", { tabId: newTabObj.id, parentTabId: newTabObj.parentTabId,
        expectedGeneration: originTab.documentGeneration });
      const opened = openTab(newTabObj, {
        originTabId: originTab.id,
        originGeneration: originTab.documentGeneration,
        // Runtime navigation must not synchronize metadata into the
        // editor document. A no-op patch preserves the generation and
        // fingerprint guard against edits during the async file load.
        currentTabPatch: options.runtimeNavigation ? () => ({}) : currentTabPatch,
        expectedFingerprint: options.runtimeNavigation ? originTab.fingerprint : undefined,
        // Keep a generic first fit as a fallback for a child whose active
        // execution context cannot be resolved. The Run camera may then
        // apply its own focused (lower) placement when the graph is ready.
        fit: true,
      });
      if (!opened) {
        const currentOrigin = getTabSnapshot(originTab.id);
        historyOpen("open.rejected", { reason: "workflow-tabs-openTab-returned-false",
          currentTabId: activeTabIdRef.current,
          originStillPresent: Boolean(currentOrigin),
          generationUnchanged: currentOrigin?.documentGeneration === originTab.documentGeneration,
          fingerprintUnchanged: originTab.fingerprint == null || currentOrigin?.fingerprint === originTab.fingerprint });
        notify({
          id: "submachine-open",
          tone: "warning",
          title: "Sub-state machine not opened",
          message: "The original workflow is no longer available for this operation. No workflow was changed.",
        });
        return false;
      }
      historyOpen("open.success", { tabId: newTabObj.id });
      checkSlotConnection(parsedNodes, parsed.manualSlots || [], parsed.editorSlotNodes || []);
      notifyFileValidationErrors(notify, fileName, fileValidationProblems);
      return true;
    } catch (err) {
      historyOpen("open.error", { message: String(err?.message || err) });
      console.error("Sub-Machine loading error:", err);
      notify({
        id: "submachine-open",
        tone: "danger",
        title: "Could not open sub-state machine",
        message: `${String(err?.message || err || "Unknown error.")} Source: ${srcPath}`,
      });
      return false;
    } finally {
      historyOpen("open.complete", { activeTabId: activeTabIdRef.current,
        mappingCurrent: epoch === mappingEpoch.current });
      onStateMachineLoadEnd?.();
    }
  };
  const handleOpenSubMachineRef = useRef(handleOpenSubMachineImpl);
  useLayoutEffect(() => {
    handleOpenSubMachineRef.current = handleOpenSubMachineImpl;
  });
  const handleOpenSubMachine = useCallback((...args) => handleOpenSubMachineRef.current?.(...args), []);

  const handleCreateEmptySubMachine = async (pos, fileConfig = {}) => {
    const originTab = getTabSnapshot(activeTabId);
    if (!originTab) return false;
    const epoch = mappingEpoch.current;

    const fallbackLabel = `SubMachine_${originTab.nodes.filter((n) => n.type === "submachine").length + 1}`;
    const fileName = String(fileConfig.fileName || `${fallbackLabel}.xml`).trim();
    const subMachineLabel = fileName.replace(/\.(xml|scxml)$/i, "") || fallbackLabel;
    const requestedFilePath = joinFsPath(fileConfig.directory, fileName);

    try {
      const created = await writeNewSubMachineFile({
        filePath: requestedFilePath,
      });
      if (epoch !== mappingEpoch.current)
        throw new Error(
          `Behavior mappings changed during creation. The child file was kept at ${created.filePath || requestedFilePath}; the parent was not changed.`,
        );
      const resolvedFilePath = created.filePath || requestedFilePath;
      const sourcePath = getSymbolicBehaviorSource(resolvedFilePath, behaviorDirectories);
      const subMachineId = getNodeId();

      const subMachineNode = {
        id: subMachineId,
        type: "submachine",
        position: pos,
        data: {
          label: subMachineLabel,
          fullSkillName: subMachineLabel,
          src: sourcePath,
          localDataModel: [],
          events: [],
          onOpenSubMachine: handleOpenSubMachine,
        },
      };

      const newTabId = `tab-sub-${resolvedFilePath || crypto.randomUUID().slice(0, 6)}`;
      const inheritedForChild = buildInheritedGlobalsForChild(
        originTab.inheritedGlobalDataModel,
        originTab.globalDataModel,
        originTab.title || originTab.fileName || "Parent",
      );
      const newTabObj = {
        id: newTabId,
        title: subMachineLabel,
        fileName: created.fileName || fileName,
        fileHandle: null,
        filePath: resolvedFilePath || null,
        sourcePath,
        diskVersion: created.fileVersion,
        diskSource: { src: sourcePath, currentFilePath: originTab.filePath || null },
        observedDiskVersion: created.fileVersion,
        externalFileState: "current",
        nodes: [],
        edges: [],
        slotNodes: [],
        slotEdges: [],
        manualSlots: [],
        parentTabId: originTab.id,
        selectedNodeId: null,
        viewport: null,
        inheritedGlobalDataModel: inheritedForChild,
        globalDataModel: DEFAULT_CHILD_DATA_MODEL,
      };

      // Append to the live origin so edits made during the file write
      // survive even if another tab is now active.
      const opened = openTab(newTabObj, {
        originTabId: originTab.id,
        originGeneration: originTab.documentGeneration,
        currentTabPatch: (liveOriginSnapshot) => ({
          nodes: [
            ...liveOriginSnapshot.nodes,
            reserveSubmachineStateName(liveOriginSnapshot.nodes, {
              ...subMachineNode,
              data: {
                ...subMachineNode.data,
                isInitial: liveOriginSnapshot.nodes.length === 0,
              },
            }),
          ],
        }),
        fit: true,
        fitOptions: { duration: 300 },
      });
      if (!opened) {
        throw new Error(
          "The original workflow changed or is no longer available. No workflow was changed." +
            (IS_DESKTOP ? ` The new child file was kept at ${resolvedFilePath}.` : ""),
        );
      }
      setContextMenu(null);
      return true;
    } catch (error) {
      console.error("Could not create sub-state-machine:", error);
      throw error;
    }
  };

  const handleCreateSubMachineFromSelected = async (fileConfig = {}) => {
    if (selectedNodes.length < 1) return false;

    const originTab = getTabSnapshot(activeTabId);
    if (!originTab) return false;
    const epoch = mappingEpoch.current;

    const selectedIds = new Set(selectedNodes.map((n) => n.id));
    const selectedParentNodes = originTab.nodes.filter((node) => selectedIds.has(node.id));
    if (selectedParentNodes.length !== selectedIds.size) return false;

    const { minX, minY } = getSelectionBoundingBox(selectedParentNodes);
    const fallbackLabel = `SubMachine_${originTab.nodes.filter((n) => n.type === "submachine").length + 1}`;
    const fileName = String(fileConfig.fileName || `${fallbackLabel}.xml`).trim();
    const subMachineLabel = fileName.replace(/\.(xml|scxml)$/i, "") || fallbackLabel;
    const requestedFilePath = joinFsPath(fileConfig.directory, fileName);
    const subMachineId = getNodeId();
    const semanticParentGraph = prepareGraphForScxml(originTab.nodes, originTab.edges);
    const semanticParentEdges = semanticParentGraph.edges || [];

    const externalEvents = [];
    semanticParentEdges.forEach((edge) => {
      const logicalSource =
        edge.data?.boundaryOriginalSource ||
        edge.data?.compoundOriginalSource ||
        edge.data?.parallelOriginalSource ||
        edge.source;
      if (selectedIds.has(logicalSource) && !selectedIds.has(edge.target)) {
        const evHandle =
          edge.data?.boundaryOriginalSourceHandle ||
          edge.data?.compoundOriginalSourceHandle ||
          edge.data?.parallelOriginalSourceHandle ||
          edge.sourceHandle ||
          "success";
        if (!externalEvents.some((event) => event.id === evHandle)) {
          externalEvents.push({
            id: evHandle,
            name: evHandle,
            rawEvent: evHandle,
            target: edge.target,
            cond: edge.data?.cond || "",
          });
        }
      }
    });

    const subTabNodes = selectedParentNodes.map((node) => ({
      ...node,
      position: {
        x: node.position.x - minX + 50,
        y: node.position.y - minY + 50,
      },
      selected: false,
    }));
    const subTabEdges = semanticParentEdges.filter(
      (edge) => selectedIds.has(edge.source) && selectedIds.has(edge.target),
    );

    try {
      const created = await writeNewSubMachineFile({
        filePath: requestedFilePath,
        nodes: subTabNodes,
        edges: subTabEdges,
      });
      if (epoch !== mappingEpoch.current)
        throw new Error(
          `Behavior mappings changed during extraction. The child file was kept at ${created.filePath || requestedFilePath}; no parent states were removed.`,
        );
      const resolvedFilePath = created.filePath || requestedFilePath;
      const sourcePath = getSymbolicBehaviorSource(resolvedFilePath, behaviorDirectories);

      const subMachineNode = {
        id: subMachineId,
        type: "submachine",
        position: { x: minX, y: minY },
        data: {
          label: subMachineLabel,
          fullSkillName: subMachineLabel,
          localDataModel: [],
          src: sourcePath,
          isInitial: selectedParentNodes.some((node) => node.data?.isInitial),
          events: externalEvents,
          onEntry: [],
          onExit: [],
          onOpenSubMachine: handleOpenSubMachine,
        },
      };

      const inheritedForChild = buildInheritedGlobalsForChild(
        originTab.inheritedGlobalDataModel,
        originTab.globalDataModel,
        originTab.title || originTab.fileName || "Parent",
      );
      const newTabId = `tab-sub-${resolvedFilePath || crypto.randomUUID().slice(0, 6)}`;
      const newTabObj = {
        id: newTabId,
        title: subMachineLabel,
        fileName: created.fileName || fileName,
        fileHandle: null,
        filePath: resolvedFilePath || null,
        sourcePath,
        diskVersion: created.fileVersion,
        diskSource: { src: sourcePath, currentFilePath: originTab.filePath || null },
        observedDiskVersion: created.fileVersion,
        externalFileState: "current",
        nodes: subTabNodes,
        edges: subTabEdges,
        slotNodes: [],
        slotEdges: [],
        manualSlots: [],
        parentTabId: originTab.id,
        selectedNodeId: null,
        viewport: null,
        inheritedGlobalDataModel: inheritedForChild,
        globalDataModel: DEFAULT_CHILD_DATA_MODEL,
      };

      const opened = openTab(newTabObj, {
        originTabId: originTab.id,
        originGeneration: originTab.documentGeneration,
        expectedFingerprint: originTab.fingerprint,
        currentTabPatch: (liveOriginSnapshot) => {
          const liveParentGraph = prepareGraphForScxml(liveOriginSnapshot.nodes, liveOriginSnapshot.edges);
          return {
            nodes: [
              ...liveOriginSnapshot.nodes.filter((node) => !selectedIds.has(node.id)),
              reserveSubmachineStateName(
                liveOriginSnapshot.nodes.filter((node) => !selectedIds.has(node.id)),
                subMachineNode,
              ),
            ],
            edges: liveParentGraph.edges
              .map((edge) => {
                if (selectedIds.has(edge.source) && !selectedIds.has(edge.target)) {
                  return { ...edge, source: subMachineId };
                }
                if (!selectedIds.has(edge.source) && selectedIds.has(edge.target)) {
                  return { ...edge, target: subMachineId };
                }
                if (selectedIds.has(edge.source) && selectedIds.has(edge.target)) {
                  return null;
                }
                return edge;
              })
              .filter(Boolean),
          };
        },
        fit: true,
        fitOptions: { duration: 300 },
      });
      if (!opened) {
        throw new Error(
          "The original workflow changed or is no longer available. It was retained and no states were removed." +
            (IS_DESKTOP ? ` The new child file was kept at ${resolvedFilePath}.` : ""),
        );
      }
      const openedChild = getTabsSnapshot().find(
        (tab) => getWorkflowFileKey(tab.filePath) === getWorkflowFileKey(resolvedFilePath),
      );
      if (openedChild?.nodes === subTabNodes) {
        checkSlotConnection(subTabNodes);
      }
      return true;
    } catch (error) {
      console.error("Could not create sub-state-machine:", error);
      throw error;
    }
  };

  return {
    handleCreateEmptySubMachine,
    hydrateSubMachineInheritedSlots,
    handleOpenSubMachine,
    handleCreateSubMachineFromSelected,
  };
}
