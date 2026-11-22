import { lazy, Suspense, useCallback, useState } from "react";
import ProblemsPanel from "./ProblemsPanel.jsx";
import RuntimeChangesPanel from "./RuntimeChangesPanel.jsx";
import WorkflowPanel from "./WorkflowPanel.jsx";
import TransitionHierarchy from "./TransitionHierarchy.jsx";

const DetailsPanel = lazy(() => import("./DetailsPanel.jsx"));

const handleInspectorTabKeyDown = (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;

  const buttons = [...event.currentTarget.querySelectorAll('[role="tab"]')];
  const index = buttons.indexOf(event.target);
  if (index < 0) return;

  let nextIndex = null;
  if (event.key === "Home") nextIndex = 0;
  else if (event.key === "End") nextIndex = buttons.length - 1;
  else if (event.key === "ArrowLeft") {
    nextIndex = (index - 1 + buttons.length) % buttons.length;
  } else if (event.key === "ArrowRight") {
    nextIndex = (index + 1) % buttons.length;
  }

  if (nextIndex === null) return;
  event.preventDefault();
  event.stopPropagation();
  buttons[nextIndex].focus();
  buttons[nextIndex].click();
};

function InspectorTab({ id, active, onClick, children }) {
  return (
    <button
      type="button"
      id={`inspector-tab-${id}`}
      role="tab"
      aria-selected={active}
      aria-controls="inspector-tab-panel"
      tabIndex={active ? 0 : -1}
      className={`right-panel-tab ${active ? "active" : ""}`}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

/** Both views render the same transition hierarchy and link to the same
 * semantic editing workflow. The visual group/context is not a source skill. */
function TransitionGroupDetails({ group, onInspectMember, onNavigateNode, onHoverNode }) {
  return (
    <section className="details-panel transition-group-inspector" aria-label="Grouped transition details">
      <h3>Grouped transitions</h3>
      <TransitionHierarchy
        transitions={group.members}
        onEdit={onInspectMember}
        onNavigateNode={onNavigateNode}
        onHoverNode={onHoverNode}
      />
    </section>
  );
}

function IndividualTransitionDetails({ transition, onEdit, onNavigateNode, onHoverNode }) {
  return (
    <section className="details-panel transition-group-inspector" aria-label="Transition details">
      <h3>Transition</h3>
      <TransitionHierarchy
        transitions={[transition]}
        onEdit={onEdit}
        onNavigateNode={onNavigateNode}
        onHoverNode={onHoverNode}
      />
    </section>
  );
}

export default function EditorInspectorPanel({
  rightPanelTab,
  setRightPanelTab,
  selection,
  dataModel,
  problems,
  runtime,
  details,
}) {
  const [newParamId, setNewParamId] = useState("");
  const [newParamExpr, setNewParamExpr] = useState("");
  const selectedNode = selection.selectedNode;
  const selectedTransitionGroup = selection.transitionGroup;
  const selectedTransition = selection.selectedTransition;
  const inspectorTab = rightPanelTab === "details" && !selectedNode && !selectedTransitionGroup && !selectedTransition
    ? "datamodel" : rightPanelTab;
  const addParameter = dataModel.onAddParameter;
  const setRuntimePanelOpen = runtime.setPanelOpen;

  const handleAddParameter = useCallback(
    (parameterId, parameterExpr) => {
      if (!String(parameterId || "").trim()) return false;
      if (addParameter(parameterId, parameterExpr) === false) return false;
      setNewParamId("");
      setNewParamExpr("");
      return true;
    },
    [addParameter],
  );
  const handleToggleRuntimePanel = useCallback(() => setRuntimePanelOpen((value) => !value), [setRuntimePanelOpen]);

  return (
    <div className="right-panel-shell">
      <div className="right-panel-tabs" role="tablist" aria-label="Inspector" onKeyDown={handleInspectorTabKeyDown}>
        <InspectorTab
          id="datamodel"
          active={inspectorTab === "datamodel"}
          onClick={() => setRightPanelTab("datamodel")}
        >
          Data
        </InspectorTab>

        {(selectedNode || selectedTransitionGroup || selectedTransition) && (
          <InspectorTab id="details" active={inspectorTab === "details"} onClick={() => setRightPanelTab("details")}>
            {selectedTransitionGroup || selectedTransition ? "Transition Details" : selectedNode.type === "slot" ? "Slot Details" : "Skill Detail"}
          </InspectorTab>
        )}

        <InspectorTab id="problems" active={inspectorTab === "problems"} onClick={() => setRightPanelTab("problems")}>
          <span>Problems</span>
          {problems.items.length > 0 && (
            <span className={`right-panel-problem-count ${problems.errorCount > 0 ? "has-errors" : "warnings-only"}`}>
              {problems.items.length}
            </span>
          )}
        </InspectorTab>
      </div>

      {runtime.log && (
        <RuntimeChangesPanel
          isOpen={runtime.panelOpen}
          onToggle={handleToggleRuntimePanel}
          playback={runtime.playback}
          changes={runtime.changes}
        />
      )}

      <div
        className="right-panel-content"
        id="inspector-tab-panel"
        role="tabpanel"
        aria-labelledby={`inspector-tab-${inspectorTab}`}
        tabIndex={0}
      >
        {inspectorTab === "datamodel" && (
          <WorkflowPanel
            globalDataModel={dataModel.global}
            inheritedGlobalDataModel={dataModel.inherited}
            descendantGlobalDataModel={dataModel.descendant}
            newParamId={newParamId}
            setNewParamId={setNewParamId}
            newParamExpr={newParamExpr}
            setNewParamExpr={setNewParamExpr}
            onUpdateGlobalParam={dataModel.onUpdateParameter}
            onAddParameter={handleAddParameter}
            onDeleteParameter={dataModel.onDeleteParameter}
          />
        )}

        {inspectorTab === "problems" && (
          <ProblemsPanel
            problems={problems.items}
            validationStatus={problems.status}
            onProblemClick={problems.onClick}
            selectedNode={selectedNode}
          />
        )}

        {inspectorTab === "details" && selectedTransitionGroup && (
          <TransitionGroupDetails
            group={selectedTransitionGroup}
            onInspectMember={selection.onInspectGroupMember}
            onNavigateNode={details.callbacks.onNavigateTransitionNode}
            onHoverNode={details.callbacks.onHoverTransitionNode}
          />
        )}

        {inspectorTab === "details" && !selectedTransitionGroup && selectedTransition && (
          <IndividualTransitionDetails
            transition={selectedTransition}
            onEdit={selection.onInspectSelectedTransition}
            onNavigateNode={details.callbacks.onNavigateTransitionNode}
            onHoverNode={details.callbacks.onHoverTransitionNode}
          />
        )}

        {inspectorTab === "details" && selectedNode && (
          <Suspense fallback={null}>
            <DetailsPanel
              {...details.callbacks}
              selectedNode={selectedNode}
              fetchSkillData={details.fetchSkillData}
              skillLibraryRefreshVersion={details.skillLibraryRefreshVersion}
              cloneSourceNode={selection.cloneSourceNode}
              cloneNodes={selection.cloneNodes}
              containerOutgoingTransitions={selection.containerOutgoingTransitions}
              skillOutgoingTransitions={selection.skillOutgoingTransitions}
              skillSharedExits={selection.skillSharedExits}
              parallelLanes={selection.parallelLanes}
              hasInitialNode={selection.hasInitialNode}
              activeTab={details.activeTab}
              setActiveTab={details.setActiveTab}
              availableTargetNodes={details.availableTargetNodes}
              globalDataModel={selection.actionDataModel}
              actionValueVariables={selection.actionExpressionVariables}
              availableSlotPaths={details.availableSlotPaths}
              slotDetails={selection.slotDetails}
              parameterFocusRequest={details.parameterFocusRequest}
              slotFocusRequest={details.slotFocusRequest}
              transitionFocusRequest={details.transitionFocusRequest}
            />
          </Suspense>
        )}
      </div>
    </div>
  );
}
