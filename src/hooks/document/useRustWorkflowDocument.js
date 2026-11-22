import { useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  applyWorkflowCommand as applyWorkflowCommandTauri,
  isTauri,
  replaceActiveEditorWorkflowDocument,
} from "../../tauri-client";
import {
  buildRustEditorExportRequest,
  buildRustEditorNodeSnapshots,
  buildRustEditorStructureSnapshot,
  buildRustParallelLaneMoveContext,
  buildRustSlotsSnapshot,
  buildRustSlotDeclarationsSnapshot,
  buildRustStateEditorPositions,
  buildRustStateParameters,
} from "../../utils/scxmlRustExport";
import { buildRustTransitionSyncPlan } from "../../utils/rustTransitionSync";
import { reconcileRustBoundaryPatch } from "../../utils/rustBoundaryProjection.js";
import { editorPerfNow, logEditorQueueWait, measureEditorAsync, measureEditorTask } from "../../utils/editorPerf";
import { applyRustWorkflowDataModelPatch } from "../../utils/rustWorkflowPatch";
import { preserveInitialsAfterInsertion } from "../../utils/libraryInitialState.js";
import { slotDebug, summarizeRustSlotSnapshot, summarizeSkillSlots } from "../../utils/slotDebug";

const isRevisionConflict = (error) =>
  String(error?.message || error || "")
    .toLowerCase()
    .includes("revision conflict");

const commandAffectsValidation = (command) => {
  switch (command?.type) {
    // Pure editor geometry/view metadata does not change workflow validity.
    case "updateStateEditorPosition":
    case "replaceStateEditorPositions":
      return false;
    default:
      return true;
  }
};

const waitForEditorCommit = () =>
  new Promise((resolve) => {
    if (typeof window === "undefined") {
      resolve();
      return;
    }
    window.requestAnimationFrame(() => resolve());
  });

// Measure the full projection (state bindings plus slot definitions) in the
// running editor, rather than relying on synthetic timing estimates.
const buildMeasuredSlotSnapshot = (editorState, source, cache = null) =>
  measureEditorTask("Build Rust slot snapshot", () => buildRustSlotsSnapshot(editorState, cache), {
    source,
    nodes: editorState?.nodes?.length || 0,
    slotNodes: editorState?.slotNodes?.length || 0,
  });

const getCanonicalPatchPolicy = (command) => {
  switch (command?.type) {
    case "setRootInitial":
    case "setStateInitialChild":
      return { stateMode: "initial", applyTransitions: false };
    case "renameState":
      return { stateMode: "identity", applyTransitions: true };
    case "setStateSource":
      return { stateMode: "source", applyTransitions: false };
    case "updateStateEditorPosition":
    case "replaceStateEditorPositions":
    case "replaceStateParameters":
      // These commands are emitted after the React editor has already
      // committed the exact value locally. Rust only needs to persist
      // the semantic state and acknowledge the new document revision.
      return {
        stateMode: "none",
        applyTransitions: false,
        skipProjection: true,
      };
    case "replaceSlotsSnapshot":
    case "replaceChangedSlotBindings":
      return { stateMode: "slots", applyTransitions: false };
    case "replaceSlotDefinitions":
      // Layout/visual metadata is already present in the optimistic graph.
      return { stateMode: "none", applyTransitions: false, skipProjection: true };
    case "replaceDataModel":
      return { stateMode: "none", applyTransitions: false };
    case "redirectTransitionMembers":
    case "removeTransitionMembers":
      // These are validated before the grouped-transition dialog commits its
      // local projection. Do not apply Rust's semantic patch to the OLD UI
      // graph and then overwrite it when that dialog closes.
      return { stateMode: "none", applyTransitions: false, skipProjection: true };
    case "replaceTargetedTransitions":
    case "replaceEditorTransitions":
      return { stateMode: "none", applyTransitions: true };
    case "removeStates":
      // Deletions can also prune one logical source from a shared
      // boundary transition, so apply Rust's retained-transition patch.
      return { stateMode: "none", applyTransitions: true };
    case "insertEditorStates":
      return { stateMode: "initial", applyTransitions: false };
    case "moveEditorState":
    case "reconcileParallelLane":
    case "wrapEditorStates":
      return { stateMode: "move", applyTransitions: true };
    case "pasteEditorSubgraph":
      return { stateMode: "all", applyTransitions: true };
    case "addState":
      return { stateMode: "all", applyTransitions: true };
    default:
      return { stateMode: "none", applyTransitions: false };
  }
};

/**
 * Keeps the Rust-owned semantic Workflow aligned with the active React Flow
 * document without putting UI interaction behind IPC.
 *
 * Local editor mutations remain immediate. Semantic Rust commands are queued
 * in the same order and guarded by the document revision. Tab/file switches
 * replace the Rust document from a compact editor snapshot. Read-only
 * operations such as Save and Code View do not touch the document revision;
 * if another document mutation advances it unexpectedly, the bridge can still
 * recover by replacing the semantic document from the current editor state.
 */
export function useRustWorkflowDocument({
  nodes,
  edges,
  globalDataModel,
  manualSlots,
  slotNodes,
  updateGraph,
  setGlobalDataModel,
}) {
  const revisionRef = useRef(null);
  const [validationRevision, setValidationRevision] = useState(0);
  const readyRef = useRef(false);
  const queueRef = useRef(Promise.resolve());
  const documentGenerationRef = useRef(0);
  const activeQueueGenerationRef = useRef(0);
  const queueDepthRef = useRef(0);
  const coalescedSequenceRef = useRef(new Map());
  const editorStateSyncBatchRef = useRef({ generation: null, sequence: 0, tail: null });
  const readQuerySequenceRef = useRef(new Map());
  const editorStateRef = useRef(null);
  // Last ACKNOWLEDGED slot snapshot. Never compare against an optimistic edit
  // that may still be queued or rejected by Rust.
  const lastCommittedSlotSnapshotRef = useRef(null);
  // Per-document normalization cache. Never share prepared state bindings
  // between tabs or across a complete Rust document replacement.
  const slotStateCacheRef = useRef({ entries: new Map() });

  useLayoutEffect(() => {
    editorStateRef.current = { nodes, edges, globalDataModel, manualSlots, slotNodes };
  }, [nodes, edges, globalDataModel, manualSlots, slotNodes]);

  const enqueue = useCallback((operation, generation = documentGenerationRef.current) => {
    const enqueuedAt = editorPerfNow();
    queueDepthRef.current += 1;
    const queuedDepth = queueDepthRef.current;

    const next = queueRef.current
      .catch(() => undefined)
      .then(async () => {
        activeQueueGenerationRef.current = generation;
        logEditorQueueWait("Rust command queue wait", enqueuedAt, {
          queuedDepth,
          currentDepth: queueDepthRef.current,
        });
        try {
          if (generation !== documentGenerationRef.current) return null;
          return await operation();
        } finally {
          queueDepthRef.current = Math.max(0, queueDepthRef.current - 1);
        }
      });
    queueRef.current = next.catch(() => undefined);
    return next;
  }, []);

  /**
   * Queue a latest-value-wins mutation without weakening the ordering of the
   * command bridge. Every call keeps its original place in the queue, but a
   * queued operation becomes a cheap no-op if a newer value for the same key
   * was requested before it started. This is intentionally used only for
   * latest-value editor snapshots (positions/parameters/full state). State
   * drag keys include their source parent, so reparenting across different
   * container or lane boundaries is never collapsed into the same queue entry.
   *
   * Keeping the stale queue entries instead of physically removing/reordering
   * them preserves the relative order of unrelated/structural commands while
   * preventing obsolete snapshots from crossing IPC.
   */
  const enqueueLatest = useCallback(
    (key, operation, generation = documentGenerationRef.current) => {
      const generationKey = `${generation}:${String(key || "")}`;
      const sequence = (coalescedSequenceRef.current.get(generationKey) || 0) + 1;
      coalescedSequenceRef.current.set(generationKey, sequence);

      const isCurrent = () =>
        generation === documentGenerationRef.current && coalescedSequenceRef.current.get(generationKey) === sequence;

      return enqueue(async () => {
        try {
          if (!isCurrent()) return null;
          return await operation(isCurrent);
        } finally {
          if (coalescedSequenceRef.current.get(generationKey) === sequence) {
            coalescedSequenceRef.current.delete(generationKey);
          }
        }
      }, generation);
    },
    [enqueue],
  );

  const applyCanonicalPatch = useCallback(
    (result, command) => {
      const patch = result?.patch;
      if (!patch) return;
      const policy = getCanonicalPatchPolicy(command);
      if (policy.skipProjection) return;

      // Merge Rust's canonical semantic result back into the existing
      // React Flow projection. The patch utilities deliberately preserve
      // view-only topology (Parallel lanes, boundary helpers, callbacks,
      // selection, etc.) instead of replacing the graph with the flatter
      // semantic Rust model.
      const hasStatePatch = Boolean((patch.states?.length || 0) > 0 || (patch.removedStateIds?.length || 0) > 0);
      const hasTransitionPatch = Boolean(
        (patch.transitions?.length || 0) > 0 || (patch.removedTransitionIds?.length || 0) > 0,
      );
      if (hasStatePatch || hasTransitionPatch) {
        // A Rust canonical patch is one graph transaction. Rebuilding
        // edges alone discards regenerated lane handles and leaves
        // boundary edges attached to ports that no longer exist.
        updateGraph(({ nodes: liveNodes, edges: liveEdges }) => {
          const nextGraph = reconcileRustBoundaryPatch(liveNodes, liveEdges, patch, policy);
          if (command?.type === "insertEditorStates") {
            // Incremental Rust insertion patches may mark the new
            // state initial without clearing the previous sibling.
            // Never re-introduce two INITIAL badges after a rapid
            // repeated library drop. Explicit Set Initial commands
            // use a separate patch policy and are unaffected.
            nextGraph.nodes = preserveInitialsAfterInsertion(
              liveNodes,
              nextGraph.nodes,
              (command.nodes || []).map((node) => node.id),
            );
          }
          editorStateRef.current = {
            ...(editorStateRef.current || {}),
            nodes: nextGraph.nodes,
            edges: nextGraph.edges,
          };
          return nextGraph;
        });
      }
      if (Array.isArray(patch.dataModel)) {
        setGlobalDataModel?.((currentDataModel) => applyRustWorkflowDataModelPatch(currentDataModel, patch));
      }
    },
    [setGlobalDataModel, updateGraph],
  );

  const syncEditorStateNow = useCallback(async (editorState, expectedRevision = null) => {
    const generation = activeQueueGenerationRef.current;
    if (!isTauri() || generation !== documentGenerationRef.current) return null;

    const request = measureEditorTask(
      "Build full Rust workflow snapshot",
      () => buildRustEditorExportRequest(editorState || editorStateRef.current || {}),
      {
        nodes: (editorState || editorStateRef.current || {})?.nodes?.length || 0,
        edges: (editorState || editorStateRef.current || {})?.edges?.length || 0,
      },
    );
    const snapshot = await measureEditorAsync(
      "IPC replace active Rust workflow",
      () => replaceActiveEditorWorkflowDocument(request, expectedRevision),
      {
        expectedRevision,
        queueDepth: queueDepthRef.current,
      },
    );
    if (generation !== documentGenerationRef.current) return null;
    revisionRef.current = snapshot?.revision ?? null;
    readyRef.current = true;
    // A full replacement may be triggered by another semantic command; do not
    // reuse a previous incremental-sync baseline across that boundary.
    lastCommittedSlotSnapshotRef.current = null;
    slotStateCacheRef.current.entries = new Map();
    // A document replacement changes the semantic validation source even
    // when the React graph happens to preserve object identities.
    setValidationRevision((current) => current + 1);
    return snapshot;
  }, []);

  const resyncFromEditor = useCallback(
    async (error = null) => {
      if (error) {
        if (isRevisionConflict(error)) {
          console.debug("Rust workflow revision changed; resynchronizing active editor document.");
        } else {
          console.warn("Rust workflow command failed; resynchronizing from editor state.", error);
        }
      }

      await waitForEditorCommit();
      return syncEditorStateNow(editorStateRef.current, null);
    },
    [syncEditorStateNow],
  );

  const applyCommandNow = useCallback(
    async (command, { rejectOnFailure = false } = {}) => {
      const generation = activeQueueGenerationRef.current;
      if (!isTauri() || !command || generation !== documentGenerationRef.current) return null;

      if (!readyRef.current) {
        await syncEditorStateNow(editorStateRef.current, null);
      }
      if (generation !== documentGenerationRef.current) return null;

      try {
        const commandType = String(command?.type || "unknown");
        if (commandType === "replaceSlotsSnapshot") {
          slotDebug("rust-command: replaceSlotsSnapshot begin", {
            expectedRevision: revisionRef.current,
            queueDepth: queueDepthRef.current,
            snapshot: summarizeRustSlotSnapshot(command),
          });
        }
        const result = await measureEditorAsync(
          `IPC Rust command: ${commandType}`,
          () => applyWorkflowCommandTauri(command, revisionRef.current),
          {
            revision: revisionRef.current,
            queueDepth: queueDepthRef.current,
          },
        );
        if (generation !== documentGenerationRef.current) return null;
        const previousRevision = revisionRef.current;
        revisionRef.current = result?.revision ?? revisionRef.current;
        if (commandType === "replaceSlotsSnapshot") {
          slotDebug("rust-command: replaceSlotsSnapshot returned", {
            previousRevision,
            resultRevision: revisionRef.current,
            patchStates: result?.patch?.states?.length || 0,
            patchTransitions: result?.patch?.transitions?.length || 0,
          });
        }
        const belongsToActiveDocument = activeQueueGenerationRef.current === documentGenerationRef.current;
        if (commandType === "replaceSlotsSnapshot") {
          slotDebug("rust-command: active document check", {
            belongsToActiveDocument,
            activeQueueGeneration: activeQueueGenerationRef.current,
            documentGeneration: documentGenerationRef.current,
          });
        }
        if (belongsToActiveDocument) {
          measureEditorTask(`Apply Rust canonical patch: ${commandType}`, () => applyCanonicalPatch(result, command), {
            states: result?.patch?.states?.length || 0,
            transitions: result?.patch?.transitions?.length || 0,
          });
          if (commandAffectsValidation(command)) {
            if (commandType === "replaceSlotsSnapshot") {
              slotDebug("validation: revision bump requested after slot commit", {
                rustRevision: revisionRef.current,
              });
            }
            // Validation reads the Rust-owned document. React can
            // render the optimistic edit before this command has
            // actually committed, so graph dependencies alone are
            // not sufficient to refresh the Problems panel. Bump a
            // dedicated signal after the semantic command lands.
            setValidationRevision((current) => current + 1);
          }
        }
        return result;
      } catch (error) {
        if (generation !== documentGenerationRef.current) return null;
        if (String(command?.type || "") === "replaceSlotsSnapshot") {
          slotDebug("rust-command: replaceSlotsSnapshot failed", {
            revision: revisionRef.current,
            error: String(error?.message || error || "Unknown error"),
          });
        }
        if (rejectOnFailure) {
          // Bulk transition edits must not optimistically modify React when
          // Rust rejects a subset. Restore the current authoritative editor
          // snapshot, then let the caller present the failure to the user.
          await resyncFromEditor(error);
          throw error;
        }
        return resyncFromEditor(error);
      }
    },
    [applyCanonicalPatch, resyncFromEditor, syncEditorStateNow],
  );

  const syncEditorTransitionsNow = useCallback(
    async (editorState = null) => {
      if (!isTauri()) return null;
      const structure = buildRustEditorStructureSnapshot(editorState || editorStateRef.current || {});
      return applyCommandNow({
        type: "replaceEditorTransitions",
        ...structure,
      });
    },
    [applyCommandNow],
  );

  const syncEditorState = useCallback(
    (editorState = null) => {
      // A full document replacement establishes a new semantic document
      // generation. Commands that were queued for the previous document
      // may still complete in Rust, but their canonical patches must not
      // be projected into the newer React document. This also makes tab
      // switches, file loads and history restoration safe while IPC work
      // from the previous editor state is still draining.
      const generation = documentGenerationRef.current + 1;
      documentGenerationRef.current = generation;
      const snapshot = editorState || editorStateRef.current;

      return enqueue(async () => {
        if (!isTauri()) return null;
        return syncEditorStateNow(snapshot, null);
      }, generation);
    },
    [enqueue, syncEditorStateNow],
  );

  const syncEditorStateAfterCommit = useCallback(() => {
    const generation = documentGenerationRef.current;
    const batch = editorStateSyncBatchRef.current;
    // A replacement can be a prerequisite for a later command/read. Only
    // adjacent full snapshots may supersede one another across the commit wait.
    if (batch.generation !== generation || batch.tail !== queueRef.current) {
      batch.sequence += 1;
    }

    const result = enqueueLatest(
      `editor-state:${batch.sequence}`,
      async (isCurrent) => {
        if (!isTauri()) return null;
        await waitForEditorCommit();
        if (!isCurrent()) return null;
        return syncEditorStateNow(editorStateRef.current, revisionRef.current);
      },
      generation,
    );
    batch.generation = generation;
    batch.tail = queueRef.current;
    return result;
  }, [enqueueLatest, syncEditorStateNow]);

  const syncInsertedEditorStatesAfterCommit = useCallback(
    (stateIds) =>
      enqueue(async () => {
        if (!isTauri()) return null;

        const requestedIds = Array.from(
          new Set(
            (Array.isArray(stateIds) ? stateIds : [stateIds]).map((id) => String(id || "").trim()).filter(Boolean),
          ),
        );
        if (requestedIds.length === 0) return null;

        await waitForEditorCommit();
        const editorState = editorStateRef.current || {};
        const insertedNodes = buildRustEditorNodeSnapshots({
          ...editorState,
          stateIds: requestedIds,
        });

        // If normalization removed one of the requested nodes (for
        // example an imported atomic Parallel lane), the insertion is
        // not an isolated semantic add. Fall back to the full structural
        // exporter, which owns lane flattening/promotion semantics.
        if (insertedNodes.length !== requestedIds.length) {
          return syncEditorStateNow(editorState, null);
        }

        return applyCommandNow({
          type: "insertEditorStates",
          nodes: insertedNodes,
        });
      }),
    [applyCommandNow, enqueue, syncEditorStateNow],
  );

  const syncInsertedParallelLaneStateAfterCommit = useCallback(
    (stateId, laneId) =>
      enqueue(async () => {
        if (!isTauri() || !stateId || !laneId) return null;
        await waitForEditorCommit();

        const editorState = editorStateRef.current || {};
        const currentNodes = editorState.nodes || [];
        const context = buildRustParallelLaneMoveContext({
          nodes: currentNodes,
          laneId,
        });
        if (!context) {
          return syncEditorStateNow(editorState, null);
        }

        const [insertedNode] = buildRustEditorNodeSnapshots({
          ...editorState,
          stateIds: [stateId],
        });
        if (!insertedNode) {
          return syncEditorStateNow(editorState, null);
        }

        // A visual Parallel lane may be flattened in the semantic
        // workflow. Insert the new state under the nearest semantic
        // owner first; Rust then promotes the lane/wrapper as needed.
        insertedNode.parentId = context.wrapper?.id || context.lane?.parentId || null;

        await applyCommandNow({
          type: "insertEditorStates",
          nodes: [insertedNode],
        });

        return applyCommandNow({
          type: "reconcileParallelLane",
          context,
        });
      }),
    [applyCommandNow, enqueue, syncEditorStateNow],
  );

  const syncWrappedContainerAfterCommit = useCallback(
    (containerId) =>
      enqueue(async () => {
        if (!isTauri() || !containerId) return null;
        await waitForEditorCommit();

        const editorState = editorStateRef.current || {};
        const currentNodes = editorState.nodes || [];
        const containerNode = currentNodes.find((candidate) => candidate.id === containerId);
        if (!containerNode || !["compound", "parallel"].includes(containerNode.type)) {
          return syncEditorStateNow(editorState, null);
        }

        const [container] = buildRustEditorNodeSnapshots({
          ...editorState,
          stateIds: [containerId],
        });
        if (!container) {
          return syncEditorStateNow(editorState, null);
        }

        let groups;
        if (containerNode.type === "compound") {
          groups = [
            {
              lane: null,
              stateIds: currentNodes
                .filter(
                  (candidate) =>
                    candidate.parentId === containerId &&
                    candidate.type !== "slot" &&
                    candidate.type !== "parallelLane" &&
                    !candidate.data?.isSkillClone &&
                    !candidate.data?.isStateClone,
                )
                .map((candidate) => candidate.id),
            },
          ];
        } else {
          groups = currentNodes
            .filter((candidate) => candidate.parentId === containerId && candidate.type === "parallelLane")
            .map((lane) => {
              const laneContext = buildRustParallelLaneMoveContext({
                nodes: currentNodes,
                laneId: lane.id,
              });
              return laneContext
                ? {
                    lane: laneContext,
                    stateIds: laneContext.memberStateIds || [],
                  }
                : null;
            })
            .filter(Boolean);
        }

        if (groups.length === 0 || groups.some((group) => group.stateIds.length === 0)) {
          return syncEditorStateNow(editorState, null);
        }

        return applyCommandNow({
          type: "wrapEditorStates",
          container,
          groups,
        });
      }),
    [applyCommandNow, enqueue, syncEditorStateNow],
  );

  const syncPastedEditorSubgraphAfterCommit = useCallback(
    (pasteCommand) =>
      enqueue(async () => {
        if (!isTauri() || !pasteCommand) return null;
        await waitForEditorCommit();

        const stateMappings = Array.isArray(pasteCommand.stateMappings) ? pasteCommand.stateMappings : [];
        if (stateMappings.length === 0) return null;

        return applyCommandNow({
          type: "pasteEditorSubgraph",
          stateMappings,
          transitionMappings: Array.isArray(pasteCommand.transitionMappings) ? pasteCommand.transitionMappings : [],
          positions: Array.isArray(pasteCommand.positions) ? pasteCommand.positions : [],
        });
      }),
    [applyCommandNow, enqueue],
  );

  const syncStateEditorPositions = useCallback(
    (stateId) =>
      enqueueLatest(`editor-positions:${stateId}`, async () => {
        if (!isTauri() || !stateId) return null;
        await waitForEditorCommit();

        const editorState = editorStateRef.current || {};
        const positions = buildRustStateEditorPositions({
          ...editorState,
          stateId,
        });
        if (!positions) {
          return syncEditorStateNow(editorState, null);
        }

        return applyCommandNow({
          type: "replaceStateEditorPositions",
          stateId,
          positions,
        });
      }),
    [applyCommandNow, enqueueLatest, syncEditorStateNow],
  );

  const syncStatePosition = useCallback(
    (stateId, previousParentId = null) =>
      enqueueLatest(`position:${stateId}:from:${previousParentId || "root"}`, async () => {
        if (!isTauri() || !stateId) return null;
        await waitForEditorCommit();

        const currentNodes = editorStateRef.current?.nodes || [];
        const node = currentNodes.find((candidate) => candidate.id === stateId);
        if (!node) {
          return syncEditorStateNow(editorStateRef.current, null);
        }

        const currentParentId = node.parentId || null;
        const isReference = Boolean(node.data?.isSkillClone || node.data?.isStateClone);
        if (isReference) {
          const sourceStateId = String(node.data?.cloneOfNodeId || "").trim();
          const positions = buildRustStateEditorPositions({
            ...(editorStateRef.current || {}),
            stateId: sourceStateId,
          });
          if (!sourceStateId || !positions) {
            return syncEditorStateNow(editorStateRef.current, null);
          }
          return applyCommandNow({
            type: "replaceStateEditorPositions",
            stateId: sourceStateId,
            positions,
          });
        }

        const parentChanged = currentParentId !== (previousParentId || null);

        if (parentChanged) {
          const previousParentNode = previousParentId
            ? currentNodes.find((candidate) => candidate.id === previousParentId)
            : null;
          const currentParentNode = currentParentId
            ? currentNodes.find((candidate) => candidate.id === currentParentId)
            : null;

          const laneIdForParent = (parentNode) => {
            if (parentNode?.type === "parallelLane") {
              return parentNode.id;
            }
            if (parentNode?.type === "compound" && parentNode?.data?.autoParallelLaneCompound && parentNode.parentId) {
              return parentNode.parentId;
            }
            return null;
          };
          const sourceLaneId = laneIdForParent(previousParentNode);
          const targetLaneId = laneIdForParent(currentParentNode);
          const sourceLane = sourceLaneId
            ? buildRustParallelLaneMoveContext({
                nodes: currentNodes,
                laneId: sourceLaneId,
              })
            : null;
          const targetLane = targetLaneId
            ? buildRustParallelLaneMoveContext({
                nodes: currentNodes,
                laneId: targetLaneId,
              })
            : null;

          return applyCommandNow({
            type: "moveEditorState",
            stateId,
            parentStateId: currentParentId,
            sourceLane,
            targetLane,
            x: Number(node.position?.x || 0),
            y: Number(node.position?.y || 0),
          });
        }

        return applyCommandNow({
          type: "updateStateEditorPosition",
          stateId,
          x: Number(node.position?.x || 0),
          y: Number(node.position?.y || 0),
        });
      }),
    [applyCommandNow, enqueueLatest, syncEditorStateNow],
  );

  const syncStateParameters = useCallback(
    (stateId, parameters = null) =>
      enqueueLatest(`parameters:${stateId}`, async () => {
        if (!isTauri() || !stateId) return null;

        let parameterList = parameters;
        if (!Array.isArray(parameterList)) {
          const node = (editorStateRef.current?.nodes || []).find((candidate) => candidate.id === stateId);
          if (!node) {
            return syncEditorStateNow(editorStateRef.current, null);
          }
          parameterList = node.data?.params || [];
        }

        return applyCommandNow({
          type: "replaceStateParameters",
          stateId,
          parameters: buildRustStateParameters(parameterList),
        });
      }),
    [applyCommandNow, enqueueLatest, syncEditorStateNow],
  );

  // The full snapshot remains the fallback for binding changes because Rust
  // must rebuild every declaration consistently (including inheritSlot).
  // Pure layout updates need only editor slot definitions, not every skill.
  const commitSlotSnapshot = useCallback(async (snapshot, debugContext = null) => {
    // Compare the normalized slot metadata directly. Serializing two complete
    // definition arrays per small edit was an avoidable allocation and traversal.
    const sameDefinitionMetadata = (left, right) =>
      left.length === right.length && left.every((definition, index) => {
        const next = right[index];
        return definition.xpath === next.xpath && definition.typeName === next.typeName &&
          definition.inherited === next.inherited &&
          definition.positions.length === next.positions.length &&
          definition.positions.every((position, positionIndex) => {
            const target = next.positions[positionIndex];
            return Object.is(position.x, target.x) && Object.is(position.y, target.y) &&
              position.instanceId === target.instanceId && position.cloneType === target.cloneType;
          });
      });
    const previous = lastCommittedSlotSnapshotRef.current;
    // The slot projector keeps each unchanged state's normalized binding
    // object. Compare those by identity instead of serializing every skill on
    // each edit, with value equality for newly projected nodes.
    const sameStates = previous && previous.states.length === snapshot.states.length &&
      previous.states.every((state, index) => {
        const next = snapshot.states[index];
        return state === next || (state.stateId === next.stateId &&
          state.stateName === next.stateName &&
          JSON.stringify(state.inputSlots) === JSON.stringify(next.inputSlots) &&
          JSON.stringify(state.outputSlots) === JSON.stringify(next.outputSlots));
      });
    const sameBindings = sameStates &&
      JSON.stringify(previous.extraSlotDeclarations) === JSON.stringify(snapshot.extraSlotDeclarations);
    const sameDefinitions = previous &&
      sameDefinitionMetadata(previous.slotDefinitions, snapshot.slotDefinitions);

    if (sameBindings && sameDefinitions) {
      slotDebug("slot-sync: unchanged, skipping IPC", { debugContext });
      return null;
    }

    // Only compare position changes here. Inheritance or XPath changes can
    // affect runtime declarations, so they continue through the full command.
    const isLayoutOnly = sameBindings && !sameDefinitions &&
      previous.slotDefinitions.length === snapshot.slotDefinitions.length &&
      previous.slotDefinitions.every((definition, index) => {
        const next = snapshot.slotDefinitions[index];
        return definition.xpath === next.xpath &&
          definition.inherited === next.inherited &&
          definition.typeName === next.typeName;
      });

    // A state-binding delta is safe only when the semantic state set and
    // state names are unchanged. Structural edits establish a new baseline via
    // the full snapshot. Include the complete normalized declaration set:
    // inherited mapping provenance cannot be reconstructed from Rust's Slot
    // fields alone, even when just one skill's bindings changed.
    const stableStates = previous && previous.states.length === snapshot.states.length &&
      previous.states.every((state, index) =>
        state.stateId === snapshot.states[index].stateId &&
        state.stateName === snapshot.states[index].stateName);
    const changedStates = stableStates
      ? snapshot.states.filter((state, index) => {
          const previousState = previous.states[index];
          return state !== previousState && (
            JSON.stringify(state.inputSlots) !== JSON.stringify(previousState.inputSlots) ||
            JSON.stringify(state.outputSlots) !== JSON.stringify(previousState.outputSlots));
        })
      : [];
    const command = isLayoutOnly
      ? { type: "replaceSlotDefinitions", slotDefinitions: snapshot.slotDefinitions }
      : stableStates
        ? {
            type: "replaceChangedSlotBindings",
            states: changedStates,
            slotDeclarations: buildRustSlotDeclarationsSnapshot(snapshot),
            slotDefinitions: snapshot.slotDefinitions,
          }
        : { type: "replaceSlotsSnapshot", ...snapshot };
    const result = await applyCommandNow(command);
    // applyCommandNow can recover a failed command through document replacement.
    // In that case we must not trust this earlier snapshot as the new baseline.
    lastCommittedSlotSnapshotRef.current = result?.patch ? snapshot : null;
    slotDebug("slot-sync: committed", {
      debugContext,
      command: command.type,
      patchedStates: result?.patch?.states?.length || 0,
      revision: result?.revision,
    });
    return result;
  }, [applyCommandNow]);

  const syncSlotsAfterCommit = useCallback(
    (editorStateOverride = null, debugContext = null) => {
      const generation = documentGenerationRef.current;
      return enqueue(async () => {
        if (!isTauri()) return null;

        slotDebug("slot-sync: queued operation started", {
          debugContext,
          overrideProvided: Boolean(editorStateOverride),
          currentRevision: revisionRef.current,
          queueDepth: queueDepthRef.current,
        });

        // Most callers can wait for React to commit and then read the
        // latest editor ref. Slot-edge creation is different: it already
        // has the exact next node snapshot in hand, and relying on a
        // later render here can race with validation and persist the old
        // (missing) slot path. Allow that caller to provide the semantic
        // snapshot directly while inheriting unrelated editor state.
        if (!editorStateOverride) {
          await waitForEditorCommit();
        }
        if (generation !== documentGenerationRef.current) return null;

        const currentEditorState = editorStateRef.current || {};
        const editorState = editorStateOverride
          ? { ...currentEditorState, ...editorStateOverride }
          : currentEditorState;
        const slotSnapshot = buildMeasuredSlotSnapshot(editorState, debugContext?.source || "slot-sync", slotStateCacheRef.current);

        slotDebug("slot-sync: Rust snapshot built", {
          debugContext,
          currentRevision: revisionRef.current,
          editorSkillSlots: summarizeSkillSlots(editorState?.nodes || [], debugContext?.skillNodeId || null),
          snapshot: summarizeRustSlotSnapshot(slotSnapshot),
        });

        const result = await commitSlotSnapshot(slotSnapshot, debugContext);

        slotDebug("slot-sync: Rust snapshot committed", {
          debugContext,
          resultRevision: result?.revision ?? revisionRef.current,
          hasPatch: Boolean(result?.patch),
          patchedStates: result?.patch?.states?.length || 0,
        });
        return result;
      }, generation);
    },
    [commitSlotSnapshot, enqueue],
  );

  const syncStateConfigurationAfterCommit = useCallback(
    (stateId) => {
      const generation = documentGenerationRef.current;
      return enqueue(async () => {
        if (!isTauri() || !stateId) return null;
        await waitForEditorCommit();
        if (generation !== documentGenerationRef.current) return null;

        const editorState = editorStateRef.current || {};
        const node = (editorState.nodes || []).find((candidate) => candidate.id === stateId);
        if (!node) {
          return syncEditorStateNow(editorState, null);
        }

        await applyCommandNow({
          type: "replaceStateParameters",
          stateId,
          parameters: buildRustStateParameters(node.data?.params || []),
        });
        if (generation !== documentGenerationRef.current) return null;
        return commitSlotSnapshot(buildMeasuredSlotSnapshot(editorState, "state-configuration", slotStateCacheRef.current), { source: "state-configuration", stateId });
      }, generation);
    },
    [applyCommandNow, commitSlotSnapshot, enqueue, syncEditorStateNow],
  );

  const syncRemovedStates = useCallback(
    (stateIds, { refreshSlots = false, referenceStateIds = [], referenceSourceIds = [] } = {}) =>
      enqueue(async () => {
        if (!isTauri()) return null;
        const ids = Array.from(
          new Set(
            (Array.isArray(stateIds) ? stateIds : [stateIds]).map((id) => String(id || "").trim()).filter(Boolean),
          ),
        );
        if (ids.length === 0 && referenceSourceIds.length === 0) {
          return null;
        }

        const referenceIds = new Set(
          (Array.isArray(referenceStateIds) ? referenceStateIds : [referenceStateIds])
            .map((id) => String(id || "").trim())
            .filter(Boolean),
        );
        const semanticIds = ids.filter((id) => !referenceIds.has(id));

        let result = null;
        let committedEditorState = null;
        const getCommittedEditorState = async () => {
          if (!committedEditorState) {
            await waitForEditorCommit();
            committedEditorState = editorStateRef.current || {};
          }
          return committedEditorState;
        };

        if (semanticIds.length > 0) {
          result = await applyCommandNow({
            type: "removeStates",
            stateIds: semanticIds,
          });
        }

        if (refreshSlots) {
          const editorState = await getCommittedEditorState();
          result = await commitSlotSnapshot(buildMeasuredSlotSnapshot(editorState, "state-removal", slotStateCacheRef.current), { source: "state-removal" }) || result;
        }

        const sourceIds = Array.from(
          new Set(
            (Array.isArray(referenceSourceIds) ? referenceSourceIds : [referenceSourceIds])
              .map((id) => String(id || "").trim())
              .filter((id) => id && !semanticIds.includes(id)),
          ),
        );
        if (sourceIds.length === 0) return result;

        const editorState = await getCommittedEditorState();
        for (const sourceStateId of sourceIds) {
          const positions = buildRustStateEditorPositions({
            ...editorState,
            stateId: sourceStateId,
          });
          if (!positions) continue;
          result = await applyCommandNow({
            type: "replaceStateEditorPositions",
            stateId: sourceStateId,
            positions,
          });
        }
        return result;
      }),
    [applyCommandNow, commitSlotSnapshot, enqueue],
  );

  const applyWorkflowCommand = useCallback(
    (command) => enqueue(() => applyCommandNow(command)),
    [applyCommandNow, enqueue],
  );

  // Only for operations whose UI mutation must be all-or-nothing, such as
  // selected members of a hierarchical container transition group.
  const applyWorkflowCommandStrict = useCallback(
    (command) => enqueue(() => applyCommandNow(command, { rejectOnFailure: true })),
    [applyCommandNow, enqueue],
  );

  const syncTransitionSources = useCallback(
    (sourceStateIds, { preserveContainerOrder = false } = {}) =>
      enqueue(async () => {
        if (!isTauri()) return null;

        const sourceIds = Array.from(
          new Set(
            (Array.isArray(sourceStateIds) ? sourceStateIds : [sourceStateIds])
              .map((id) => String(id || "").trim())
              .filter(Boolean),
          ),
        );
        if (sourceIds.length === 0) return null;

        // Transition mutations are optimistic local React updates. Wait
        // one frame so editorStateRef observes the committed graph.
        await waitForEditorCommit();
        const editorState = editorStateRef.current || {};
        const plans = sourceIds.map((sourceStateId) =>
          buildRustTransitionSyncPlan({
            ...editorState,
            sourceStateId,
          }),
        );

        // Nested/container transitions are hoisted by the SCXML export
        // rules. Rebuild only the transition projection in Rust so their
        // logical SCXML owner, full event and target-instance routing stay
        // correct without replacing unrelated workflow state.
        if (preserveContainerOrder || plans.some((plan) => plan?.mode === "full")) {
          return syncEditorTransitionsNow(editorState);
        }

        let result = null;
        for (const plan of plans) {
          if (plan?.mode !== "command" || !plan.command) continue;
          result = await applyCommandNow(plan.command);
        }
        return result;
      }),
    [applyCommandNow, enqueue, syncEditorTransitionsNow],
  );

  const syncTransitionsForSource = useCallback(
    (sourceStateId, options) => syncTransitionSources([sourceStateId], options),
    [syncTransitionSources],
  );

  // Read-only queries wait for the current mutation queue as a barrier, but
  // they are not inserted into that queue themselves. This guarantees that
  // they observe every edit already queued at call time without making a
  // potentially expensive validation/analysis query block later UI edits.
  // Repeated queries with the same key are latest-value-wins.
  const runReadQuery = useCallback((key, operation) => {
    editorStateSyncBatchRef.current.tail = null;
    const generation = documentGenerationRef.current;
    const generationKey = `${generation}:read:${String(key || "query")}`;
    const sequence = (readQuerySequenceRef.current.get(generationKey) || 0) + 1;
    readQuerySequenceRef.current.set(generationKey, sequence);

    const mutationBarrier = queueRef.current.catch(() => undefined);
    return mutationBarrier.then(async () => {
      if (
        generation !== documentGenerationRef.current ||
        readQuerySequenceRef.current.get(generationKey) !== sequence
      ) {
        return null;
      }

      try {
        const result = await operation();
        if (
          generation !== documentGenerationRef.current ||
          readQuerySequenceRef.current.get(generationKey) !== sequence
        ) {
          return null;
        }
        return result;
      } finally {
        if (readQuerySequenceRef.current.get(generationKey) === sequence) {
          readQuerySequenceRef.current.delete(generationKey);
        }
      }
    });
  }, []);

  const invalidate = useCallback(() => {
    documentGenerationRef.current += 1;
    readyRef.current = false;
    revisionRef.current = null;
    coalescedSequenceRef.current.clear();
    editorStateSyncBatchRef.current.tail = null;
    readQuerySequenceRef.current.clear();
    slotStateCacheRef.current.entries = new Map();
    lastCommittedSlotSnapshotRef.current = null;
  }, []);

  return {
    applyWorkflowCommand,
    applyWorkflowCommandStrict,
    syncEditorState,
    syncEditorStateAfterCommit,
    syncInsertedEditorStatesAfterCommit,
    syncInsertedParallelLaneStateAfterCommit,
    syncWrappedContainerAfterCommit,
    syncPastedEditorSubgraphAfterCommit,
    syncStateEditorPositions,
    syncStatePosition,
    syncStateParameters,
    syncSlotsAfterCommit,
    syncStateConfigurationAfterCommit,
    syncRemovedStates,
    syncTransitionsForSource,
    syncTransitionSources,
    runReadQuery,
    invalidate,
    validationRevision,
    getRevision: () => revisionRef.current,
  };
}
