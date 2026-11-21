use std::sync::RwLock;

use crate::core::model::{StateId, TransitionId, Workflow, WorkflowIndex};

use super::commands::{apply_command, WorkflowCommandChanges};
use super::types::{
    WorkflowCommandDto, WorkflowCommandResultDto, WorkflowDocumentSnapshotDto,
    WorkflowMetadataPatchDto, WorkflowPatchDto,
};

#[derive(Default)]
pub(crate) struct WorkflowDocumentStore {
    inner: RwLock<StoreState>,
}

#[derive(Default)]
struct StoreState {
    revision: u64,
    active: Option<StoredWorkflow>,
}

struct StoredWorkflow {
    workflow: Workflow,
    index: WorkflowIndex,
}

impl StoredWorkflow {
    fn new(workflow: Workflow) -> Self {
        let index = WorkflowIndex::new(&workflow);
        Self { workflow, index }
    }
}

impl WorkflowDocumentStore {
    pub(crate) fn replace(&self, workflow: Workflow) -> Result<u64, String> {
        let mut state = self.write()?;
        state.revision = state.revision.saturating_add(1).max(1);
        state.active = Some(StoredWorkflow::new(workflow));
        Ok(state.revision)
    }

    pub(crate) fn replace_if_revision(
        &self,
        workflow: Workflow,
        expected_revision: Option<u64>,
    ) -> Result<WorkflowDocumentSnapshotDto, String> {
        let mut state = self.write()?;
        check_revision(&state, expected_revision)?;
        state.revision = state.revision.saturating_add(1).max(1);
        state.active = Some(StoredWorkflow::new(workflow));
        snapshot_from_state(&state).ok_or_else(|| "Workflow document was not stored".to_string())
    }

    pub(crate) fn clear(&self) -> Result<(), String> {
        let mut state = self.write()?;
        state.revision = state.revision.saturating_add(1).max(1);
        state.active = None;
        Ok(())
    }

    pub(crate) fn snapshot(&self) -> Result<Option<WorkflowDocumentSnapshotDto>, String> {
        let state = self.read()?;
        Ok(snapshot_from_state(&state))
    }

    /// Execute a read-only query against the authoritative workflow without
    /// cloning or serializing the document. The read lock is held only for the
    /// duration of the supplied query.
    pub(crate) fn inspect_active<T>(
        &self,
        query: impl FnOnce(u64, &Workflow, &WorkflowIndex) -> T,
    ) -> Result<T, String> {
        let state = self.read()?;
        let stored = state
            .active
            .as_ref()
            .ok_or_else(|| "No active workflow document is loaded".to_string())?;
        Ok(query(state.revision, &stored.workflow, &stored.index))
    }

    pub(crate) fn apply(
        &self,
        expected_revision: Option<u64>,
        command: WorkflowCommandDto,
    ) -> Result<WorkflowCommandResultDto, String> {
        let mut state = self.write()?;
        check_revision(&state, expected_revision)?;

        let stored = state
            .active
            .as_mut()
            .ok_or_else(|| "No active workflow document is loaded".to_string())?;
        let changes = apply_command(&mut stored.workflow, &stored.index, command)?;
        if changes.index_changed {
            stored.index = WorkflowIndex::new(&stored.workflow);
        }
        state.revision = state.revision.saturating_add(1).max(1);

        command_result(&state, changes)
    }

    fn read(&self) -> Result<std::sync::RwLockReadGuard<'_, StoreState>, String> {
        self.inner
            .read()
            .map_err(|_| "Workflow document store lock is poisoned".to_string())
    }

    fn write(&self) -> Result<std::sync::RwLockWriteGuard<'_, StoreState>, String> {
        self.inner
            .write()
            .map_err(|_| "Workflow document store lock is poisoned".to_string())
    }
}

fn check_revision(state: &StoreState, expected_revision: Option<u64>) -> Result<(), String> {
    if let Some(expected) = expected_revision {
        if expected != state.revision {
            return Err(format!(
                "Workflow revision conflict: expected {expected}, current {}",
                state.revision
            ));
        }
    }
    Ok(())
}

fn snapshot_from_state(state: &StoreState) -> Option<WorkflowDocumentSnapshotDto> {
    state
        .active
        .as_ref()
        .map(|stored| WorkflowDocumentSnapshotDto {
            revision: state.revision,
            workflow: stored.workflow.to_dto(),
        })
}

fn command_result(
    state: &StoreState,
    mut changes: WorkflowCommandChanges,
) -> Result<WorkflowCommandResultDto, String> {
    let stored = state
        .active
        .as_ref()
        .ok_or_else(|| "No active workflow document is loaded".to_string())?;

    changes.changed_state_ids.sort();
    changes.changed_state_ids.dedup();
    changes.changed_transition_ids.sort();
    changes.changed_transition_ids.dedup();

    let mut changed_states = Vec::new();
    let mut removed_state_ids = Vec::new();
    if !changes.omit_state_patch {
        for raw_id in &changes.changed_state_ids {
            let id = StateId::from(raw_id.as_str());
            if let Some(state) = stored.index.state(&stored.workflow, &id) {
                changed_states.push(state.to_dto());
            } else {
                removed_state_ids.push(raw_id.clone());
            }
        }
    }

    let mut changed_transitions = Vec::new();
    let mut removed_transition_ids = Vec::new();
    for raw_id in &changes.changed_transition_ids {
        let id = TransitionId::from(raw_id.as_str());
        if let Some(transition) = stored.index.transition(&stored.workflow, &id) {
            changed_transitions.push(transition.to_dto());
        } else {
            removed_transition_ids.push(raw_id.clone());
        }
    }

    let data_model = changes.data_model_changed.then(|| {
        stored
            .workflow
            .data_model
            .iter()
            .map(|entry| entry.to_dto())
            .collect::<Vec<_>>()
    });
    let slot_declarations = changes.slot_declarations_changed.then(|| {
        stored
            .workflow
            .slot_declarations
            .iter()
            .map(|slot| slot.to_dto())
            .collect::<Vec<_>>()
    });

    let slot_definitions = changes.slot_definitions_changed.then(|| {
        stored.workflow.slot_definitions.iter().map(|slot| slot.to_dto()).collect::<Vec<_>>()
    });
    let patch = WorkflowPatchDto {
        metadata: WorkflowMetadataPatchDto {
            name: stored.workflow.name.clone(),
            initial_state_id: stored
                .workflow
                .initial_state_id
                .as_ref()
                .map(|id| id.as_str().to_string()),
            initial_scxml_state_id: stored.workflow.initial_scxml_state_id.clone(),
        },
        states: changed_states,
        removed_state_ids,
        transitions: changed_transitions,
        removed_transition_ids,
        transition_order: changes.transition_order_changed.then(|| {
            stored.workflow.transitions.iter()
                .map(|transition| transition.id.as_str().to_string())
                .collect::<Vec<_>>()
        }),
        data_model,
        slot_declarations,
        slot_definitions,
        parallel_lane_updates: changes.parallel_lane_updates,
    };

    Ok(WorkflowCommandResultDto {
        revision: state.revision,
        patch,
    })
}

#[cfg(test)]
mod tests {
    use super::super::types::{
        ParallelLaneMoveContextDto, StateSlotsCommandDto, TargetedTransitionCommandDto,
        WrapEditorGroupDto,
    };
    use super::*;
    use crate::core::editor_export::{
        build_workflow_from_editor,
        types::{
            EditorExportEdgeDto, EditorExportNodeDto, EditorExportRequestDto,
            EditorExportSlotDeclarationDto, EditorExportSlotDto,
        },
    };
    use crate::core::model::{
        AssignmentDto, DataModelEntry, EditorMetadataDto, EditorPositionDto, ParameterDto,
        SlotDeclaration, State, StateDto, StateId, StateKind, StateKindDto, Transition,
        TransitionId, TransitionSource,
    };

    fn sample_workflow() -> Workflow {
        Workflow {
            states: vec![
                State {
                    id: StateId::from("a"),
                    scxml_id: "A".into(),
                    label: "A".into(),
                    kind: StateKind::Skill,
                    parent_id: None,
                    ..sample_state_defaults()
                },
                State {
                    id: StateId::from("b"),
                    scxml_id: "B".into(),
                    label: "B".into(),
                    kind: StateKind::Skill,
                    parent_id: None,
                    ..sample_state_defaults()
                },
            ],
            ..Workflow::default()
        }
    }

    fn sample_state_defaults() -> State {
        State {
            id: StateId::default(),
            scxml_id: String::new(),
            label: String::new(),
            kind: StateKind::Skill,
            full_skill_name: None,
            source: None,
            parent_id: None,
            initial_child_id: None,
            initial_child_scxml_id: None,
            is_initial: false,
            is_final: false,
            events: vec![],
            input_slots: vec![],
            output_slots: vec![],
            parameters: vec![],
            on_entry: vec![],
            on_exit: vec![],
            editor: Default::default(),
        }
    }

    #[test]
    fn revisions_increase_and_conflicts_are_rejected() {
        let store = WorkflowDocumentStore::default();
        assert_eq!(store.replace(sample_workflow()).unwrap(), 1);

        let result = store
            .apply(
                Some(1),
                WorkflowCommandDto::SetRootInitial {
                    state_id: Some("b".into()),
                },
            )
            .unwrap();
        assert_eq!(result.revision, 2);
        let snapshot = store.snapshot().unwrap().unwrap();
        assert_eq!(snapshot.workflow.initial_state_id.as_deref(), Some("b"));

        let error = store
            .apply(
                Some(1),
                WorkflowCommandDto::SetRootInitial {
                    state_id: Some("a".into()),
                },
            )
            .unwrap_err();
        assert!(error.contains("revision conflict"));
    }
    #[test]
    fn inserting_editor_states_builds_semantic_states_incrementally() {
        let store = WorkflowDocumentStore::default();
        assert_eq!(store.replace(Workflow::default()).unwrap(), 1);

        let parallel = EditorExportNodeDto {
            id: "parallel".into(),
            node_type: "parallel".into(),
            label: "parallel_1".into(),
            full_skill_name: "parallel_1".into(),
            is_initial: true,
            x: 100.0,
            y: 200.0,
            ..EditorExportNodeDto::default()
        };
        let lane_1 = EditorExportNodeDto {
            id: "lane-1".into(),
            node_type: "parallelLane".into(),
            parent_id: Some("parallel".into()),
            label: "Lane_1".into(),
            full_skill_name: "Lane_1".into(),
            ..EditorExportNodeDto::default()
        };
        let lane_2 = EditorExportNodeDto {
            id: "lane-2".into(),
            node_type: "parallelLane".into(),
            parent_id: Some("parallel".into()),
            label: "Lane_2".into(),
            full_skill_name: "Lane_2".into(),
            ..EditorExportNodeDto::default()
        };

        // Children deliberately precede their parent: the command must resolve
        // the insertion order itself instead of relying on React Flow ordering.
        let result = store
            .apply(
                Some(1),
                WorkflowCommandDto::InsertEditorStates {
                    nodes: vec![lane_1, lane_2, parallel],
                },
            )
            .unwrap();
        assert_eq!(result.revision, 2);

        let snapshot = store.snapshot().unwrap().unwrap();
        assert_eq!(
            snapshot.workflow.initial_state_id.as_deref(),
            Some("parallel")
        );
        assert_eq!(snapshot.workflow.states.len(), 3);
        for lane_id in ["lane-1", "lane-2"] {
            let lane = snapshot
                .workflow
                .states
                .iter()
                .find(|state| state.id == lane_id)
                .unwrap();
            assert_eq!(lane.parent_id.as_deref(), Some("parallel"));
        }

        let parallel = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "parallel")
            .unwrap();
        assert_eq!(parallel.editor.x, 100.0);
        assert_eq!(parallel.editor.y, 200.0);
    }

    #[test]
    fn replacing_targeted_transitions_preserves_targetless_behavior_exits() {
        let store = WorkflowDocumentStore::default();
        let mut workflow = sample_workflow();
        workflow.transitions = vec![
            Transition {
                id: TransitionId::from("old"),
                source_state_id: StateId::from("a"),
                target_state_id: Some(StateId::from("b")),
                target_scxml_id: "B".into(),
                logical_sources: vec![],
                event: "A.success".into(),
                condition: String::new(),
                assignments: vec![],
                sent_events: vec![],
                target_instance_id: None,
            },
            Transition {
                id: TransitionId::from("exit"),
                source_state_id: StateId::from("a"),
                target_state_id: None,
                target_scxml_id: String::new(),
                logical_sources: vec![],
                event: "Nop.fatal".into(),
                condition: String::new(),
                assignments: vec![],
                sent_events: vec!["behavior.success".into()],
                target_instance_id: None,
            },
        ];
        assert_eq!(store.replace(workflow).unwrap(), 1);

        let result = store
            .apply(
                Some(1),
                WorkflowCommandDto::ReplaceTargetedTransitions {
                    source_state_id: "a".into(),
                    transitions: vec![TargetedTransitionCommandDto {
                        id: "new".into(),
                        target_state_id: "b".into(),
                        event: "A.error".into(),
                        source_handle: "error".into(),
                        condition: "@retry".into(),
                        assignments: vec![AssignmentDto {
                            location: "counter".into(),
                            expression: "1".into(),
                        }],
                        target_instance_id: Some("ref-1".into()),
                    }],
                },
            )
            .unwrap();
        assert_eq!(result.revision, 2);

        let snapshot = store.snapshot().unwrap().unwrap();
        assert_eq!(snapshot.workflow.transitions.len(), 2);
        assert!(snapshot
            .workflow
            .transitions
            .iter()
            .any(|transition| transition.id == "exit" && transition.target_state_id.is_none()));
        let replacement = snapshot
            .workflow
            .transitions
            .iter()
            .find(|transition| transition.id == "new")
            .unwrap();
        assert_eq!(replacement.event, "A.error");
        assert_eq!(replacement.target_state_id.as_deref(), Some("b"));
        assert_eq!(replacement.target_instance_id.as_deref(), Some("ref-1"));
        assert_eq!(replacement.logical_sources.len(), 1);
        assert_eq!(replacement.logical_sources[0].state_id, "a");
        assert_eq!(replacement.logical_sources[0].handle, "error");
    }

    #[test]
    fn replacing_nested_targeted_transitions_lets_rust_own_hoisting() {
        let store = WorkflowDocumentStore::default();
        let mut workflow = sample_workflow();
        workflow.states.push(State {
            id: StateId::from("compound"),
            scxml_id: "Group".into(),
            label: "Group".into(),
            kind: StateKind::Compound,
            initial_child_id: Some(StateId::from("a")),
            initial_child_scxml_id: Some("A".into()),
            ..sample_state_defaults()
        });
        workflow
            .states
            .iter_mut()
            .find(|state| state.id == StateId::from("a"))
            .unwrap()
            .parent_id = Some(StateId::from("compound"));
        assert_eq!(store.replace(workflow).unwrap(), 1);

        store
            .apply(
                Some(1),
                WorkflowCommandDto::ReplaceTargetedTransitions {
                    source_state_id: "a".into(),
                    transitions: vec![TargetedTransitionCommandDto {
                        id: "nested".into(),
                        target_state_id: "b".into(),
                        event: "success".into(),
                        source_handle: "success".into(),
                        condition: String::new(),
                        assignments: vec![],
                        target_instance_id: None,
                    }],
                },
            )
            .unwrap();

        let snapshot = store.snapshot().unwrap().unwrap();
        let transition = snapshot
            .workflow
            .transitions
            .iter()
            .find(|transition| transition.id == "nested")
            .unwrap();
        assert_eq!(transition.source_state_id.as_str(), "compound");
        assert_eq!(transition.event, "A.success");
        assert_eq!(transition.logical_sources.len(), 1);
        assert_eq!(transition.logical_sources[0].state_id.as_str(), "a");
        assert_eq!(transition.logical_sources[0].handle, "success");
    }

    #[test]
    fn add_state_and_position_updates_are_incremental() {
        let store = WorkflowDocumentStore::default();
        let mut workflow = sample_workflow();
        workflow.states[0].kind = StateKind::Compound;
        assert_eq!(store.replace(workflow).unwrap(), 1);

        let result = store
            .apply(
                Some(1),
                WorkflowCommandDto::AddState {
                    state: StateDto {
                        id: "child".into(),
                        scxml_id: "state_1".into(),
                        label: "state_1".into(),
                        kind: StateKindDto::Compound,
                        full_skill_name: Some("state_1".into()),
                        source: None,
                        parent_id: Some("a".into()),
                        initial_child_id: None,
                        initial_child_scxml_id: None,
                        is_initial: true,
                        is_final: false,
                        events: vec![],
                        input_slots: vec![],
                        output_slots: vec![],
                        parameters: vec![],
                        on_entry: vec![],
                        on_exit: vec![],
                        editor: EditorMetadataDto {
                            x: 10.0,
                            y: 20.0,
                            positions: vec![EditorPositionDto {
                                x: 10.0,
                                y: 20.0,
                                instance_id: None,
                                clone_type: None,
                            }],
                            ..EditorMetadataDto::default()
                        },
                    },
                },
            )
            .unwrap();
        assert_eq!(result.revision, 2);

        let result = store
            .apply(
                Some(2),
                WorkflowCommandDto::UpdateStateEditorPosition {
                    state_id: "child".into(),
                    x: 42.0,
                    y: 84.0,
                },
            )
            .unwrap();
        assert_eq!(result.revision, 3);

        let snapshot = store.snapshot().unwrap().unwrap();
        let child = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "child")
            .unwrap();
        assert_eq!(child.parent_id.as_deref(), Some("a"));
        assert!(child.is_initial);
        assert_eq!(child.editor.x, 42.0);
        assert_eq!(child.editor.y, 84.0);
        assert_eq!(
            snapshot.workflow.states[0].initial_child_id.as_deref(),
            Some("child")
        );
    }

    #[test]
    fn removing_nested_state_removes_hoisted_container_transition() {
        let store = WorkflowDocumentStore::default();
        let mut workflow = sample_workflow();
        workflow.states[0].kind = StateKind::Compound;
        workflow.states.push(State {
            id: StateId::from("child"),
            scxml_id: "Talk".into(),
            label: "Talk".into(),
            kind: StateKind::Skill,
            parent_id: Some(StateId::from("a")),
            ..sample_state_defaults()
        });
        workflow.states[0].initial_child_id = Some(StateId::from("child"));
        workflow.states[0].initial_child_scxml_id = Some("Talk".into());
        workflow.transitions.push(Transition {
            id: TransitionId::from("hoisted"),
            source_state_id: StateId::from("a"),
            target_state_id: Some(StateId::from("b")),
            target_scxml_id: "B".into(),
            logical_sources: vec![TransitionSource {
                state_id: StateId::from("child"),
                handle: "success".into(),
            }],
            event: "Talk.success".into(),
            condition: String::new(),
            assignments: vec![],
            sent_events: vec![],
            target_instance_id: None,
        });
        assert_eq!(store.replace(workflow).unwrap(), 1);

        let result = store
            .apply(
                Some(1),
                WorkflowCommandDto::RemoveStates {
                    state_ids: vec!["child".into()],
                },
            )
            .unwrap();

        assert_eq!(result.patch.removed_state_ids, vec!["child"]);
        assert_eq!(result.patch.removed_transition_ids, vec!["hoisted"]);
        assert!(result.patch.states.iter().any(|state| state.id == "a"));

        let snapshot = store.snapshot().unwrap().unwrap();
        assert!(snapshot
            .workflow
            .states
            .iter()
            .all(|state| state.id != "child"));
        assert!(snapshot
            .workflow
            .transitions
            .iter()
            .all(|transition| transition.id != "hoisted"));
        let parent = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "a")
            .unwrap();
        assert!(parent.initial_child_id.is_none());
    }

    #[test]
    fn removing_one_of_multiple_logical_sources_keeps_shared_transition() {
        let store = WorkflowDocumentStore::default();
        let mut workflow = sample_workflow();
        workflow.states[0].kind = StateKind::Compound;
        workflow.states.extend([
            State {
                id: StateId::from("child-a"),
                scxml_id: "Talk".into(),
                label: "Talk A".into(),
                kind: StateKind::Skill,
                parent_id: Some(StateId::from("a")),
                ..sample_state_defaults()
            },
            State {
                id: StateId::from("child-b"),
                scxml_id: "Talk".into(),
                label: "Talk B".into(),
                kind: StateKind::Skill,
                parent_id: Some(StateId::from("a")),
                ..sample_state_defaults()
            },
        ]);
        workflow.transitions.push(Transition {
            id: TransitionId::from("shared"),
            source_state_id: StateId::from("a"),
            target_state_id: Some(StateId::from("b")),
            target_scxml_id: "B".into(),
            logical_sources: vec![
                TransitionSource {
                    state_id: StateId::from("child-a"),
                    handle: "success".into(),
                },
                TransitionSource {
                    state_id: StateId::from("child-b"),
                    handle: "success".into(),
                },
            ],
            event: "Talk.success".into(),
            condition: String::new(),
            assignments: vec![],
            sent_events: vec![],
            target_instance_id: None,
        });
        assert_eq!(store.replace(workflow).unwrap(), 1);

        let result = store
            .apply(
                Some(1),
                WorkflowCommandDto::RemoveStates {
                    state_ids: vec!["child-a".into()],
                },
            )
            .unwrap();
        let patched_transition = result
            .patch
            .transitions
            .iter()
            .find(|transition| transition.id == "shared")
            .expect("retained shared transition should be patched");
        assert_eq!(patched_transition.logical_sources.len(), 1);
        assert_eq!(patched_transition.logical_sources[0].state_id, "child-b");

        let snapshot = store.snapshot().unwrap().unwrap();
        let transition = snapshot
            .workflow
            .transitions
            .iter()
            .find(|transition| transition.id == "shared")
            .unwrap();
        assert_eq!(transition.logical_sources.len(), 1);
        assert_eq!(transition.logical_sources[0].state_id, "child-b");
    }

    #[test]
    fn renaming_cannot_introduce_duplicate_scxml_state_ids() {
        let store = WorkflowDocumentStore::default();
        assert_eq!(store.replace(sample_workflow()).unwrap(), 1);

        let rejected = store.apply(
            Some(1),
            WorkflowCommandDto::RenameState {
                state_id: "b".into(),
                scxml_id: "A".into(),
                label: None,
                full_skill_name: Some("A".into()),
            },
        );
        assert!(rejected.unwrap_err().contains("already in use"));
        let snapshot = store.snapshot().unwrap().unwrap();
        assert_eq!(
            snapshot.revision, 1,
            "failed rename must not advance revision"
        );
        assert_eq!(snapshot.workflow.states[1].scxml_id, "B");

        store
            .apply(
                Some(1),
                WorkflowCommandDto::RenameState {
                    state_id: "b".into(),
                    scxml_id: "C".into(),
                    label: None,
                    full_skill_name: Some("C".into()),
                },
            )
            .unwrap();
        assert_eq!(
            store.snapshot().unwrap().unwrap().workflow.states[1].scxml_id,
            "C"
        );
    }

    #[test]
    fn renaming_nested_state_updates_hoisted_transition_event() {
        let store = WorkflowDocumentStore::default();
        let mut workflow = sample_workflow();
        workflow.states[0].kind = StateKind::Compound;
        workflow.states.push(State {
            id: StateId::from("child"),
            scxml_id: "Talk".into(),
            label: "Talk".into(),
            kind: StateKind::Skill,
            full_skill_name: Some("skills.Talk#Talk".into()),
            parent_id: Some(StateId::from("a")),
            ..sample_state_defaults()
        });
        workflow.transitions.push(Transition {
            id: TransitionId::from("hoisted"),
            source_state_id: StateId::from("a"),
            target_state_id: Some(StateId::from("b")),
            target_scxml_id: "B".into(),
            logical_sources: vec![TransitionSource {
                state_id: StateId::from("child"),
                handle: "success".into(),
            }],
            event: "Talk.success".into(),
            condition: String::new(),
            assignments: vec![],
            sent_events: vec![],
            target_instance_id: None,
        });
        assert_eq!(store.replace(workflow).unwrap(), 1);

        store
            .apply(
                Some(1),
                WorkflowCommandDto::RenameState {
                    state_id: "child".into(),
                    scxml_id: "Speak".into(),
                    label: None,
                    full_skill_name: Some("skills.Talk#Speak".into()),
                },
            )
            .unwrap();

        let snapshot = store.snapshot().unwrap().unwrap();
        let child = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "child")
            .unwrap();
        assert_eq!(child.scxml_id, "Speak");
        assert_eq!(child.full_skill_name.as_deref(), Some("skills.Talk#Speak"));
        assert_eq!(snapshot.workflow.transitions[0].event, "Speak.success");
    }

    #[test]
    fn parameter_and_slot_snapshots_update_without_replacing_workflow() {
        let store = WorkflowDocumentStore::default();
        assert_eq!(store.replace(sample_workflow()).unwrap(), 1);

        let parameter_result = store
            .apply(
                Some(1),
                WorkflowCommandDto::ReplaceStateParameters {
                    state_id: "a".into(),
                    parameters: vec![ParameterDto {
                        key: "speed".into(),
                        expression: "2".into(),
                        ..ParameterDto::default()
                    }],
                },
            )
            .unwrap();
        assert_eq!(parameter_result.revision, 2);
        // Parameter edits are applied optimistically in React. Rust persists
        // them and advances the revision, but deliberately does not echo the
        // same StateDto back across IPC.
        assert!(parameter_result.patch.states.is_empty());
        assert!(parameter_result.patch.data_model.is_none());
        assert!(parameter_result.patch.slot_declarations.is_none());

        let slot_result = store
            .apply(
                Some(2),
                WorkflowCommandDto::ReplaceSlotsSnapshot {
                    states: vec![StateSlotsCommandDto {
                        state_id: "a".into(),
                        state_name: "A".into(),
                        input_slots: vec![EditorExportSlotDto {
                            key: "Model".into(),
                            type_name: "Object".into(),
                            path: "/model".into(),
                            ..EditorExportSlotDto::default()
                        }],
                        output_slots: vec![],
                    }],
                    extra_slot_declarations: vec![EditorExportSlotDeclarationDto {
                        key: "Manual".into(),
                        state: "A".into(),
                        xpath: "/manual".into(),
                        inherited: false,
                    }],
                    slot_definitions: None,
                },
            )
            .unwrap();
        assert_eq!(slot_result.revision, 3);
        assert_eq!(slot_result.patch.states.len(), 1);
        assert_eq!(slot_result.patch.states[0].id, "a");
        assert_eq!(
            slot_result.patch.slot_declarations.as_ref().map(Vec::len),
            Some(2)
        );

        let snapshot = store.snapshot().unwrap().unwrap();
        let state = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "a")
            .unwrap();
        assert_eq!(state.parameters.len(), 1);
        assert_eq!(state.parameters[0].key, "speed");
        assert_eq!(state.input_slots.len(), 1);
        assert_eq!(state.input_slots[0].path, "/model");
        assert_eq!(snapshot.workflow.slot_declarations.len(), 2);
        assert!(snapshot
            .workflow
            .slot_declarations
            .iter()
            .any(|slot| slot.key == "Model" && slot.xpath == "/model"));
        assert!(snapshot
            .workflow
            .slot_declarations
            .iter()
            .any(|slot| slot.key == "Manual" && slot.xpath == "/manual"));
    }

    #[test]
    fn slot_snapshot_patches_only_changed_skills_and_definitions() {
        let store = WorkflowDocumentStore::default();
        assert_eq!(store.replace(sample_workflow()).unwrap(), 1);

        let state_a = StateSlotsCommandDto {
            state_id: "a".into(),
            state_name: "A".into(),
            input_slots: vec![EditorExportSlotDto {
                key: "Model".into(),
                path: "/target/example".into(),
                ..EditorExportSlotDto::default()
            }],
            output_slots: vec![],
        };
        let state_b = StateSlotsCommandDto {
            state_id: "b".into(),
            state_name: "B".into(),
            input_slots: vec![],
            output_slots: vec![],
        };
        let definition = crate::core::model::SlotDefinitionDto {
            xpath: "/target/example".into(),
            positions: vec![EditorPositionDto {
                x: 10.0,
                y: 20.0,
                ..EditorPositionDto::default()
            }],
            ..crate::core::model::SlotDefinitionDto::default()
        };
        let snapshot_command = |definitions: Vec<crate::core::model::SlotDefinitionDto>| {
            WorkflowCommandDto::ReplaceSlotsSnapshot {
                states: vec![state_a.clone(), state_b.clone()],
                extra_slot_declarations: vec![],
                slot_definitions: Some(definitions),
            }
        };

        let first = store.apply(Some(1), snapshot_command(vec![definition.clone()])).unwrap();
        assert_eq!(first.patch.states.iter().map(|state| state.id.as_str()).collect::<Vec<_>>(), vec!["a"]);
        assert!(first.patch.slot_declarations.is_some());
        assert!(first.patch.slot_definitions.is_some());

        let repeated = store.apply(Some(2), snapshot_command(vec![definition.clone()])).unwrap();
        assert_eq!(repeated.revision, 3);
        assert!(repeated.patch.states.is_empty());
        assert!(repeated.patch.slot_declarations.is_none());
        assert!(repeated.patch.slot_definitions.is_none());

        let mut moved_definition = definition.clone();
        moved_definition.positions[0].x = 55.0;
        let moved = store.apply(Some(3), snapshot_command(vec![moved_definition])).unwrap();
        assert!(moved.patch.states.is_empty());
        assert!(moved.patch.slot_declarations.is_none());
        assert_eq!(moved.patch.slot_definitions.as_ref().map(Vec::len), Some(1));

        let mut inherited_definition = definition;
        inherited_definition.inherited = true;
        let inherited = store.apply(Some(4), snapshot_command(vec![inherited_definition])).unwrap();
        assert!(inherited.patch.states.is_empty());
        assert!(inherited.patch.slot_declarations.as_ref().unwrap()[0].inherited);
        assert!(inherited.patch.slot_definitions.as_ref().unwrap()[0].inherited);
    }

    #[test]
    fn slot_layout_command_preserves_bindings_and_rejects_semantic_changes() {
        let store = WorkflowDocumentStore::default();
        assert_eq!(store.replace(sample_workflow()).unwrap(), 1);
        let base = crate::core::model::SlotDefinitionDto {
            xpath: "/target/example".into(),
            positions: vec![EditorPositionDto { x: 10.0, y: 20.0, ..Default::default() }],
            ..Default::default()
        };
        let initialized = store.apply(Some(1), WorkflowCommandDto::ReplaceSlotsSnapshot {
            states: vec![],
            extra_slot_declarations: vec![],
            slot_definitions: Some(vec![base.clone()]),
        }).unwrap();
        assert_eq!(initialized.revision, 2);

        let mut moved = base.clone();
        moved.positions[0].x = 33.0;
        let result = store.apply(Some(2), WorkflowCommandDto::ReplaceSlotDefinitions {
            slot_definitions: vec![moved.clone()],
        }).unwrap();
        assert!(result.patch.states.is_empty());
        assert!(result.patch.slot_declarations.is_none());
        assert_eq!(result.patch.slot_definitions.as_ref().map(Vec::len), Some(1));

        let repeated = store.apply(Some(3), WorkflowCommandDto::ReplaceSlotDefinitions {
            slot_definitions: vec![moved.clone()],
        }).unwrap();
        assert!(repeated.patch.slot_definitions.is_none());

        let invalid = store.apply(Some(4), WorkflowCommandDto::ReplaceSlotDefinitions {
            slot_definitions: vec![moved.clone(), moved.clone()],
        });
        assert!(invalid.unwrap_err().contains("duplicate slot XPath"));
        let mut illegal_mode_change = moved.clone();
        illegal_mode_change.inherited = true;
        let invalid = store.apply(Some(4), WorkflowCommandDto::ReplaceSlotDefinitions {
            slot_definitions: vec![illegal_mode_change],
        });
        assert!(invalid.unwrap_err().contains("full slot snapshot"));
        let final_snapshot = store.snapshot().unwrap().unwrap();
        assert_eq!(final_snapshot.revision, 4);
        assert_eq!(final_snapshot.workflow.slot_definitions.len(), 1);
        assert_eq!(final_snapshot.workflow.slot_definitions[0].positions[0].x, 33.0);
        assert!(!final_snapshot.workflow.slot_definitions[0].inherited);
        assert!(final_snapshot.workflow.slot_declarations.is_empty());
        assert!(final_snapshot.workflow.states[0].input_slots.is_empty());
    }

    #[test]
    fn binding_delta_changes_only_requested_skill_and_preserves_inherited_declarations() {
        let store = WorkflowDocumentStore::default();
        assert_eq!(store.replace(sample_workflow()).unwrap(), 1);
        let reader = StateSlotsCommandDto {
            state_id: "a".into(), state_name: "A".into(),
            input_slots: vec![EditorExportSlotDto {
                key: "Read".into(), path: "/shared".into(), ..Default::default()
            }], output_slots: vec![],
        };
        let writer = StateSlotsCommandDto {
            state_id: "b".into(), state_name: "B".into(),
            input_slots: vec![], output_slots: vec![EditorExportSlotDto {
                key: "Write".into(), path: "/shared".into(), ..Default::default()
            }],
        };
        store.apply(Some(1), WorkflowCommandDto::ReplaceSlotsSnapshot {
            states: vec![reader.clone(), writer.clone()],
            extra_slot_declarations: vec![],
            slot_definitions: Some(vec![crate::core::model::SlotDefinitionDto {
                xpath: "/shared".into(), ..Default::default()
            }]),
        }).unwrap();
        let updated_reader = StateSlotsCommandDto {
            state_id: "a".into(), state_name: "A".into(),
            input_slots: vec![EditorExportSlotDto {
                key: "Read".into(), path: "/shared".into(), inherited: true,
                inherited_state: "Parent".into(), inherited_xpath: "/shared".into(),
                ..Default::default()
            }], output_slots: vec![],
        };
        let expected_definitions = vec![crate::core::model::SlotDefinitionDto {
            xpath: "/shared".into(), inherited: true, ..Default::default()
        }];
        let changed = store.apply(Some(2), WorkflowCommandDto::ReplaceChangedSlotBindings {
            states: vec![updated_reader.clone()],
            // The other skill's binding must remain in the declaration
            // projection, even though its state was not sent in the delta.
            slot_declarations: vec![
                EditorExportSlotDeclarationDto {
                    key: "Read".into(), state: "Parent".into(),
                    xpath: "/shared".into(), inherited: true,
                },
                EditorExportSlotDeclarationDto {
                    key: "Write".into(), state: "B".into(),
                    xpath: "/shared".into(), inherited: false,
                },
            ],
            slot_definitions: Some(expected_definitions.clone()),
        }).unwrap();
        assert_eq!(changed.patch.states.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), vec!["a"]);
        let snapshot = store.snapshot().unwrap().unwrap();
        // Confirm the incremental command is semantically identical to
        // the established full-snapshot implementation for the same edit.
        let reference = WorkflowDocumentStore::default();
        reference.replace(sample_workflow()).unwrap();
        reference.apply(Some(1), WorkflowCommandDto::ReplaceSlotsSnapshot {
            states: vec![reader, writer.clone()],
            extra_slot_declarations: vec![],
            slot_definitions: Some(vec![crate::core::model::SlotDefinitionDto {
                xpath: "/shared".into(), ..Default::default()
            }]),
        }).unwrap();
        reference.apply(Some(2), WorkflowCommandDto::ReplaceSlotsSnapshot {
            states: vec![updated_reader, writer],
            extra_slot_declarations: vec![],
            slot_definitions: Some(expected_definitions),
        }).unwrap();
        assert_eq!(
            serde_json::to_value(&snapshot.workflow).unwrap(),
            serde_json::to_value(reference.snapshot().unwrap().unwrap().workflow).unwrap(),
        );
        assert_eq!(snapshot.workflow.states[1].output_slots.len(), 1);
        assert_eq!(snapshot.workflow.states[1].output_slots[0].key, "Write");
        assert_eq!(snapshot.workflow.slot_declarations.len(), 2);
        assert!(snapshot.workflow.slot_declarations.iter().all(|slot| slot.inherited));
        let xml = crate::core::scxml::serialize_scxml(&Workflow::from_dto(snapshot.workflow.clone()).unwrap())
            .unwrap();
        assert_eq!(xml.matches("<inheritSlot ").count(), 2);
        let parsed = crate::core::scxml::parse_scxml(&xml).unwrap();
        assert_eq!(parsed.slot_declarations.len(), 2);
    }

    #[test]
    fn invalid_binding_delta_is_atomic_and_does_not_advance_revision() {
        let store = WorkflowDocumentStore::default();
        assert_eq!(store.replace(sample_workflow()).unwrap(), 1);
        let valid = StateSlotsCommandDto {
            state_id: "a".into(), state_name: "A".into(),
            input_slots: vec![EditorExportSlotDto {
                key: "Read".into(), path: "/target".into(), ..Default::default()
            }], output_slots: vec![],
        };
        let declaration = EditorExportSlotDeclarationDto {
            key: "Read".into(), state: "A".into(), xpath: "/target".into(), inherited: false,
        };
        let invalid_state = store.apply(Some(1), WorkflowCommandDto::ReplaceChangedSlotBindings {
            states: vec![valid.clone(), StateSlotsCommandDto {
                state_id: "missing".into(), state_name: "Missing".into(),
                input_slots: vec![], output_slots: vec![],
            }],
            slot_declarations: vec![declaration.clone()],
            slot_definitions: None,
        });
        assert!(invalid_state.unwrap_err().contains("Unknown state"));

        let duplicate = crate::core::model::SlotDefinitionDto {
            xpath: "/target".into(), ..Default::default()
        };
        let invalid_definitions = store.apply(Some(1), WorkflowCommandDto::ReplaceChangedSlotBindings {
            states: vec![valid.clone()],
            slot_declarations: vec![declaration.clone()],
            slot_definitions: Some(vec![duplicate.clone(), duplicate]),
        });
        assert!(invalid_definitions.unwrap_err().contains("duplicate slot XPath"));

        let invalid_declaration = store.apply(Some(1), WorkflowCommandDto::ReplaceChangedSlotBindings {
            states: vec![valid],
            slot_declarations: vec![EditorExportSlotDeclarationDto {
                key: String::new(), ..declaration
            }],
            slot_definitions: None,
        });
        assert!(invalid_declaration.unwrap_err().contains("Incomplete slot declaration"));
        let snapshot = store.snapshot().unwrap().unwrap();
        assert_eq!(snapshot.revision, 1);
        assert!(snapshot.workflow.states[0].input_slots.is_empty());
        assert!(snapshot.workflow.slot_declarations.is_empty());
    }

    #[test]
    fn rejected_slot_snapshots_never_partially_modify_document() {
        let store = WorkflowDocumentStore::default();
        assert_eq!(store.replace(sample_workflow()).unwrap(), 1);
        let changed_state = StateSlotsCommandDto {
            state_id: "a".into(),
            state_name: "A".into(),
            input_slots: vec![EditorExportSlotDto {
                key: "Read".into(),
                path: "/target/example".into(),
                ..EditorExportSlotDto::default()
            }],
            output_slots: vec![],
        };

        let invalid_state = store.apply(
            Some(1),
            WorkflowCommandDto::ReplaceSlotsSnapshot {
                states: vec![
                    changed_state.clone(),
                    StateSlotsCommandDto {
                        state_id: "missing".into(),
                        state_name: "Missing".into(),
                        input_slots: vec![],
                        output_slots: vec![],
                    },
                ],
                extra_slot_declarations: vec![],
                slot_definitions: None,
            },
        );
        assert!(invalid_state.unwrap_err().contains("Unknown state"));

        let duplicate_definition = crate::core::model::SlotDefinitionDto {
            xpath: "/target/example".into(),
            ..crate::core::model::SlotDefinitionDto::default()
        };
        let invalid_definition = store.apply(
            Some(1),
            WorkflowCommandDto::ReplaceSlotsSnapshot {
                states: vec![changed_state],
                extra_slot_declarations: vec![],
                slot_definitions: Some(vec![duplicate_definition.clone(), duplicate_definition]),
            },
        );
        assert!(invalid_definition.unwrap_err().contains("duplicate slot XPath"));

        let snapshot = store.snapshot().unwrap().unwrap();
        assert_eq!(snapshot.revision, 1);
        assert!(snapshot.workflow.states[0].input_slots.is_empty());
        assert!(snapshot.workflow.slot_declarations.is_empty());
        assert!(snapshot.workflow.slot_definitions.is_empty());
    }

    #[test]
    fn data_model_command_returns_concrete_patch_payload() {
        let store = WorkflowDocumentStore::default();
        assert_eq!(store.replace(sample_workflow()).unwrap(), 1);

        let result = store
            .apply(
                Some(1),
                WorkflowCommandDto::ReplaceDataModel {
                    entries: vec![crate::core::model::DataModelEntryDto {
                        id: "counter".into(),
                        type_name: Some("int".into()),
                        expression: "1".into(),
                    }],
                },
            )
            .unwrap();

        let data_model = result.patch.data_model.as_ref().unwrap();
        assert_eq!(data_model.len(), 1);
        assert_eq!(data_model[0].id, "counter");
        assert!(result.patch.metadata.initial_state_id.is_none());
    }

    #[test]
    fn replacing_editor_transitions_handles_nested_ownership_without_replacing_document_data() {
        let store = WorkflowDocumentStore::default();
        let mut workflow = Workflow {
            states: vec![
                State {
                    id: StateId::from("container"),
                    scxml_id: "Container".into(),
                    label: "Container".into(),
                    kind: StateKind::Compound,
                    initial_child_id: Some(StateId::from("talk")),
                    initial_child_scxml_id: Some("Talk".into()),
                    ..sample_state_defaults()
                },
                State {
                    id: StateId::from("talk"),
                    scxml_id: "Talk".into(),
                    label: "Talk".into(),
                    kind: StateKind::Skill,
                    parent_id: Some(StateId::from("container")),
                    parameters: vec![crate::core::model::Parameter {
                        key: "text".into(),
                        expression: "hello".into(),
                        ..crate::core::model::Parameter::default()
                    }],
                    ..sample_state_defaults()
                },
                State {
                    id: StateId::from("outside"),
                    scxml_id: "Outside".into(),
                    label: "Outside".into(),
                    kind: StateKind::Skill,
                    ..sample_state_defaults()
                },
            ],
            data_model: vec![DataModelEntry {
                id: "counter".into(),
                type_name: None,
                expression: "1".into(),
            }],
            slot_declarations: vec![SlotDeclaration {
                key: "Manual".into(),
                state: "Talk".into(),
                xpath: "/manual".into(),
                inherited: false,
            }],
            ..Workflow::default()
        };
        workflow.transitions.push(Transition {
            id: TransitionId::from("old-edge"),
            source_state_id: StateId::from("container"),
            target_state_id: Some(StateId::from("outside")),
            target_scxml_id: "Outside".into(),
            logical_sources: vec![],
            event: "Talk.success".into(),
            condition: String::new(),
            assignments: vec![],
            sent_events: vec![],
            target_instance_id: None,
        });
        assert_eq!(store.replace(workflow).unwrap(), 1);

        let node =
            |id: &str, node_type: &str, parent_id: Option<&str>, name: &str| EditorExportNodeDto {
                id: id.into(),
                node_type: node_type.into(),
                parent_id: parent_id.map(str::to_string),
                label: name.into(),
                full_skill_name: name.into(),
                ..EditorExportNodeDto::default()
            };
        let mut container = node("container", "compound", None, "Container");
        container.initial_child_id = Some("talk".into());
        let mut talk = node("talk", "custom", Some("container"), "Talk");
        talk.is_initial = true;
        let outside = node("outside", "custom", None, "Outside");

        let result = store
            .apply(
                Some(1),
                WorkflowCommandDto::ReplaceEditorTransitions {
                    nodes: vec![container, talk, outside],
                    edges: vec![EditorExportEdgeDto {
                        id: "edge-talk-out".into(),
                        source: "talk".into(),
                        target: "outside".into(),
                        source_handle: "error".into(),
                        editor_target_instance_id: "ref-1".into(),
                        ..EditorExportEdgeDto::default()
                    }],
                },
            )
            .unwrap();
        assert_eq!(result.revision, 2);

        let snapshot = store.snapshot().unwrap().unwrap();
        assert_eq!(snapshot.workflow.data_model.len(), 1);
        assert_eq!(snapshot.workflow.data_model[0].id, "counter");
        assert_eq!(snapshot.workflow.slot_declarations.len(), 1);
        assert_eq!(snapshot.workflow.slot_declarations[0].key, "Manual");

        let talk = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "talk")
            .unwrap();
        assert_eq!(talk.parameters.len(), 1);
        assert_eq!(talk.parameters[0].key, "text");

        assert_eq!(snapshot.workflow.transitions.len(), 1);
        let transition = &snapshot.workflow.transitions[0];
        assert_eq!(transition.id, "edge-talk-out");
        assert_eq!(transition.source_state_id, "container");
        assert_eq!(transition.logical_sources.len(), 1);
        assert_eq!(transition.logical_sources[0].state_id, "talk");
        assert_eq!(transition.logical_sources[0].handle, "error");
        assert_eq!(transition.event, "Talk.error");
        assert_eq!(transition.target_state_id.as_deref(), Some("outside"));

        let outside = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "outside")
            .unwrap();
        assert_eq!(outside.editor.edge_targets.len(), 1);
        assert_eq!(outside.editor.edge_targets[0].target_instance_id, "ref-1");
        assert_eq!(outside.editor.edge_targets[0].event, "Talk.error");
    }

    #[test]
    fn replacing_editor_positions_updates_only_state_metadata() {
        let store = WorkflowDocumentStore::default();
        assert_eq!(store.replace(sample_workflow()).unwrap(), 1);

        let result = store
            .apply(
                Some(1),
                WorkflowCommandDto::ReplaceStateEditorPositions {
                    state_id: "a".into(),
                    positions: vec![
                        EditorPositionDto {
                            x: 10.0,
                            y: 20.0,
                            instance_id: Some("original".into()),
                            clone_type: None,
                        },
                        EditorPositionDto {
                            x: 110.0,
                            y: 220.0,
                            instance_id: Some("ref-1".into()),
                            clone_type: Some("skill".into()),
                        },
                    ],
                },
            )
            .unwrap();

        assert_eq!(result.revision, 2);

        let snapshot = store.snapshot().unwrap().unwrap();
        let state = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "a")
            .unwrap();
        assert_eq!(state.editor.x, 10.0);
        assert_eq!(state.editor.y, 20.0);
        assert_eq!(state.editor.positions.len(), 2);
        assert_eq!(
            state.editor.positions[1].instance_id.as_deref(),
            Some("ref-1")
        );
        assert_eq!(
            state.editor.positions[1].clone_type.as_deref(),
            Some("skill")
        );
        assert_eq!(snapshot.workflow.states.len(), 2);
    }

    #[test]
    fn moving_editor_state_reparents_and_normalizes_initial_scopes() {
        let store = WorkflowDocumentStore::default();
        let mut workflow = Workflow {
            initial_state_id: Some(StateId::from("a")),
            initial_scxml_state_id: Some("A".into()),
            states: vec![
                State {
                    id: StateId::from("a"),
                    scxml_id: "A".into(),
                    label: "A".into(),
                    kind: StateKind::Skill,
                    is_initial: true,
                    ..sample_state_defaults()
                },
                State {
                    id: StateId::from("b"),
                    scxml_id: "B".into(),
                    label: "B".into(),
                    kind: StateKind::Skill,
                    ..sample_state_defaults()
                },
                State {
                    id: StateId::from("container"),
                    scxml_id: "Container".into(),
                    label: "Container".into(),
                    kind: StateKind::Compound,
                    initial_child_id: Some(StateId::from("inside")),
                    initial_child_scxml_id: Some("Inside".into()),
                    ..sample_state_defaults()
                },
                State {
                    id: StateId::from("inside"),
                    scxml_id: "Inside".into(),
                    label: "Inside".into(),
                    kind: StateKind::Skill,
                    parent_id: Some(StateId::from("container")),
                    is_initial: true,
                    ..sample_state_defaults()
                },
            ],
            ..Workflow::default()
        };
        workflow.transitions.push(Transition {
            id: TransitionId::from("edge-a-b"),
            source_state_id: StateId::from("a"),
            target_state_id: Some(StateId::from("b")),
            target_scxml_id: "B".into(),
            logical_sources: vec![TransitionSource {
                state_id: StateId::from("a"),
                handle: "success".into(),
            }],
            event: "A.success".into(),
            condition: String::new(),
            assignments: vec![],
            sent_events: vec![],
            target_instance_id: None,
        });
        assert_eq!(store.replace(workflow).unwrap(), 1);

        let result = store
            .apply(
                Some(1),
                WorkflowCommandDto::MoveEditorState {
                    state_id: "a".into(),
                    parent_state_id: Some("container".into()),
                    source_lane: None,
                    target_lane: None,
                    x: 25.0,
                    y: 35.0,
                },
            )
            .unwrap();
        assert_eq!(result.revision, 2);

        let snapshot = store.snapshot().unwrap().unwrap();
        let moved = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "a")
            .unwrap();
        assert_eq!(moved.parent_id.as_deref(), Some("container"));
        assert!(!moved.is_initial);
        assert_eq!(moved.editor.x, 25.0);
        assert_eq!(moved.editor.y, 35.0);

        // A was the old root initial. Rust chooses the next remaining root
        // state, while preserving the target Compound's existing initial child.
        assert_eq!(snapshot.workflow.initial_state_id.as_deref(), Some("b"));
        let inside = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "inside")
            .unwrap();
        assert!(inside.is_initial);
        let container = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "container")
            .unwrap();
        assert_eq!(container.initial_child_id.as_deref(), Some("inside"));

        // A now exits its Compound, so the Compound owns the SCXML transition
        // while provenance continues to identify A.success as the logical exit.
        let transition = &snapshot.workflow.transitions[0];
        assert_eq!(transition.source_state_id, "container");
        assert_eq!(transition.event, "A.success");
        assert_eq!(transition.logical_sources[0].state_id, "a");
    }

    #[test]
    fn moving_editor_state_into_empty_compound_makes_it_initial() {
        let store = WorkflowDocumentStore::default();
        let workflow = Workflow {
            initial_state_id: Some(StateId::from("root")),
            initial_scxml_state_id: Some("Root".into()),
            states: vec![
                State {
                    id: StateId::from("root"),
                    scxml_id: "Root".into(),
                    label: "Root".into(),
                    kind: StateKind::Skill,
                    is_initial: true,
                    ..sample_state_defaults()
                },
                State {
                    id: StateId::from("moved"),
                    scxml_id: "Moved".into(),
                    label: "Moved".into(),
                    kind: StateKind::Skill,
                    ..sample_state_defaults()
                },
                State {
                    id: StateId::from("container"),
                    scxml_id: "Container".into(),
                    label: "Container".into(),
                    kind: StateKind::Compound,
                    ..sample_state_defaults()
                },
            ],
            ..Workflow::default()
        };
        assert_eq!(store.replace(workflow).unwrap(), 1);

        store
            .apply(
                Some(1),
                WorkflowCommandDto::MoveEditorState {
                    state_id: "moved".into(),
                    parent_state_id: Some("container".into()),
                    source_lane: None,
                    target_lane: None,
                    x: 10.0,
                    y: 20.0,
                },
            )
            .unwrap();

        let snapshot = store.snapshot().unwrap().unwrap();
        let moved = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "moved")
            .unwrap();
        let container = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "container")
            .unwrap();
        assert!(moved.is_initial);
        assert_eq!(container.initial_child_id.as_deref(), Some("moved"));
        assert_eq!(container.initial_child_scxml_id.as_deref(), Some("Moved"));
        assert_eq!(snapshot.workflow.initial_state_id.as_deref(), Some("root"));
    }

    #[test]
    fn wrapping_states_in_compound_is_owned_by_rust() {
        let store = WorkflowDocumentStore::default();
        let mut workflow = sample_workflow();
        workflow.initial_state_id = Some(StateId::from("a"));
        workflow.initial_scxml_state_id = Some("A".into());
        workflow.states[0].is_initial = true;
        assert_eq!(store.replace(workflow).unwrap(), 1);

        let result = store
            .apply(
                Some(1),
                WorkflowCommandDto::WrapEditorStates {
                    container: EditorExportNodeDto {
                        id: "compound".into(),
                        node_type: "compound".into(),
                        label: "compound_1".into(),
                        full_skill_name: "compound_1".into(),
                        x: 20.0,
                        y: 30.0,
                        ..EditorExportNodeDto::default()
                    },
                    groups: vec![WrapEditorGroupDto {
                        lane: None,
                        state_ids: vec!["a".into(), "b".into()],
                    }],
                },
            )
            .unwrap();

        assert_eq!(result.revision, 2);
        let snapshot = store.snapshot().unwrap().unwrap();
        assert_eq!(
            snapshot.workflow.initial_state_id.as_deref(),
            Some("compound")
        );
        let container = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "compound")
            .unwrap();
        assert_eq!(container.kind, StateKindDto::Compound);
        assert_eq!(container.initial_child_id.as_deref(), Some("a"));
        for child_id in ["a", "b"] {
            let child = snapshot
                .workflow
                .states
                .iter()
                .find(|state| state.id == child_id)
                .unwrap();
            assert_eq!(child.parent_id.as_deref(), Some("compound"));
        }
    }

    #[test]
    fn reconciling_parallel_lane_uses_region_as_its_only_compound() {
        let store = WorkflowDocumentStore::default();
        let workflow = Workflow {
            states: vec![
                State {
                    id: StateId::from("parallel"),
                    scxml_id: "Parallel".into(),
                    label: "Parallel".into(),
                    kind: StateKind::Parallel,
                    ..sample_state_defaults()
                },
                State {
                    id: StateId::from("a"),
                    scxml_id: "A".into(),
                    label: "A".into(),
                    kind: StateKind::Skill,
                    parent_id: Some(StateId::from("parallel")),
                    ..sample_state_defaults()
                },
                State {
                    id: StateId::from("b"),
                    scxml_id: "B".into(),
                    label: "B".into(),
                    kind: StateKind::Skill,
                    parent_id: Some(StateId::from("parallel")),
                    ..sample_state_defaults()
                },
            ],
            ..Workflow::default()
        };
        assert_eq!(store.replace(workflow).unwrap(), 1);

        let lane = EditorExportNodeDto {
            id: "lane".into(),
            node_type: "parallelLane".into(),
            parent_id: Some("parallel".into()),
            label: "Lane".into(),
            full_skill_name: "Lane".into(),
            ..EditorExportNodeDto::default()
        };

        let result = store
            .apply(
                Some(1),
                WorkflowCommandDto::ReconcileParallelLane {
                    context: ParallelLaneMoveContextDto {
                        lane,
                        wrapper: None,
                        member_state_ids: vec!["a".into(), "b".into()],
                    },
                },
            )
            .unwrap();

        let lane_patch = &result.patch.parallel_lane_updates[0];
        assert_eq!(lane_patch.wrapper_state_id, None);
        assert_eq!(lane_patch.initial_child_id.as_deref(), Some("a"));
        let snapshot = store.snapshot().unwrap().unwrap();
        let lane = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "lane")
            .unwrap();
        assert_eq!(lane.initial_child_id.as_deref(), Some("a"));
        assert!(!snapshot
            .workflow
            .states
            .iter()
            .any(|state| state.scxml_id.starts_with("lane_")));
        for child_id in ["a", "b"] {
            let child = snapshot
                .workflow
                .states
                .iter()
                .find(|state| state.id == child_id)
                .unwrap();
            assert_eq!(child.parent_id.as_deref(), Some("lane"));
        }
    }

    #[test]
    fn moving_state_into_atomic_parallel_lane_promotes_region_without_wrapper() {
        let store = WorkflowDocumentStore::default();
        let workflow = Workflow {
            states: vec![
                State {
                    id: StateId::from("parallel"),
                    scxml_id: "Parallel".into(),
                    label: "Parallel".into(),
                    kind: StateKind::Parallel,
                    ..sample_state_defaults()
                },
                // Atomic editor lane "A" is flattened semantically: only its
                // same-named child exists below the Parallel.
                State {
                    id: StateId::from("a"),
                    scxml_id: "A".into(),
                    label: "A".into(),
                    kind: StateKind::Skill,
                    parent_id: Some(StateId::from("parallel")),
                    ..sample_state_defaults()
                },
                State {
                    id: StateId::from("b"),
                    scxml_id: "B".into(),
                    label: "B".into(),
                    kind: StateKind::Skill,
                    ..sample_state_defaults()
                },
            ],
            ..Workflow::default()
        };
        assert_eq!(store.replace(workflow).unwrap(), 1);

        let lane_node = EditorExportNodeDto {
            id: "lane-a".into(),
            node_type: "parallelLane".into(),
            parent_id: Some("parallel".into()),
            label: "A".into(),
            full_skill_name: "A".into(),
            ..EditorExportNodeDto::default()
        };

        let promoted = store
            .apply(
                Some(1),
                WorkflowCommandDto::MoveEditorState {
                    state_id: "b".into(),
                    parent_state_id: Some("lane-a".into()),
                    source_lane: None,
                    target_lane: Some(ParallelLaneMoveContextDto {
                        lane: lane_node.clone(),
                        wrapper: None,
                        member_state_ids: vec!["a".into(), "b".into()],
                    }),
                    x: 80.0,
                    y: 20.0,
                },
            )
            .unwrap();
        assert_eq!(promoted.revision, 2);
        assert_eq!(promoted.patch.parallel_lane_updates.len(), 1);
        let lane_patch = &promoted.patch.parallel_lane_updates[0];
        assert_eq!(lane_patch.wrapper_state_id, None);
        assert_eq!(lane_patch.initial_child_id.as_deref(), Some("a"));

        let snapshot = store.snapshot().unwrap().unwrap();
        let lane = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "lane-a")
            .expect("lane should be promoted into the semantic model");
        assert_eq!(lane.kind, StateKindDto::ParallelLane);
        assert_eq!(lane.parent_id.as_deref(), Some("parallel"));
        assert_eq!(lane.initial_child_id.as_deref(), Some("a"));
        for child_id in ["a", "b"] {
            let child = snapshot
                .workflow
                .states
                .iter()
                .find(|state| state.id == child_id)
                .unwrap();
            assert_eq!(child.parent_id.as_deref(), Some("lane-a"));
        }

        let demoted = store
            .apply(
                Some(2),
                WorkflowCommandDto::MoveEditorState {
                    state_id: "b".into(),
                    parent_state_id: None,
                    source_lane: Some(ParallelLaneMoveContextDto {
                        lane: lane_node,
                        wrapper: None,
                        member_state_ids: vec!["a".into()],
                    }),
                    target_lane: None,
                    x: 300.0,
                    y: 120.0,
                },
            )
            .unwrap();
        assert_eq!(demoted.revision, 3);
        assert_eq!(demoted.patch.parallel_lane_updates.len(), 1);

        let snapshot = store.snapshot().unwrap().unwrap();
        // Once the lane contains only the same-named atomic state, Rust
        // flattens that visual region back to the atomic SCXML branch.
        assert!(!snapshot
            .workflow
            .states
            .iter()
            .any(|state| state.id == "lane-a"));
        let a = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "a")
            .unwrap();
        assert_eq!(a.parent_id.as_deref(), Some("parallel"));
        let b = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "b")
            .unwrap();
        assert_eq!(b.parent_id, None);
    }

    #[test]
    fn moving_state_from_legacy_auto_lane_compound_removes_wrapper() {
        let store = WorkflowDocumentStore::default();
        let workflow = Workflow {
            states: vec![
                State {
                    id: StateId::from("parallel"),
                    scxml_id: "Parallel".into(),
                    label: "Parallel".into(),
                    kind: StateKind::Parallel,
                    ..sample_state_defaults()
                },
                State {
                    id: StateId::from("lane"),
                    scxml_id: "Lane".into(),
                    label: "Lane".into(),
                    kind: StateKind::ParallelLane,
                    parent_id: Some(StateId::from("parallel")),
                    initial_child_id: Some(StateId::from("wrapper")),
                    initial_child_scxml_id: Some("lane_1".into()),
                    ..sample_state_defaults()
                },
                State {
                    id: StateId::from("wrapper"),
                    scxml_id: "lane_1".into(),
                    label: "lane_1".into(),
                    kind: StateKind::Compound,
                    parent_id: Some(StateId::from("lane")),
                    initial_child_id: Some(StateId::from("a")),
                    initial_child_scxml_id: Some("A".into()),
                    editor: crate::core::model::EditorMetadata {
                        x: 15.0,
                        y: 10.0,
                        ..Default::default()
                    },
                    ..sample_state_defaults()
                },
                State {
                    id: StateId::from("a"),
                    scxml_id: "A".into(),
                    label: "A".into(),
                    kind: StateKind::Skill,
                    parent_id: Some(StateId::from("wrapper")),
                    is_initial: true,
                    editor: crate::core::model::EditorMetadata {
                        x: 20.0,
                        y: 35.0,
                        ..Default::default()
                    },
                    ..sample_state_defaults()
                },
                State {
                    id: StateId::from("b"),
                    scxml_id: "B".into(),
                    label: "B".into(),
                    kind: StateKind::Skill,
                    ..sample_state_defaults()
                },
            ],
            ..Workflow::default()
        };
        assert_eq!(store.replace(workflow).unwrap(), 1);

        let lane_node = EditorExportNodeDto {
            id: "lane".into(),
            node_type: "parallelLane".into(),
            parent_id: Some("parallel".into()),
            label: "Lane".into(),
            full_skill_name: "Lane".into(),
            ..EditorExportNodeDto::default()
        };
        let wrapper_node = EditorExportNodeDto {
            id: "wrapper".into(),
            node_type: "compound".into(),
            parent_id: Some("lane".into()),
            label: "lane_1".into(),
            full_skill_name: "lane_1".into(),
            initial_child_id: Some("a".into()),
            ..EditorExportNodeDto::default()
        };

        let result = store
            .apply(
                Some(1),
                WorkflowCommandDto::MoveEditorState {
                    state_id: "b".into(),
                    parent_state_id: Some("wrapper".into()),
                    source_lane: None,
                    target_lane: Some(ParallelLaneMoveContextDto {
                        lane: lane_node,
                        wrapper: Some(wrapper_node),
                        member_state_ids: vec!["a".into(), "b".into()],
                    }),
                    x: 120.0,
                    y: 20.0,
                },
            )
            .unwrap();

        assert_eq!(result.revision, 2);
        assert_eq!(result.patch.parallel_lane_updates.len(), 1);
        assert_eq!(
            result.patch.parallel_lane_updates[0]
                .initial_child_id
                .as_deref(),
            Some("a")
        );

        let snapshot = store.snapshot().unwrap().unwrap();
        let b = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "b")
            .unwrap();
        assert_eq!(b.parent_id.as_deref(), Some("lane"));
        assert!(!snapshot
            .workflow
            .states
            .iter()
            .any(|state| state.id == "wrapper"));
        assert!(result
            .patch
            .removed_state_ids
            .iter()
            .any(|id| id == "wrapper"));
        let a = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "a")
            .unwrap();
        assert_eq!(a.parent_id.as_deref(), Some("lane"));
        assert_eq!((a.editor.x, a.editor.y), (35.0, 45.0));
        assert_eq!((b.editor.x, b.editor.y), (135.0, 30.0));
        let lane = snapshot
            .workflow
            .states
            .iter()
            .find(|state| state.id == "lane")
            .unwrap();
        assert_eq!(lane.initial_child_id.as_deref(), Some("a"));
    }

    #[test]
    fn selective_redirect_splits_legacy_shared_exit_without_modifying_other_sources() {
        use crate::core::document::types::TransitionMemberDto;
        let store = WorkflowDocumentStore::default();
        let mut workflow = sample_workflow();
        workflow.states.push(State {
            id: StateId::from("c"), scxml_id: "C".into(),
            ..sample_state_defaults()
        });
        let mut shared = test_transition("shared", "a", "c", "success");
        shared.logical_sources.push(TransitionSource {
            state_id: StateId::from("b"), handle: "success".into(),
        });
        workflow.transitions.push(shared);
        store.replace(workflow).unwrap();

        let result = store.apply(Some(1), WorkflowCommandDto::RedirectTransitionMembers {
            members: vec![TransitionMemberDto {
                transition_id: "shared".into(), source_state_id: "b".into(), source_handle: None,
            }],
            target_state_id: "a".into(),
        }).unwrap();
        assert!(result.patch.transitions.iter().any(|t| t.id == "shared"));
        let snapshot = store.snapshot().unwrap().unwrap();
        assert_eq!(snapshot.workflow.transitions.len(), 2);
        assert_eq!(snapshot.workflow.transitions[0].id, "shared");
        assert_eq!(snapshot.workflow.transitions[0].target_state_id.as_deref(), Some("c"));
        assert_eq!(snapshot.workflow.transitions[0].logical_sources[0].state_id, "a");
        assert_eq!(snapshot.workflow.transitions[1].target_state_id.as_deref(), Some("a"));
        assert_eq!(snapshot.workflow.transitions[1].logical_sources[0].state_id, "b");
    }

    #[test]
    fn selected_member_deletion_preserves_other_routes_and_rejects_invalid_members() {
        use crate::core::document::types::TransitionMemberDto;
        let store = WorkflowDocumentStore::default();
        let mut workflow = sample_workflow();
        let mut shared = test_transition("shared", "a", "b", "success");
        shared.logical_sources.push(TransitionSource {
            state_id: StateId::from("b"), handle: "success".into(),
        });
        workflow.transitions.push(shared);
        store.replace(workflow).unwrap();
        let bad = store.apply(Some(1), WorkflowCommandDto::RemoveTransitionMembers {
            members: vec![TransitionMemberDto {
                transition_id: "shared".into(), source_state_id: "missing".into(), source_handle: None,
            }],
        });
        assert!(bad.unwrap_err().contains("no logical source"));
        assert_eq!(store.snapshot().unwrap().unwrap().revision, 1);

        store.apply(Some(1), WorkflowCommandDto::RemoveTransitionMembers {
            members: vec![TransitionMemberDto {
                transition_id: "shared".into(), source_state_id: "a".into(), source_handle: None,
            }],
        }).unwrap();
        let snapshot = store.snapshot().unwrap().unwrap();
        assert_eq!(snapshot.workflow.transitions.len(), 1);
        assert_eq!(snapshot.workflow.transitions[0].logical_sources.len(), 1);
        assert_eq!(snapshot.workflow.transitions[0].logical_sources[0].state_id, "b");
    }

    #[test]
    fn selective_redirect_rejects_ambiguous_same_event_sources_without_mutating_document() {
        use crate::core::document::types::TransitionMemberDto;
        let store = WorkflowDocumentStore::default();
        let mut workflow = sample_workflow();
        workflow.states.push(State {
            id: StateId::from("comp"), scxml_id: "Comp".into(),
            kind: StateKind::Compound, ..sample_state_defaults()
        });
        workflow.states[0].parent_id = Some(StateId::from("comp"));
        workflow.states[1].parent_id = Some(StateId::from("comp"));
        workflow.states[0].scxml_id = "Talk".into();
        workflow.states[1].scxml_id = "Talk".into();
        workflow.states.push(State {
            id: StateId::from("target"), scxml_id: "Target".into(),
            ..sample_state_defaults()
        });
        let mut shared = test_transition("shared", "a", "target", "success");
        shared.source_state_id = StateId::from("comp");
        shared.event = "Talk.success".into();
        shared.logical_sources.push(TransitionSource {
            state_id: StateId::from("b"), handle: "success".into(),
        });
        workflow.transitions.push(shared);
        store.replace(workflow).unwrap();
        let err = store.apply(Some(1), WorkflowCommandDto::RedirectTransitionMembers {
            members: vec![TransitionMemberDto {
                transition_id: "shared".into(), source_state_id: "a".into(), source_handle: None,
            }],
            target_state_id: "b".into(),
        }).unwrap_err();
        assert!(err.contains("source-specific event dispatch"));
        assert_eq!(store.snapshot().unwrap().unwrap().revision, 1);
        assert_eq!(store.snapshot().unwrap().unwrap().workflow.transitions.len(), 1);
    }

    #[test]
    fn member_selection_disambiguates_multiple_handles_on_one_legacy_record() {
        use crate::core::document::types::TransitionMemberDto;
        let store = WorkflowDocumentStore::default();
        let mut workflow = sample_workflow();
        let mut shared = test_transition("shared", "a", "b", "success");
        shared.logical_sources.push(TransitionSource {
            state_id: StateId::from("a"), handle: "error".into(),
        });
        workflow.transitions.push(shared);
        store.replace(workflow).unwrap();
        let missing_handle = store.apply(Some(1), WorkflowCommandDto::RemoveTransitionMembers {
            members: vec![TransitionMemberDto {
                transition_id: "shared".into(), source_state_id: "a".into(), source_handle: None,
            }],
        });
        assert!(missing_handle.unwrap_err().contains("needs a sourceHandle"));
        store.apply(Some(1), WorkflowCommandDto::RemoveTransitionMembers {
            members: vec![TransitionMemberDto {
                transition_id: "shared".into(), source_state_id: "a".into(),
                source_handle: Some("error".into()),
            }],
        }).unwrap();
        let result = store.snapshot().unwrap().unwrap();
        assert_eq!(result.workflow.transitions.len(), 1);
        assert_eq!(result.workflow.transitions[0].logical_sources[0].handle, "success");
    }

    #[test]
    fn new_transition_commands_accept_camel_case_client_payloads() {
        let redirect: WorkflowCommandDto = serde_json::from_value(serde_json::json!({
            "type": "redirectTransitionMembers",
            "targetStateId": "outside",
            "members": [{"transitionId": "edge-1", "sourceStateId": "skill-a",
                "sourceHandle": "success"}]
        })).unwrap();
        assert!(matches!(redirect, WorkflowCommandDto::RedirectTransitionMembers { .. }));
        let reorder: WorkflowCommandDto = serde_json::from_value(serde_json::json!({
            "type": "reorderTransitions", "sourceStateId": "skill-a",
            "transitionIds": ["edge-2", "edge-1"]
        })).unwrap();
        assert!(matches!(reorder, WorkflowCommandDto::ReorderTransitions { .. }));
    }

    fn test_transition(id: &str, source: &str, target: &str, handle: &str) -> Transition {
        Transition {
            id: TransitionId::from(id),
            source_state_id: StateId::from(source),
            target_state_id: Some(StateId::from(target)),
            target_scxml_id: target.to_uppercase(),
            logical_sources: vec![TransitionSource {
                state_id: StateId::from(source),
                handle: handle.into(),
            }],
            event: format!("{}.{}", source.to_uppercase(), handle),
            condition: String::new(),
            assignments: vec![],
            sent_events: vec![],
            target_instance_id: None,
        }
    }

    fn targeted(id: &str, handle: &str) -> TargetedTransitionCommandDto {
        TargetedTransitionCommandDto {
            id: id.into(),
            target_state_id: "b".into(),
            event: handle.into(),
            source_handle: handle.into(),
            condition: String::new(),
            assignments: vec![],
            target_instance_id: None,
        }
    }

    #[test]
    fn targeted_edits_preserve_existing_scxml_order_and_append_only_new_routes() {
        let store = WorkflowDocumentStore::default();
        let mut workflow = sample_workflow();
        workflow.transitions = vec![
            test_transition("guarded", "a", "b", "error"),
            test_transition("other", "b", "a", "success"),
            test_transition("fallback", "a", "b", "error"),
        ];
        workflow.transitions[0].condition = "retry".into();
        store.replace(workflow).unwrap();

        let mut guarded = targeted("guarded", "error");
        guarded.condition = "retry".into();
        store.apply(Some(1), WorkflowCommandDto::ReplaceTargetedTransitions {
            source_state_id: "a".into(),
            // Deliberately reversed input; this is not an explicit reorder.
            transitions: vec![targeted("fallback", "error"), guarded],
        }).unwrap();
        let snapshot = store.snapshot().unwrap().unwrap();
        assert_eq!(snapshot.workflow.transitions.iter().map(|t| t.id.as_str())
            .collect::<Vec<_>>(), vec!["guarded", "other", "fallback"]);
        let xml = crate::core::scxml::serialize_scxml(
            &Workflow::from_dto(snapshot.workflow.clone()).unwrap()
        ).unwrap();
        assert!(xml.find("cond=\"retry\"").unwrap()
            < xml.find("<transition event=\"A.error\" target=\"B\"/>").unwrap());

        store.apply(Some(2), WorkflowCommandDto::ReplaceTargetedTransitions {
            source_state_id: "a".into(),
            transitions: vec![targeted("guarded", "error"), targeted("new", "success"),
                targeted("fallback", "error")],
        }).unwrap();
        let snapshot = store.snapshot().unwrap().unwrap();
        assert_eq!(snapshot.workflow.transitions.iter().map(|t| t.id.as_str())
            .collect::<Vec<_>>(), vec!["guarded", "other", "fallback", "new"]);
    }

    #[test]
    fn reorder_command_changes_only_one_sources_positions_and_is_atomic_on_failure() {
        let store = WorkflowDocumentStore::default();
        let mut workflow = sample_workflow();
        workflow.transitions = vec![
            test_transition("first", "a", "b", "error"),
            test_transition("unrelated", "b", "a", "success"),
            test_transition("second", "a", "b", "success"),
        ];
        store.replace(workflow).unwrap();

        let invalid = store.apply(Some(1), WorkflowCommandDto::ReorderTransitions {
            source_state_id: "a".into(),
            transition_ids: vec!["unrelated".into(), "second".into()],
        });
        assert!(invalid.unwrap_err().contains("each of its transitions"));
        assert_eq!(store.snapshot().unwrap().unwrap().revision, 1);

        let result = store.apply(Some(1), WorkflowCommandDto::ReorderTransitions {
            source_state_id: "a".into(),
            transition_ids: vec!["second".into(), "first".into()],
        }).unwrap();
        assert_eq!(result.patch.transition_order.as_ref().unwrap(),
            &vec!["second".to_string(), "unrelated".to_string(), "first".to_string()]);
        let snapshot = store.snapshot().unwrap().unwrap();
        assert_eq!(snapshot.workflow.transitions.iter().map(|t| t.id.as_str())
            .collect::<Vec<_>>(), vec!["second", "unrelated", "first"]);
    }

    #[test]
    fn owner_recalculation_keeps_individual_equivalent_routes_and_splits_legacy_sources() {
        use crate::core::document::reparent::recalculate_transition_owners;
        let mut workflow = sample_workflow();
        workflow.states.push(State {
            id: StateId::from("compound"), scxml_id: "Compound".into(),
            label: "Compound".into(), kind: StateKind::Compound,
            ..sample_state_defaults()
        });
        workflow.states[0].parent_id = Some(StateId::from("compound"));
        workflow.transitions = vec![
            test_transition("one", "a", "b", "success"),
            test_transition("two", "a", "b", "success"),
        ];
        recalculate_transition_owners(&mut workflow).unwrap();
        assert_eq!(workflow.transitions.len(), 2);
        assert_eq!(workflow.transitions[0].id.as_str(), "one");
        assert_eq!(workflow.transitions[1].id.as_str(), "two");
        assert!(workflow.transitions.iter().all(|t| t.source_state_id == "compound"));

        let mut shared = test_transition("shared", "a", "b", "success");
        shared.source_state_id = StateId::from("compound");
        shared.logical_sources.push(TransitionSource {
            state_id: StateId::from("b"), handle: "success".into(),
        });
        workflow.transitions = vec![shared];
        let changed = recalculate_transition_owners(&mut workflow).unwrap();
        assert_eq!(workflow.transitions.len(), 2);
        assert_eq!(workflow.transitions[0].source_state_id.as_str(), "compound");
        assert_eq!(workflow.transitions[1].source_state_id.as_str(), "b");
        assert_eq!(workflow.transitions[0].logical_sources.len(), 1);
        assert_eq!(workflow.transitions[1].logical_sources.len(), 1);
        assert!(changed.iter().any(|id| id.starts_with("shared__split")));
    }

    #[test]
    fn parallel_exits_are_owned_by_their_lanes_and_cross_lane_jumps_are_rejected() {
        use crate::core::document::reparent::recalculate_transition_owners;
        let mut workflow = sample_workflow();
        workflow.states.extend([
            State { id: StateId::from("p"), scxml_id: "P".into(),
                kind: StateKind::Parallel, ..sample_state_defaults() },
            State { id: StateId::from("l1"), scxml_id: "L1".into(),
                kind: StateKind::ParallelLane, parent_id: Some(StateId::from("p")),
                ..sample_state_defaults() },
            State { id: StateId::from("l2"), scxml_id: "L2".into(),
                kind: StateKind::ParallelLane, parent_id: Some(StateId::from("p")),
                ..sample_state_defaults() },
            State { id: StateId::from("inside-a"), scxml_id: "InsideA".into(),
                parent_id: Some(StateId::from("l1")), ..sample_state_defaults() },
            State { id: StateId::from("inside-b"), scxml_id: "InsideB".into(),
                parent_id: Some(StateId::from("l2")), ..sample_state_defaults() },
        ]);
        workflow.transitions = vec![
            test_transition("exit-a", "inside-a", "b", "success"),
            test_transition("exit-b", "inside-b", "b", "success"),
        ];
        recalculate_transition_owners(&mut workflow).unwrap();
        assert_eq!(workflow.transitions[0].source_state_id.as_str(), "l1");
        assert_eq!(workflow.transitions[1].source_state_id.as_str(), "l2");

        workflow.transitions.push(test_transition("illegal", "inside-a", "inside-b", "error"));
        let err = recalculate_transition_owners(&mut workflow).unwrap_err();
        assert!(err.contains("crosses lanes"));
    }

    #[test]
    fn source_reorder_never_reorders_a_legacy_multi_source_transition() {
        let store = WorkflowDocumentStore::default();
        let mut workflow = sample_workflow();
        let mut shared = test_transition("shared", "a", "b", "success");
        shared.logical_sources.push(TransitionSource {
            state_id: StateId::from("b"), handle: "success".into(),
        });
        workflow.transitions = vec![shared];
        store.replace(workflow).unwrap();
        let err = store.apply(Some(1), WorkflowCommandDto::ReorderTransitions {
            source_state_id: "a".into(), transition_ids: vec!["shared".into()],
        }).unwrap_err();
        assert!(err.contains("must be split"));
        assert_eq!(store.snapshot().unwrap().unwrap().revision, 1);
    }

}
