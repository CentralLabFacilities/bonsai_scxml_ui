import { memo, useState } from "react";
import { FiArrowRight, FiChevronDown, FiChevronRight, FiEdit2, FiGitBranch, FiLayers } from "react-icons/fi";
import { NodeReferenceCard } from "./DetailsPanelPrimitives.jsx";
import { getExitTokenType } from "./selectors.js";
import { getTransitionExitToken } from "../../utils/transitionEvents.js";
import { isEditorInternalEvent } from "../../utils/transitionEventValidation.js";

/**
 * One presentation model for container and selected-edge Details. These rows
 * reference existing SCXML transitions; nesting and group headings are never
 * writable transition records. Keep the input order (SCXML priority) intact.
 */
export function buildTransitionHierarchy(transitions = []) {
  const branch = () => ({ containers: new Map(), skills: new Map(), count: 0 });
  const root = branch();
  const seen = new Set();
  for (const item of transitions || []) {
    if (!item) continue;
    const edgeId = String(item.edgeId || "");
    const sourceId = String(item.sourceId || item.sourceNodeId || "");
    const sourceHandle = String(item.sourceHandle || item.eventId || "");
    const targetId = String(item.targetId || item.targetNodeId || "");
    // Preserve separate transition IDs, including multiple events from one
    // source to the same target. Legacy shared records may have distinct
    // source handles on the same semantic edge.
    const identity = `${edgeId}\u001f${sourceId}\u001f${sourceHandle}\u001f${targetId}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    const candidateEvent = String(item.event ?? item.eventDisplayName ?? item.eventId ?? "").trim();
    // Do not turn a legacy routing handle into a displayed SCXML descriptor.
    // This is a view-only fallback; the original model is never rewritten.
    const event = isEditorInternalEvent(candidateEvent) ? "Unresolved imported event" : candidateEvent;
    const condition = String(item.condition ?? item.cond ?? "").trim();
    const assignments = Array.isArray(item.assignments) ? item.assignments : [];
    const row = {
      ...item,
      edgeId,
      sourceId,
      sourceHandle,
      sourceLabel: String(item.sourceLabel || item.sourceDisplayName || sourceId || "Unknown source"),
      sourceType: item.sourceType || "",
      targetId,
      targetLabel: String(item.targetLabel || item.targetDisplayName || targetId || "Unknown target"),
      event,
      condition,
      assignments,
      assignmentCount: item.assignmentCount ?? assignments.length,
      identity,
    };
    let current = root;
    current.count += 1;
    for (const container of item.path || []) {
      if (!container?.id) continue;
      if (!current.containers.has(container.id)) {
        current.containers.set(container.id, {
          ...branch(), id: container.id, label: String(container.label || container.id), type: container.type || "compound",
        });
      }
      current = current.containers.get(container.id);
      current.count += 1;
    }
    if (!current.skills.has(sourceId)) {
      current.skills.set(sourceId, {
        id: sourceId, label: row.sourceLabel, sourceType: row.sourceType, rows: [],
      });
    }
    current.skills.get(sourceId).rows.push(row);
  }
  return root;
}

function CollapseToggle({ expanded, onToggle, label, count, kind }) {
  return (
    <button
      type="button"
      className="transition-tree-toggle"
      aria-expanded={expanded}
      aria-label={`${expanded ? "Collapse" : "Expand"} ${kind} ${label}`}
      onClick={onToggle}
    >
      {expanded ? <FiChevronDown aria-hidden="true" /> : <FiChevronRight aria-hidden="true" />}
      <span className="transition-tree-toggle-label">{label}</span>
      <span className="transition-tree-count">{count}</span>
    </button>
  );
}

function TransitionRow({ item, onEdit, onNavigateNode, onHoverNode, onHoverEdge }) {
  const eventType = getExitTokenType(
    item.sourceHandle && !item.sourceHandle.startsWith("imported-")
      ? item.sourceHandle
      : getTransitionExitToken(item.event, item.sourceLabel),
  );
  const assignmentCount = item.assignmentCount || 0;
  const open = (section) => onEdit?.(item, section);
  const handleDoubleClick = (event) => {
    // Source/target references navigate to nodes and never trigger editing.
    if (event.target.closest("button, [role='button']")) return;
    open();
  };
  return (
    <div
      className={`slot-text-field compact-slot-card exit-token-card exit-token-${eventType} transition-tree-item`}
      onDoubleClick={handleDoubleClick}
      onMouseEnter={(event) => onHoverEdge?.(item.edgeId || null, event)}
      onMouseLeave={(event) => onHoverEdge?.(null, event)}
      data-transition-id={item.edgeId}
    >
      <div className="compact-slot-header transition-tree-item-heading">
        <span className="compact-slot-name detail-card-title" title={item.event || "No event"}>
          {item.event || "(no event)"}
        </span>
        <div className="exit-token-header-actions">
          {item.condition && (
            <button
              type="button" className="editor-transition-annotation"
              title={`Condition: ${item.condition}`} aria-label="Edit transition condition"
              onClick={(event) => { event.stopPropagation(); open("condition"); }}
            >c</button>
          )}
          {assignmentCount > 0 && (
            <button
              type="button" className="editor-transition-annotation"
              title={`${assignmentCount} assignment(s)`} aria-label="Edit transition assignments"
              onClick={(event) => { event.stopPropagation(); open("assignment"); }}
            >a</button>
          )}
          {onEdit && (
            <button
              type="button" className="transition-inspector-edit" aria-label={`Edit ${item.event || "transition"}`}
              onClick={(event) => { event.stopPropagation(); open(); }}
            >
              <FiEdit2 size={12} aria-hidden="true" /> Edit
            </button>
          )}
        </div>
      </div>
      <div className="transition-tree-target">
        <FiArrowRight className="exit-token-route-arrow" size={16} aria-hidden="true" />
        {item.targetId ? (
          <NodeReferenceCard
            nodeId={item.targetId}
            name={item.targetLabel}
            badge="Target"
            className="slot-text-field compact-slot-card slot-access-skill-card exit-token-node-reference exit-token-route-reference"
            onNavigate={onNavigateNode}
            onHover={onHoverNode}
            hoverFallbackId={item.targetId}
          />
        ) : (
          <span className="transition-tree-unresolved">{item.targetLabel}</span>
        )}
      </div>
      {item.condition && <div className="detail-description transition-tree-expression">Condition: {item.condition}</div>}
      {item.assignments.length > 0 && (
        <div className="transition-tree-assignments">
          {item.assignments.map((assignment, i) => (
            <div key={`${item.identity}-assignment-${i}`}>
              {assignment.location || assignment.key || "?"} = {String(assignment.expr ?? assignment.expression ?? "")}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function SkillBranch({ skill, onEdit, onNavigateNode, onHoverNode, onHoverEdge }) {
  const [expanded, setExpanded] = useState(true);
  // Do not falsely label a container-owned legacy transition as a skill.
  const unresolvedSource = ["compound", "parallel", "parallelLane"].includes(skill.sourceType);
  const sourceKind = unresolvedSource ? "Source state (unresolved skill)" : "Source skill";
  return (
    <section className="transition-tree-skill">
      <div className="transition-tree-skill-heading">
        <CollapseToggle
          expanded={expanded} onToggle={() => setExpanded((value) => !value)}
          label={sourceKind} count={skill.rows.length} kind="skill"
        />
        {skill.id ? (
          <NodeReferenceCard
            nodeId={skill.id} name={skill.label} badge={unresolvedSource ? "Source state" : "Source skill"}
            className="slot-text-field compact-slot-card slot-access-skill-card exit-token-node-reference transition-tree-source-card"
            onNavigate={onNavigateNode} onHover={onHoverNode}
          />
        ) : (
          <span className="transition-tree-unresolved">{skill.label}</span>
        )}
      </div>
      {expanded && (
        <div className="transition-tree-skill-rows">
          {skill.rows.map((item) => (
            <TransitionRow
              key={item.identity} item={item} onEdit={onEdit}
              onNavigateNode={onNavigateNode} onHoverNode={onHoverNode} onHoverEdge={onHoverEdge}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function ContainerBranch({ container, ...handlers }) {
  const [expanded, setExpanded] = useState(true);
  const type = container.type === "parallelLane" ? "Lane" : container.type === "parallel" ? "Parallel" : "Compound";
  return (
    <section className="transition-tree-container">
      <div className="transition-tree-container-heading">
        {container.type === "parallelLane" ? <FiGitBranch aria-hidden="true" /> : <FiLayers aria-hidden="true" />}
        <CollapseToggle
          expanded={expanded} onToggle={() => setExpanded((value) => !value)}
          label={`${type} · ${container.label}`} count={container.count} kind="container"
        />
      </div>
      {expanded && <TransitionTreeBranch branch={container} {...handlers} />}
    </section>
  );
}

function TransitionTreeBranch({ branch, ...handlers }) {
  return (
    <div className="transition-tree-children">
      {[...branch.containers.values()].map((container) => (
        <ContainerBranch key={container.id} container={container} {...handlers} />
      ))}
      {[...branch.skills.values()].map((skill) => (
        <SkillBranch key={skill.id} skill={skill} {...handlers} />
      ))}
    </div>
  );
}

/** Shared renderer: the container panel supplies all exits; a selected visual
 * group supplies only its actual member transitions. No group-level edits. */
function TransitionHierarchy({ transitions = [], onEdit, onNavigateNode, onHoverNode, onHoverEdge }) {
  const tree = buildTransitionHierarchy(transitions);
  if (!tree.count) {
    return <p className="transition-tree-empty">No outgoing transitions.</p>;
  }
  return (
    <div className="transition-tree" aria-label="Transitions by container, lane and source skill">
      <TransitionTreeBranch
        branch={tree} onEdit={onEdit} onNavigateNode={onNavigateNode}
        onHoverNode={onHoverNode} onHoverEdge={onHoverEdge}
      />
    </div>
  );
}

export default memo(TransitionHierarchy);
