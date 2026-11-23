import { lazy, Suspense, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button, InlineFeedback } from "../ui/index.js";

const ConditionModal = lazy(() => import("./ConditionModal.jsx"));
const CreateSlotModal = lazy(() => import("./CreateSlotModal.jsx"));
const CreateSubMachineModal = lazy(() => import("./CreateSubMachineModal.jsx"));
const HintPage = lazy(() => import("./HintPage.jsx"));
const RuntimeCommander = lazy(() => import("./RuntimeCommander.jsx"));

export function CreationDialog({
  children,
  className,
  labelledBy,
  describedBy,
  onCancel,
  busy = false,
  initialFocusRef,
  selectInitialFocus = false,
  dismissOnBackdrop = true,
}) {
  const dialogRef = useRef(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const previouslyFocused = document.activeElement;
    if (!dialog.open) dialog.showModal();

    const preferredFocus = initialFocusRef?.current;
    const initialFocus =
      preferredFocus && !preferredFocus.matches(":disabled")
        ? preferredFocus
        : dialog.querySelector(
            "input:not(:disabled):not([type=hidden]), select:not(:disabled), textarea:not(:disabled)",
          ) ||
          dialog.querySelector("button:not(:disabled)") ||
          dialog;
    initialFocus.focus();
    if (selectInitialFocus) initialFocus.select?.();

    return () => {
      if (dialog.open) dialog.close();
      if (
        previouslyFocused?.isConnected &&
        !previouslyFocused.matches(":disabled") &&
        !previouslyFocused.closest('[hidden], [inert], [aria-hidden="true"]')
      )
        previouslyFocused.focus();
    };
  }, [initialFocusRef, selectInitialFocus]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (busy) dialog.focus();
    else if (document.activeElement === dialog) initialFocusRef?.current?.focus();
  }, [busy, initialFocusRef]);

  const cancel = () => {
    if (!busy) onCancel?.();
  };

  return createPortal(
    <dialog
      ref={dialogRef}
      className={`editor-creation-dialog${className ? ` ${className}` : ""}`}
      aria-modal="true"
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      aria-busy={busy}
      tabIndex={-1}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }}
      onClick={(event) => {
        event.stopPropagation();
        if (dismissOnBackdrop && event.target === event.currentTarget) cancel();
      }}
      onKeyDown={(event) => {
        // Portalled dialogs must also isolate window-level canvas shortcuts.
        event.stopPropagation();
        if (event.defaultPrevented) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          cancel();
          return;
        }
        if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;

        event.preventDefault();
        event.stopPropagation();
        const controls = [
          ...event.currentTarget.querySelectorAll("button, input, select, textarea, a[href], [tabindex]"),
        ].filter(
          (element) =>
            element.tabIndex >= 0 &&
            !element.matches(":disabled") &&
            !element.closest("[hidden], [inert]") &&
            element.type !== "hidden",
        );
        if (controls.length === 0) {
          event.currentTarget.focus();
          return;
        }
        const currentIndex = controls.indexOf(document.activeElement);
        const nextIndex =
          currentIndex < 0
            ? event.shiftKey
              ? controls.length - 1
              : 0
            : (currentIndex + (event.shiftKey ? -1 : 1) + controls.length) % controls.length;
        controls[nextIndex].focus();
      }}
    >
      {children}
    </dialog>,
    document.body,
  );
}

/** Native, centered confirmation window shared by all container deletion paths. */
function ContainerDeletionDialog({ request, onResolve }) {
  const titleId = useId();
  const descriptionId = useId();
  const cancelRef = useRef(null);
  const buttonsRef = useRef([]);
  const options = request.kind === "compound" || request.kind === "parallel"
    ? [
        { id: "cancel", label: "Cancel" },
        { id: "unwrap", label: "Keep children", disabled: !request.canUnwrap },
        { id: "delete", label: "Delete all", destructive: true },
      ]
    : [
        { id: "cancel", label: "Cancel" },
        { id: "delete", label: request.kind === "lane" ? "Delete lane" : "Delete selected", destructive: true },
      ];

  const moveFocus = (direction) => {
    const focusedIndex = buttonsRef.current.indexOf(document.activeElement);
    let next = focusedIndex >= 0 ? focusedIndex : 0;
    for (let i = 0; i < options.length; i += 1) {
      next = (next + direction + options.length) % options.length;
      if (!options[next].disabled) {
        buttonsRef.current[next]?.focus();
        break;
      }
    }
  };

  return (
    <CreationDialog
      className="container-delete-dialog-overlay"
      labelledBy={titleId}
      describedBy={descriptionId}
      initialFocusRef={cancelRef}
      dismissOnBackdrop={false}
      onCancel={() => onResolve("cancel")}
    >
      <div className="container-delete-dialog">
        <h2 id={titleId}>
          {request.kind === "compound" ? "Remove compound?" : request.kind === "parallel" ? "Remove parallel?" :
            request.kind === "lane" ? "Delete parallel lane?" : "Delete container selection?"}
        </h2>
        <p id={descriptionId}>
          <strong>{request.label}</strong>
          {request.descendantCount > 0 && ` contains ${request.descendantCount} descendant state${request.descendantCount === 1 ? "" : "s"}.`}
          {request.kind === "compound"
            ? " Keep the child states or delete the compound and everything inside it."
            : request.kind === "parallel"
              ? " Keep the lane states outside the parallel (reusing existing compounds where possible), or delete everything. Parallel execution ends, and incoming transitions to the parallel are removed."
            : " This also deletes all contained states and their transitions."}
        </p>
        {(request.kind === "compound" || request.kind === "parallel") && !request.canUnwrap && (
          <InlineFeedback tone="warning">
            {request.unwrapReason ||
              "Keeping children is unavailable because this container has its own transitions, entry/exit actions, or state configuration."}
          </InlineFeedback>
        )}
        <div
          className="container-delete-options"
          role="group"
          aria-label="Deletion choices"
          onKeyDown={(event) => {
            if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            moveFocus(["ArrowDown", "ArrowRight"].includes(event.key) ? 1 : -1);
          }}
        >
          {options.map((option, index) => (
            <button
              key={option.id}
              type="button"
              ref={(element) => { buttonsRef.current[index] = element; if (index === 0) cancelRef.current = element; }}
              disabled={option.disabled}
              className={`container-delete-option${option.destructive ? " destructive" : ""}`}
              onClick={() => onResolve(option.id)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>
    </CreationDialog>
  );
}

function UnsavedWorkflowDialog({ title, action, busy, error, status, onResolve }) {
  const dialogRef = useRef(null);
  const cancelButtonRef = useRef(null);
  const labelId = useId();

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const previouslyFocused = document.activeElement;
    if (!dialog.open) dialog.showModal();

    return () => {
      if (dialog.open) dialog.close();
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, []);

  useLayoutEffect(() => {
    if (busy) dialogRef.current.focus();
    else cancelButtonRef.current.focus();
  }, [busy]);

  const resolveChoice = (choice) => {
    if (!busy) onResolve(choice);
  };

  return createPortal(
    <dialog
      ref={dialogRef}
      className="workflow-unsaved-dialog"
      data-workflow-document-guard=""
      aria-modal="true"
      aria-labelledby={`${labelId}-title`}
      aria-describedby={`${labelId}-description`}
      aria-busy={busy}
      tabIndex={-1}
      onCancel={(event) => {
        event.preventDefault();
        resolveChoice("cancel");
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          resolveChoice("cancel");
          return;
        }
        if (event.key !== "Tab") return;

        event.preventDefault();
        event.stopPropagation();
        const buttons = [...event.currentTarget.querySelectorAll("button:not(:disabled)")];
        if (buttons.length === 0) {
          event.currentTarget.focus();
          return;
        }
        const currentIndex = buttons.indexOf(document.activeElement);
        const nextIndex =
          currentIndex < 0
            ? event.shiftKey
              ? buttons.length - 1
              : 0
            : (currentIndex + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length;
        buttons[nextIndex].focus();
      }}
    >
      <h2 id={`${labelId}-title`}>Unsaved changes</h2>
      <p id={`${labelId}-description`}>
        Save changes to <strong>{title}</strong> before{" "}
        {action === "close" ? "closing this workflow" : "opening another workflow"}? Discarding will lose your unsaved
        changes.
      </p>
      {busy && <p role="status">Saving changes...</p>}
      {!busy && status && <p role="status">{status}</p>}
      {error && (
        <InlineFeedback tone="danger" className="workflow-unsaved-dialog-error">
          {error}
        </InlineFeedback>
      )}
      <div className="workflow-unsaved-dialog-actions">
        <Button ref={cancelButtonRef} disabled={busy} onClick={() => resolveChoice("cancel")}>
          Cancel
        </Button>
        <Button
          variant="danger"
          className="workflow-unsaved-dialog-discard"
          disabled={busy}
          onClick={() => resolveChoice("discard")}
        >
          Discard
        </Button>
        <Button
          variant="primary"
          className="workflow-unsaved-dialog-save"
          disabled={busy}
          onClick={() => resolveChoice("save")}
        >
          Save
        </Button>
      </div>
    </dialog>,
    document.body,
  );
}

/** Editor-only grouped transition interaction; actual SCXML transitions stay individual. */
function TransitionGroupDialog({ group }) {
  const titleId = useId();
  const [selectedIds, setSelectedIds] = useState(() => new Set(
    (group.kind === "create" ? group.sources : group.members).map((item) => item.id),
  ));
  const [events, setEvents] = useState(() => Object.fromEntries(
    (group.sources || []).map((source) => [source.id, source.events?.[0] || ""]),
  ));
  const [targetId, setTargetId] = useState(group.targetId || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const creating = group.kind === "create";
  const entries = creating ? group.sources : group.members;
  // Build an inspector tree from the actual container ancestry. A nested
  // compound is a sub-group, never a second copy of its SCXML transitions.
  const tree = { id: "root", groups: new Map(), sources: new Map() };
  entries.forEach((entry) => {
    let branch = tree;
    (entry.path || []).forEach((part) => {
      if (!branch.groups.has(part.id)) {
        branch.groups.set(part.id, { id: part.id, label: part.label, groups: new Map(), sources: new Map() });
      }
      branch = branch.groups.get(part.id);
    });
    if (!branch.sources.has(entry.sourceId)) {
      branch.sources.set(entry.sourceId, { label: entry.sourceLabel, entries: [] });
    }
    branch.sources.get(entry.sourceId).entries.push(entry);
  });
  const descendantEntries = (branch) => [
    ...[...branch.sources.values()].flatMap((section) => section.entries),
    ...[...branch.groups.values()].flatMap(descendantEntries),
  ];
  const toggleEntry = (id) => setSelectedIds((previous) => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const toggleSource = (sourceEntries) => setSelectedIds((previous) => {
    const next = new Set(previous);
    const selected = sourceEntries.every((entry) => next.has(entry.id));
    sourceEntries.forEach((entry) => selected ? next.delete(entry.id) : next.add(entry.id));
    return next;
  });
  const apply = async (kind) => {
    if (!selectedIds.size || busy) return;
    setError("");
    setBusy(true);
    try {
      await group.onApply({ kind, ids: [...selectedIds], targetId, events });
    } catch (failure) {
      setError(String(failure?.message || failure || "The transition operation could not be completed."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <CreationDialog
      className="transition-group-dialog-overlay"
      labelledBy={titleId}
      onCancel={group.onClose}
      busy={busy}
    >
      <div className="transition-group-dialog">
        <div className="slot-create-modal-header">
          <h3 id={titleId}>{creating ? "Create container transitions" : "Grouped transitions"}</h3>
        </div>
        <p>
          <strong>{group.contextLabel}</strong> → <strong>{group.targetLabel || "Select target"}</strong>
        </p>
        {creating && (
          <p className="transition-group-description">
            Choose source skills and an event for each. Nested containers are available; sourced sub-state machines expose only their declared events.
          </p>
        )}
        <div className="transition-group-actions">
          <button type="button" disabled={busy} onClick={() => setSelectedIds(new Set(entries.map((entry) => entry.id)))}>
            Select all
          </button>
          <button type="button" disabled={busy} onClick={() => setSelectedIds(new Set())}>
            Select none
          </button>
          <span>{selectedIds.size} / {entries.length} selected</span>
        </div>
        <div className="transition-group-source-list">
          {(() => {
            const renderBranch = (branch) => (
              <>
                {[...branch.groups.values()].map((nested) => (
                  <details className="transition-group-nested" key={nested.id}>
                    <summary className="transition-group-nested-heading">
                      <input
                        type="checkbox"
                        aria-label={`Select all transitions in ${nested.label}`}
                        disabled={busy}
                        checked={descendantEntries(nested).every((entry) => selectedIds.has(entry.id))}
                        onClick={(event) => event.stopPropagation()}
                        onChange={() => toggleSource(descendantEntries(nested))}
                      />
                      <strong>{nested.label}</strong>
                    </summary>
                    <div className="transition-group-nested-children">{renderBranch(nested)}</div>
                  </details>
                ))}
                {[...branch.sources.entries()].map(([sourceId, section]) => (
                  <details className="transition-group-source" key={sourceId}>
                    <summary className="transition-group-source-heading">
                      <input
                        type="checkbox"
                        aria-label={`Select all transitions from ${section.label}`}
                        checked={section.entries.every((entry) => selectedIds.has(entry.id))}
                        ref={(input) => { if (input) input.indeterminate = section.entries.some((entry) => selectedIds.has(entry.id)) && !section.entries.every((entry) => selectedIds.has(entry.id)); }}
                        onClick={(event) => event.stopPropagation()}
                        onChange={() => toggleSource(section.entries)}
                        disabled={busy}
                      />
                      <strong>{section.label}</strong>
                    </summary>
              {section.entries.map((entry) => (
                <div key={entry.id} className="transition-group-member">
                  <label className="transition-group-member-label">
                    <input type="checkbox" checked={selectedIds.has(entry.id)} onChange={() => toggleEntry(entry.id)} disabled={busy} />
                    <span>
                      {creating ? "New transition" : `${entry.event || "(no event)"} → ${entry.targetLabel || entry.targetId}`}
                      {!creating && entry.condition && <small> · Condition: {entry.condition}</small>}
                      {!creating && entry.assignmentCount > 0 && <small> · {entry.assignmentCount} assignment(s)</small>}
                    </span>
                  </label>
                  {creating ? (
                    <input
                      type="text"
                      aria-label={`Event for ${section.label}`}
                      placeholder={entry.events?.length ? "Select or enter event" : "SCXML event descriptor"}
                      list={`transition-group-events-${entry.id}`}
                      value={events[entry.id] || ""}
                      onChange={(event) => setEvents((current) => ({ ...current, [entry.id]: event.target.value }))}
                      disabled={busy || !selectedIds.has(entry.id)}
                    />
                  ) : (
                    <button type="button" onClick={() => group.onInspect?.(entry)} disabled={busy}>Inspect</button>
                  )}
                  {creating && (
                    <datalist id={`transition-group-events-${entry.id}`}>
                      {(entry.events || []).map((eventName) => <option key={eventName} value={eventName} />)}
                    </datalist>
                  )}
                </div>
              ))}
                  </details>
                ))}
              </>
            );
            return renderBranch(tree);
          })()}
          {!entries.length && <p>No eligible source transitions were found.</p>}
        </div>
        <label className="transition-group-target-picker">
          Destination
          <select value={targetId} onChange={(event) => setTargetId(event.target.value)} disabled={busy}>
            {!targetId && <option value="">Select target</option>}
            {group.targets.map((target) => <option key={target.id} value={target.id}>{target.label}</option>)}
          </select>
        </label>
        {(error || group.error) && <InlineFeedback tone="danger">{error || group.error}</InlineFeedback>}
        <div className="transition-group-actions transition-group-footer">
          <Button onClick={group.onClose} disabled={busy}>Close</Button>
          {creating ? (
            <Button variant="primary" disabled={busy || !selectedIds.size || !targetId} onClick={() => apply("create")}>
              Create {selectedIds.size} transition(s)
            </Button>
          ) : (
            <>
              <Button disabled={busy || !selectedIds.size} onClick={() => apply("remove")}>Delete selected</Button>
              <Button variant="primary" disabled={busy || !selectedIds.size || !targetId} onClick={() => apply("redirect")}>
                Redirect selected
              </Button>
            </>
          )}
        </div>
      </div>
    </CreationDialog>
  );
}

export default function EditorOverlays({
  loading,
  runtimePreparation,
  hint,
  subMachine,
  tabPathTooltip,
  condition,
  slots,
  transitionGroup = null,
  containerDeletion = null,
  slotRename = null,
  documentGuard = null,
  runtimeCommander = null,
}) {
  const progressPercent = Math.round(Math.max(0, Math.min(1, runtimePreparation?.progress || 0)) * 100);
  const renameCancelButtonRef = useRef(null);
  const renameTitleId = useId();
  const renameDescriptionId = useId();
  const affectedBindings = new Map();
  for (const binding of slotRename?.pending?.plan.bindings || []) {
    const key = JSON.stringify([binding.nodeId, binding.access]);
    if (!affectedBindings.has(key)) affectedBindings.set(key, binding);
  }

  return (
    <>
      {loading && (
        <div
          className="state-machine-loading-overlay"
          role="status"
          aria-live="polite"
          aria-label={`Loading ${loading.label}`}
        >
          <div className="state-machine-loading-card">
            <div className="state-machine-loading-spinner" aria-hidden="true" />
            <div className="state-machine-loading-title">Loading state machine</div>
            <div className="state-machine-loading-label">{loading.label}</div>
          </div>
        </div>
      )}
      {runtimePreparation && (
        <div
          className="runtime-replay-loading-overlay"
          role="status"
          aria-live="polite"
          aria-label={`Preparing runtime replay ${runtimePreparation.fileName || ""}`}
        >
          <div className="runtime-replay-loading-card">
            <div className="runtime-replay-loading-spinner" aria-hidden="true" />
            <div className="runtime-replay-loading-title">Preparing runtime replay</div>
            <div className="runtime-replay-loading-file">{runtimePreparation.fileName}</div>
            <div className="runtime-replay-loading-phase">{runtimePreparation.phase}</div>
            <div className="runtime-replay-loading-progress" aria-hidden="true">
              <span style={{ width: `${Math.max(0, Math.min(1, runtimePreparation.progress || 0)) * 100}%` }} />
            </div>
            <div className="runtime-replay-loading-percent">{progressPercent}%</div>
          </div>
        </div>
      )}

      {transitionGroup && <TransitionGroupDialog key={transitionGroup.dialogKey} group={transitionGroup} />}
      {containerDeletion && <ContainerDeletionDialog key={containerDeletion.request.token} {...containerDeletion} />}

      <Suspense fallback={null}>
        {runtimeCommander && <RuntimeCommander {...runtimeCommander} />}
        {hint.isOpen && <HintPage onClose={hint.onClose} />}
        {subMachine.pending && (
          <CreateSubMachineModal
            isOpen
            defaultDirectory={subMachine.pending.defaultDirectory || ""}
            defaultFileName={subMachine.pending.defaultFileName || "SubMachine.xml"}
            onCancel={subMachine.onCancel}
            onConfirm={subMachine.onConfirm}
          />
        )}
        {condition.drawer.isOpen && (
          <ConditionModal
            isOpen
            onClose={condition.onClose}
            onConfirm={condition.onConfirm}
            onAddParameter={condition.onAddParameter}
            globalVariables={condition.variables}
            graphEdges={condition.graphEdges}
            liveCandidateTransitions={condition.liveCandidateTransitions}
            sharedContainerExits={condition.sharedContainerExits}
            sourceNodeName={condition.drawer.sourceNodeName}
            sourceEventName={condition.drawer.sourceEventName}
            candidateTransitions={condition.drawer.candidateTransitions}
            availableEvents={condition.drawer.availableEvents}
            availableTargets={condition.drawer.availableTargets}
            initialTransitionId={condition.drawer.initialTransitionId}
            draftSessionKey={condition.drawer.draftSessionKey}
            initialFocusSection={condition.drawer.initialFocusSection}
            onHoverTransitionEdge={condition.onHoverTransitionEdge}
            initialTargetId={condition.drawer.initialTargetId}
            targetOnlyMode={condition.drawer.targetOnlyMode}
            groupMemberMode={condition.drawer.groupMemberMode}
            containerEventMode={condition.drawer.containerEventMode}
            defaultScope={condition.drawer.defaultScope}
          />
        )}
        {slots.isOpen && (
          <CreateSlotModal isOpen onClose={slots.onClose} onCreate={slots.onCreate} skillSlotOptions={slots.options} />
        )}
      </Suspense>

      {documentGuard && (
        <UnsavedWorkflowDialog key={`${documentGuard.tabId}:${documentGuard.action}`} {...documentGuard} />
      )}

      {slotRename?.pending && (
        <CreationDialog
          className="slot-create-modal-overlay"
          labelledBy={renameTitleId}
          describedBy={renameDescriptionId}
          onCancel={slotRename.onCancel}
          initialFocusRef={renameCancelButtonRef}
        >
          <div className="slot-create-modal slot-rename-dialog">
            <div className="slot-create-modal-header">
              <h3 id={renameTitleId}>Rename Parent Slot</h3>
            </div>
            <p id={renameDescriptionId}>
              Connect <strong>{slotRename.pending.childLabel}</strong> by renaming the parent slot{" "}
              <code>/{slotRename.pending.plan.oldPath}</code> to the child's fixed path{" "}
              <code>/{slotRename.pending.plan.newPath}</code>?
            </p>
            <p>
              The sourced child <code>{slotRename.pending.childSource}</code> will not be changed.
            </p>
            <p>Affected parent bindings:</p>
            <ul className="slot-rename-affected">
              {[...affectedBindings].map(([key, binding]) => (
                <li key={key}>
                  {binding.nodeLabel}{" "}
                  <span className={`slot-access-badge slot-access-${binding.access}`}>
                    {binding.access === "read" ? "Read" : "Write"}
                  </span>
                </li>
              ))}
              {affectedBindings.size === 0 && <li>No existing parent skill bindings.</li>}
            </ul>
            <div className="slot-rename-actions">
              <Button ref={renameCancelButtonRef} onClick={slotRename.onCancel}>
                Cancel
              </Button>
              <Button variant="primary" onClick={slotRename.onConfirm}>
                Rename and Connect
              </Button>
            </div>
          </div>
        </CreationDialog>
      )}

      {tabPathTooltip &&
        createPortal(
          <div className="workflow-tab-path-tooltip" style={{ left: tabPathTooltip.left, top: tabPathTooltip.top }}>
            {tabPathTooltip.path}
          </div>,
          document.body,
        )}
    </>
  );
}
