use std::collections::{HashMap, HashSet, VecDeque};

use crate::core::editor_export::types::{
    EditorExportEdgeDto, EditorExportNodeDto, EditorExportSlotDeclarationDto, EditorExportSlotDto,
};
use crate::core::editor_export::{
    build_inserted_state, build_workflow_from_editor, EditorExportRequestDto,
};
use crate::core::model::{
    Assignment, DataModelEntry, EditorPosition, Parameter, Slot, SlotDeclaration, State, StateId,
    StateKind, Transition, TransitionId, TransitionSource, Workflow, WorkflowIndex,
};

use super::paste::paste_editor_subgraph;
use super::reparent::{
    move_editor_state, recalculate_transition_owners, reconcile_parallel_lane_command,
    update_editor_position,
};
use super::types::{
    ParallelLaneEditorPatchDto, StateSlotsCommandDto, TargetedTransitionCommandDto,
    TransitionMemberDto, WorkflowCommandDto,
};
use super::wrap::wrap_editor_states;

#[derive(Debug, Clone, Default)]
pub(crate) struct WorkflowCommandChanges {
    pub changed_state_ids: Vec<String>,
    pub changed_transition_ids: Vec<String>,
    pub data_model_changed: bool,
    pub slot_declarations_changed: bool,
    pub slot_definitions_changed: bool,
    pub index_changed: bool,
    pub transition_order_changed: bool,
    /// The frontend already applied this state-only mutation optimistically.
    /// Keep the changed ids for backend bookkeeping, but do not serialize the
    /// same state back across IPC just to project it into React a second time.
    pub omit_state_patch: bool,
    pub parallel_lane_updates: Vec<ParallelLaneEditorPatchDto>,
}

pub(crate) fn apply_command(
    workflow: &mut Workflow,
    index: &WorkflowIndex,
    command: WorkflowCommandDto,
) -> Result<WorkflowCommandChanges, String> {
    match command {
        WorkflowCommandDto::SetRootInitial { state_id } => {
            set_root_initial(workflow, index, state_id)
        }
        WorkflowCommandDto::SetStateInitialChild {
            parent_state_id,
            state_id,
        } => set_state_initial_child(workflow, index, parent_state_id, state_id),
        WorkflowCommandDto::RenameState {
            state_id,
            scxml_id,
            label,
            full_skill_name,
        } => rename_state(workflow, index, state_id, scxml_id, label, full_skill_name),
        WorkflowCommandDto::AddState { state } => add_state(workflow, index, state),
        WorkflowCommandDto::InsertEditorStates { nodes } => insert_editor_states(workflow, nodes),
        WorkflowCommandDto::MoveEditorState {
            state_id,
            parent_state_id,
            source_lane,
            target_lane,
            x,
            y,
        } => move_editor_state(
            workflow,
            index,
            state_id,
            parent_state_id,
            source_lane,
            target_lane,
            x,
            y,
        ),
        WorkflowCommandDto::ReconcileParallelLane { context } => {
            reconcile_parallel_lane_command(workflow, context)
        }
        WorkflowCommandDto::WrapEditorStates { container, groups } => {
            wrap_editor_states(workflow, index, container, groups)
        }
        WorkflowCommandDto::PasteEditorSubgraph {
            state_mappings,
            transition_mappings,
            positions,
        } => paste_editor_subgraph(workflow, state_mappings, transition_mappings, positions),
        WorkflowCommandDto::RemoveStates { state_ids } => remove_states(workflow, index, state_ids),
        WorkflowCommandDto::UpdateStateEditorPosition { state_id, x, y } => {
            update_state_editor_position(workflow, index, state_id, x, y)
        }
        WorkflowCommandDto::ReplaceStateEditorPositions {
            state_id,
            positions,
        } => replace_state_editor_positions(workflow, index, state_id, positions),
        WorkflowCommandDto::SetStateSource { state_id, source } => {
            set_state_source(workflow, index, state_id, source)
        }
        WorkflowCommandDto::ReplaceDataModel { entries } => {
            workflow.data_model = entries.into_iter().map(DataModelEntry::from_dto).collect();
            Ok(WorkflowCommandChanges {
                data_model_changed: true,
                ..WorkflowCommandChanges::default()
            })
        }
        WorkflowCommandDto::ReplaceStateParameters {
            state_id,
            parameters,
        } => replace_state_parameters(workflow, index, state_id, parameters),
        WorkflowCommandDto::ReplaceSlotDefinitions { slot_definitions } => {
            replace_slot_definitions(workflow, slot_definitions)
        }
        WorkflowCommandDto::ReplaceChangedSlotBindings {
            states,
            slot_declarations,
            slot_definitions,
        } => replace_changed_slot_bindings(workflow, index, states, slot_declarations, slot_definitions),
        WorkflowCommandDto::ReplaceSlotsSnapshot {
            states,
            extra_slot_declarations,
            slot_definitions,
        } => replace_slots_snapshot(workflow, index, states, extra_slot_declarations, slot_definitions),
        WorkflowCommandDto::RedirectTransitionMembers { members, target_state_id } => {
            edit_transition_members(workflow, index, members, Some(target_state_id))
        }
        WorkflowCommandDto::RemoveTransitionMembers { members } => {
            edit_transition_members(workflow, index, members, None)
        }
        WorkflowCommandDto::ReorderTransitions {
            source_state_id,
            transition_ids,
        } => reorder_source_transitions(workflow, index, source_state_id, transition_ids),
        WorkflowCommandDto::ReplaceTargetedTransitions {
            source_state_id,
            transitions,
        } => replace_targeted_transitions(workflow, index, source_state_id, transitions),
        WorkflowCommandDto::ReplaceEditorTransitions { nodes, edges } => {
            replace_editor_transitions(workflow, nodes, edges)
        }
    }
}

fn replace_editor_transitions(
    workflow: &mut Workflow,
    nodes: Vec<EditorExportNodeDto>,
    edges: Vec<EditorExportEdgeDto>,
) -> Result<WorkflowCommandChanges, String> {
    let previous_transition_ids = workflow
        .transitions
        .iter()
        .map(|transition| transition.id.as_str().to_string())
        .collect::<HashSet<_>>();

    // Reuse the canonical editor exporter for transition ownership. This is
    // intentionally transition-only: nested skills can become container-owned
    // SCXML transitions (for example `Talk.success` on a Compound), but changing
    // such a transition must not replace state configuration, slots or datamodel.
    let rebuilt = build_workflow_from_editor(&EditorExportRequestDto {
        nodes,
        edges,
        data_model: Vec::new(),
        extra_slot_declarations: Vec::new(),
        slot_definitions: Vec::new(),
    })?;

    let mut next_edge_targets = rebuilt
        .states
        .into_iter()
        .map(|state| (state.id, state.editor.edge_targets))
        .collect::<HashMap<_, _>>();

    let mut changed_state_ids = Vec::new();
    for state in &mut workflow.states {
        let next = next_edge_targets
            .remove(state.id.as_str())
            .unwrap_or_default();
        if !editor_edge_targets_equal(&state.editor.edge_targets, &next) {
            state.editor.edge_targets = next;
            changed_state_ids.push(state.id.as_str().to_string());
        }
    }

    workflow.transitions = rebuilt.transitions;

    let mut changed_transition_ids = previous_transition_ids;
    changed_transition_ids.extend(
        workflow
            .transitions
            .iter()
            .map(|transition| transition.id.as_str().to_string()),
    );
    let mut changed_transition_ids = changed_transition_ids.into_iter().collect::<Vec<_>>();
    changed_transition_ids.sort();
    changed_state_ids.sort();

    Ok(WorkflowCommandChanges {
        changed_state_ids,
        changed_transition_ids,
        // Incoming/outgoing transition indexes changed even when state structure did not.
        index_changed: true,
        ..WorkflowCommandChanges::default()
    })
}

fn editor_edge_targets_equal(
    left: &[crate::core::model::EditorEdgeTarget],
    right: &[crate::core::model::EditorEdgeTarget],
) -> bool {
    left.len() == right.len()
        && left.iter().zip(right).all(|(left, right)| {
            left.event == right.event
                && left.target_scxml_id == right.target_scxml_id
                && left.occurrence == right.occurrence
                && left.target_instance_id == right.target_instance_id
        })
}

fn replace_state_parameters(
    workflow: &mut Workflow,
    index: &WorkflowIndex,
    state_id: String,
    parameters: Vec<crate::core::model::ParameterDto>,
) -> Result<WorkflowCommandChanges, String> {
    let id = StateId::from(state_id);
    let position = index
        .state_position(&id)
        .ok_or_else(|| format!("Unknown state '{id}'"))?;

    workflow.states[position].parameters = parameters
        .into_iter()
        .map(|parameter| Parameter {
            key: parameter.key,
            type_name: parameter.type_name,
            required: parameter.required,
            default_value: parameter.default_value,
            description: parameter.description,
            expression: parameter.expression,
        })
        .collect();

    Ok(WorkflowCommandChanges {
        changed_state_ids: vec![id.as_str().to_string()],
        omit_state_patch: true,
        ..WorkflowCommandChanges::default()
    })
}

/// Update only the editor's slot layout metadata. Unlike a full slot
/// snapshot, this neither revisits state bindings nor rebuilds declarations.
/// Validate before writing so failed commands leave the document untouched.
fn replace_slot_definitions(
    workflow: &mut Workflow,
    definitions: Vec<crate::core::model::SlotDefinitionDto>,
) -> Result<WorkflowCommandChanges, String> {
    let next = validated_slot_definitions(definitions, &HashSet::new())?;
    // This command is deliberately *only* for positions and clone metadata.
    // Changing identity/inheritance/type requires the full slot operation so
    // every bound runtime <slot> / <inheritSlot> is normalized together.
    if next.len() != workflow.slot_definitions.len() ||
        next.iter().zip(&workflow.slot_definitions).any(|(candidate, current)| {
            candidate.xpath != current.xpath ||
                candidate.inherited != current.inherited ||
                candidate.type_name != current.type_name
        }) {
        return Err("Slot identity or inheritance change requires a full slot snapshot".into());
    }
    let changed = workflow.slot_definitions != next;
    if changed {
        workflow.slot_definitions = next;
    }
    Ok(WorkflowCommandChanges {
        slot_definitions_changed: changed,
        ..WorkflowCommandChanges::default()
    })
}

/// Shared validation for full and editor-metadata-only slot synchronization.
fn validated_slot_definitions(
    definitions: Vec<crate::core::model::SlotDefinitionDto>,
    inherited_paths: &HashSet<String>,
) -> Result<Vec<crate::core::model::SlotDefinition>, String> {
    let mut seen = HashSet::new();
    for definition in &definitions {
        if definition.xpath.trim().is_empty() || !seen.insert(definition.xpath.as_str()) {
            return Err(format!("Invalid or duplicate slot XPath '{}'", definition.xpath));
        }
    }
    Ok(definitions.into_iter().map(|definition| {
        crate::core::model::SlotDefinition {
            inherited: definition.inherited || inherited_paths.contains(&definition.xpath),
            xpath: definition.xpath,
            type_name: definition.type_name,
            positions: definition.positions.into_iter().map(EditorPosition::from_dto).collect(),
        }
    }).collect())
}

fn replace_slots_snapshot(
    workflow: &mut Workflow,
    index: &WorkflowIndex,
    states: Vec<StateSlotsCommandDto>,
    extra_slot_declarations: Vec<EditorExportSlotDeclarationDto>,
    slot_definitions: Option<Vec<crate::core::model::SlotDefinitionDto>>,
) -> Result<WorkflowCommandChanges, String> {
    let mut declarations = Vec::new();
    let mut seen_declarations = HashSet::new();
    let mut next_state_slots = Vec::with_capacity(states.len());

    // Build and validate the complete proposed snapshot before mutating Rust's
    // authoritative workflow. An invalid state or duplicate definition must
    // not leave previously visited skills partially updated.
    for state_slots in states {
        let state_id = StateId::from(state_slots.state_id);
        let position = index
            .state_position(&state_id)
            .ok_or_else(|| format!("Unknown state '{state_id}'"))?;

        let state_name = if !state_slots.state_name.trim().is_empty() {
            state_slots.state_name.trim().to_string()
        } else {
            workflow.states[position].scxml_id.clone()
        };
        let input_slots = state_slots.input_slots.iter().map(slot_from_editor).collect::<Vec<_>>();
        let output_slots = state_slots.output_slots.iter().map(slot_from_editor).collect::<Vec<_>>();
        next_state_slots.push((position, state_id, input_slots, output_slots));

        for slot in state_slots
            .input_slots
            .iter()
            .chain(state_slots.output_slots.iter())
        {
            if let Some(declaration) = declaration_from_editor_slot(slot, &state_name) {
                push_unique_slot_declaration(
                    &mut declarations,
                    &mut seen_declarations,
                    declaration,
                );
            }
        }
    }

    for declaration in extra_slot_declarations {
        let key = declaration.key.trim().to_string();
        let state = declaration.state.trim().to_string();
        let xpath = normalize_xpath(&declaration.xpath);
        // Normal resources need only a path; key/state describe optional bindings.
        if xpath.is_empty() || key.is_empty() || state.is_empty() {
            continue;
        }
        push_unique_slot_declaration(
            &mut declarations,
            &mut seen_declarations,
            SlotDeclaration {
                key,
                state,
                xpath,
                inherited: declaration.inherited,
            },
        );
    }

    // Normalize legacy mixed <slot>/<inheritSlot> records by XPath.
    let mut inherited_paths = declarations.iter().filter(|slot| slot.inherited)
        .map(|slot| slot.xpath.clone()).collect::<HashSet<_>>();
    if let Some(definitions) = slot_definitions.as_ref() {
        inherited_paths.extend(definitions.iter().filter(|slot| slot.inherited).map(|slot| slot.xpath.clone()));
    }
    for declaration in &mut declarations {
        declaration.inherited |= inherited_paths.contains(&declaration.xpath);
    }
    let mut canonical_seen = HashSet::new();
    declarations.retain(|slot| canonical_seen.insert((slot.key.clone(), slot.state.clone(), slot.xpath.clone())));

    let next_definitions = slot_definitions
        .map(|definitions| validated_slot_definitions(definitions, &inherited_paths))
        .transpose()?;

    commit_slot_changes(workflow, next_state_slots, declarations, next_definitions)

}

// Apply all related edits only after validating the complete proposed change.
// Shared by the original full snapshot and the smaller per-state binding delta.
fn commit_slot_changes(
    workflow: &mut Workflow,
    next_state_slots: Vec<(usize, StateId, Vec<Slot>, Vec<Slot>)>,
    declarations: Vec<SlotDeclaration>,
    next_definitions: Option<Vec<crate::core::model::SlotDefinition>>,
) -> Result<WorkflowCommandChanges, String> {
    // Only skills with changed bindings are projected back into React.
    let mut changed_state_ids = Vec::new();
    for (position, state_id, input_slots, output_slots) in next_state_slots {
        let state = &mut workflow.states[position];
        if state.input_slots != input_slots || state.output_slots != output_slots {
            state.input_slots = input_slots;
            state.output_slots = output_slots;
            changed_state_ids.push(state_id.as_str().to_string());
        }
    }

    let slot_declarations_changed = workflow.slot_declarations != declarations;
    if slot_declarations_changed {
        workflow.slot_declarations = declarations;
    }
    let mut slot_definitions_changed = false;
    if let Some(definitions) = next_definitions {
        slot_definitions_changed = workflow.slot_definitions != definitions;
        if slot_definitions_changed {
            workflow.slot_definitions = definitions;
        }
    }
    changed_state_ids.sort();
    changed_state_ids.dedup();

    Ok(WorkflowCommandChanges {
        changed_state_ids,
        slot_declarations_changed,
        slot_definitions_changed,
        ..WorkflowCommandChanges::default()
    })
}

// Only changed skill slots cross IPC; SCXML declarations remain a complete
// normalized projection so manual/inherited bindings cannot be lost. An
// unknown state or invalid definition must not mutate any part of the document.
fn replace_changed_slot_bindings(
    workflow: &mut Workflow,
    index: &WorkflowIndex,
    states: Vec<StateSlotsCommandDto>,
    slot_declarations: Vec<EditorExportSlotDeclarationDto>,
    slot_definitions: Option<Vec<crate::core::model::SlotDefinitionDto>>,
) -> Result<WorkflowCommandChanges, String> {
    let mut next_state_slots = Vec::with_capacity(states.len());
    let mut seen_states = HashSet::new();
    for state_slots in states {
        let id = StateId::from(state_slots.state_id);
        if !seen_states.insert(id.clone()) {
            return Err(format!("Duplicate state '{id}' in slot binding delta"));
        }
        let position = index.state_position(&id)
            .ok_or_else(|| format!("Unknown state '{id}'"))?;
        next_state_slots.push((
            position,
            id,
            state_slots.input_slots.iter().map(slot_from_editor).collect(),
            state_slots.output_slots.iter().map(slot_from_editor).collect(),
        ));
    }

    let mut declarations = Vec::new();
    let mut seen = HashSet::new();
    for entry in slot_declarations {
        let key = entry.key.trim().to_string();
        let state = entry.state.trim().to_string();
        let xpath = normalize_xpath(&entry.xpath);
        if key.is_empty() || state.is_empty() || xpath.is_empty() {
            return Err("Incomplete slot declaration in binding delta".to_string());
        }
        push_unique_slot_declaration(&mut declarations, &mut seen,
            SlotDeclaration { key, state, xpath, inherited: entry.inherited });
    }
    let mut inherited_paths = declarations.iter().filter(|slot| slot.inherited)
        .map(|slot| slot.xpath.clone()).collect::<HashSet<_>>();
    if let Some(definitions) = slot_definitions.as_ref() {
        inherited_paths.extend(definitions.iter().filter(|slot| slot.inherited)
            .map(|slot| normalize_xpath(&slot.xpath)));
    }
    for declaration in &mut declarations {
        declaration.inherited |= inherited_paths.contains(&declaration.xpath);
    }
    let mut canonical_seen = HashSet::new();
    declarations.retain(|slot| canonical_seen.insert(
        (slot.key.clone(), slot.state.clone(), slot.xpath.clone())));
    let next_definitions = slot_definitions
        .map(|definitions| validated_slot_definitions(definitions, &inherited_paths))
        .transpose()?;
    commit_slot_changes(workflow, next_state_slots, declarations, next_definitions)
}

fn slot_from_editor(slot: &EditorExportSlotDto) -> Slot {
    Slot {
        key: slot.key.clone(),
        type_name: slot.type_name.clone(),
        description: slot.description.clone(),
        path: normalize_xpath(&slot.path),
        inherited: slot.inherited.then(|| {
            if !slot.inherited_xpath.trim().is_empty() {
                normalize_xpath(&slot.inherited_xpath)
            } else {
                slot.inherited_state.trim().to_string()
            }
        }),
    }
}

fn declaration_from_editor_slot(
    slot: &EditorExportSlotDto,
    state_name: &str,
) -> Option<SlotDeclaration> {
    if slot.path.trim().is_empty() {
        return None;
    }

    let key = slot.key.trim().to_string();
    if key.is_empty() {
        return None;
    }

    let inherited = slot.inherited;
    let state = if inherited && !slot.inherited_state.trim().is_empty() {
        slot.inherited_state.trim().to_string()
    } else {
        state_name.to_string()
    };
    let xpath = if inherited && !slot.inherited_xpath.trim().is_empty() {
        normalize_xpath(&slot.inherited_xpath)
    } else {
        normalize_xpath(&slot.path)
    };
    if state.is_empty() || xpath.is_empty() {
        return None;
    }

    Some(SlotDeclaration {
        key,
        state,
        xpath,
        inherited,
    })
}

fn push_unique_slot_declaration(
    declarations: &mut Vec<SlotDeclaration>,
    seen: &mut HashSet<String>,
    declaration: SlotDeclaration,
) {
    let key = format!(
        "{}|{}|{}|{}",
        declaration.inherited, declaration.key, declaration.state, declaration.xpath
    );
    if seen.insert(key) {
        declarations.push(declaration);
    }
}

fn normalize_xpath(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        String::new()
    } else if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/{trimmed}")
    }
}

fn set_root_initial(
    workflow: &mut Workflow,
    index: &WorkflowIndex,
    state_id: Option<String>,
) -> Result<WorkflowCommandChanges, String> {
    let selected_id = state_id.map(StateId::from);
    let selected_scxml_id = if let Some(id) = selected_id.as_ref() {
        let state = index
            .state(workflow, id)
            .ok_or_else(|| format!("Unknown root initial state '{id}'"))?;
        if state.parent_id.is_some() {
            return Err(format!(
                "State '{}' is not a root state and cannot be the workflow initial state",
                state.scxml_id
            ));
        }
        Some(state.scxml_id.clone())
    } else {
        None
    };

    workflow.initial_state_id = selected_id.clone();
    workflow.initial_scxml_state_id = selected_scxml_id;

    let root_positions = index
        .children_of(None)
        .iter()
        .filter_map(|id| index.state_position(id))
        .collect::<Vec<_>>();
    let mut changed = Vec::new();
    for position in root_positions {
        let state = &mut workflow.states[position];
        let should_be_initial = selected_id.as_ref() == Some(&state.id);
        if state.is_initial != should_be_initial {
            state.is_initial = should_be_initial;
            changed.push(state.id.as_str().to_string());
        }
    }

    Ok(WorkflowCommandChanges {
        changed_state_ids: changed,
        ..WorkflowCommandChanges::default()
    })
}

fn set_state_initial_child(
    workflow: &mut Workflow,
    index: &WorkflowIndex,
    parent_state_id: String,
    state_id: Option<String>,
) -> Result<WorkflowCommandChanges, String> {
    let parent_id = StateId::from(parent_state_id);
    let parent_position = index
        .state_position(&parent_id)
        .ok_or_else(|| format!("Unknown parent state '{parent_id}'"))?;
    if !matches!(
        workflow.states[parent_position].kind,
        StateKind::Compound | StateKind::ParallelLane
    ) {
        return Err("Only Compound states and Parallel regions can have an initial child".into());
    }
    let selected_id = state_id.map(StateId::from);

    let selected_scxml_id = if let Some(id) = selected_id.as_ref() {
        let state = index
            .state(workflow, id)
            .ok_or_else(|| format!("Unknown initial child state '{id}'"))?;
        if state.parent_id.as_ref() != Some(&parent_id) {
            return Err(format!(
                "State '{}' is not a direct child of '{}'",
                state.scxml_id, workflow.states[parent_position].scxml_id
            ));
        }
        Some(state.scxml_id.clone())
    } else {
        None
    };

    workflow.states[parent_position].initial_child_id = selected_id.clone();
    workflow.states[parent_position].initial_child_scxml_id = selected_scxml_id;

    let child_positions = index
        .children_of(Some(&parent_id))
        .iter()
        .filter_map(|id| index.state_position(id))
        .collect::<Vec<_>>();
    let mut changed = vec![parent_id.as_str().to_string()];
    for position in child_positions {
        let state = &mut workflow.states[position];
        let should_be_initial = selected_id.as_ref() == Some(&state.id);
        if state.is_initial != should_be_initial {
            state.is_initial = should_be_initial;
            changed.push(state.id.as_str().to_string());
        }
    }

    changed.sort();
    changed.dedup();
    Ok(WorkflowCommandChanges {
        changed_state_ids: changed,
        ..WorkflowCommandChanges::default()
    })
}

fn rename_state(
    workflow: &mut Workflow,
    index: &WorkflowIndex,
    state_id: String,
    scxml_id: String,
    label: Option<String>,
    full_skill_name: Option<String>,
) -> Result<WorkflowCommandChanges, String> {
    let id = StateId::from(state_id);
    let position = index
        .state_position(&id)
        .ok_or_else(|| format!("Unknown state '{id}'"))?;
    let normalized_scxml_id = scxml_id.trim();
    if normalized_scxml_id.is_empty() {
        return Err("SCXML state id must not be empty".to_string());
    }

    let previous_scxml_id = workflow.states[position].scxml_id.clone();
    // Keep a legacy duplicate unchanged if it already exists, but never allow
    // a rename to create a new ambiguous SCXML target (ids are global, even
    // across compounds/parallel lanes).
    if normalized_scxml_id != previous_scxml_id
        && workflow
            .states
            .iter()
            .any(|state| state.id != id && state.scxml_id == normalized_scxml_id)
    {
        return Err(format!(
            "SCXML state id '{}' is already in use",
            normalized_scxml_id
        ));
    }
    workflow.states[position].scxml_id = normalized_scxml_id.to_string();
    if let Some(label) = label {
        workflow.states[position].label = label;
    }
    if let Some(full_skill_name) = full_skill_name {
        workflow.states[position].full_skill_name =
            (!full_skill_name.trim().is_empty()).then_some(full_skill_name);
    }

    if workflow.initial_state_id.as_ref() == Some(&id) {
        workflow.initial_scxml_state_id = Some(normalized_scxml_id.to_string());
    }

    for parent in workflow.states.iter_mut() {
        if parent.initial_child_id.as_ref() == Some(&id) {
            parent.initial_child_scxml_id = Some(normalized_scxml_id.to_string());
        }
        for route in parent.editor.edge_targets.iter_mut() {
            if route.target_scxml_id == previous_scxml_id {
                route.target_scxml_id = normalized_scxml_id.to_string();
            }
            let previous_route_prefix = format!("{}.", previous_scxml_id.trim());
            if !previous_scxml_id.is_empty() && route.event.starts_with(&previous_route_prefix) {
                route.event = format!(
                    "{}.{}",
                    normalized_scxml_id,
                    &route.event[previous_route_prefix.len()..]
                );
            }
        }
    }

    let mut slot_declarations_changed = false;
    for slot in workflow.slot_declarations.iter_mut() {
        if slot.state == previous_scxml_id {
            slot.state = normalized_scxml_id.to_string();
            slot_declarations_changed = true;
        }
    }

    let previous_event_prefix = format!("{}.", previous_scxml_id.trim());
    let next_event_prefix = format!("{}.", normalized_scxml_id);
    let mut source_ancestors = HashSet::new();
    let mut current_parent = index.parent_of(workflow, &id);
    while let Some(parent_id) = current_parent {
        if !source_ancestors.insert(parent_id.clone()) {
            break;
        }
        current_parent = index.parent_of(workflow, parent_id);
    }

    // Only transitions that target the renamed state, are owned by it, or are
    // hoisted to one of its ancestors can be affected by the rename. Using the
    // cached relationship index avoids scanning the complete transition list.
    let mut candidate_transition_ids = HashSet::new();
    candidate_transition_ids.extend(index.incoming_to(&id).iter().cloned());
    candidate_transition_ids.extend(index.outgoing_from(&id).iter().cloned());
    for ancestor_id in &source_ancestors {
        candidate_transition_ids.extend(index.outgoing_from(ancestor_id).iter().cloned());
    }

    let mut changed_transitions = Vec::new();
    for transition_id in candidate_transition_ids {
        let Some(transition_position) = index.transition_position(&transition_id) else {
            continue;
        };
        let transition = &mut workflow.transitions[transition_position];
        let mut changed = false;
        if transition.target_state_id.as_ref() == Some(&id) {
            transition.target_scxml_id = normalized_scxml_id.to_string();
            changed = true;
        }

        // Compound/Parallel boundary transitions are stored on the container,
        // but their event keeps the originating child identity (Child.event).
        // Keep that identity aligned when the child state is renamed.
        let originates_from_renamed_state = transition
            .logical_sources
            .iter()
            .any(|source| source.state_id == id);
        let legacy_hoisted_match = transition.logical_sources.is_empty()
            && (transition.source_state_id == id
                || source_ancestors.contains(&transition.source_state_id));

        if !previous_scxml_id.is_empty()
            && transition.event.starts_with(&previous_event_prefix)
            && (originates_from_renamed_state || legacy_hoisted_match)
        {
            transition.event = format!(
                "{}{}",
                next_event_prefix,
                &transition.event[previous_event_prefix.len()..]
            );
            changed = true;
        }

        if changed {
            changed_transitions.push(transition.id.as_str().to_string());
        }
    }

    Ok(WorkflowCommandChanges {
        changed_state_ids: vec![id.as_str().to_string()],
        changed_transition_ids: changed_transitions,
        slot_declarations_changed,
        index_changed: true,
        ..WorkflowCommandChanges::default()
    })
}

fn merge_command_changes(target: &mut WorkflowCommandChanges, source: WorkflowCommandChanges) {
    target.changed_state_ids.extend(source.changed_state_ids);
    target
        .changed_transition_ids
        .extend(source.changed_transition_ids);
    target.data_model_changed |= source.data_model_changed;
    target.slot_declarations_changed |= source.slot_declarations_changed;
    target.slot_definitions_changed |= source.slot_definitions_changed;
    target.index_changed |= source.index_changed;
    target.transition_order_changed |= source.transition_order_changed;
}

fn insert_editor_states(
    workflow: &mut Workflow,
    nodes: Vec<EditorExportNodeDto>,
) -> Result<WorkflowCommandChanges, String> {
    if nodes.is_empty() {
        return Ok(WorkflowCommandChanges::default());
    }

    let mut pending = nodes;
    let mut changes = WorkflowCommandChanges::default();

    while !pending.is_empty() {
        let existing_ids = workflow
            .states
            .iter()
            .map(|state| state.id.as_str().to_string())
            .collect::<HashSet<_>>();
        let pending_ids = pending
            .iter()
            .map(|node| node.id.clone())
            .collect::<HashSet<_>>();

        let next_index = pending
            .iter()
            .position(|node| match node.parent_id.as_deref() {
                None => true,
                Some(parent_id) => existing_ids.contains(parent_id),
            });

        let Some(next_index) = next_index else {
            let unresolved = pending
                .iter()
                .map(|node| {
                    let parent = node.parent_id.as_deref().unwrap_or("<root>");
                    format!("{} -> {}", node.id, parent)
                })
                .collect::<Vec<_>>()
                .join(", ");
            let unknown_parents = pending
                .iter()
                .filter_map(|node| node.parent_id.as_deref())
                .filter(|parent_id| {
                    !existing_ids.contains(*parent_id) && !pending_ids.contains(*parent_id)
                })
                .map(str::to_string)
                .collect::<Vec<_>>();

            return if unknown_parents.is_empty() {
                Err(format!(
                    "Inserted editor states contain a parent cycle or invalid ordering: {unresolved}"
                ))
            } else {
                Err(format!(
                    "Inserted editor states reference unknown parent(s): {}",
                    unknown_parents.join(", ")
                ))
            };
        };

        let node = pending.remove(next_index);
        if node.node_type == "parallelLane" && node.parent_id.is_none() {
            return Err(format!(
                "Parallel lane '{}' must have a Parallel parent",
                node.id
            ));
        }

        let dynamic_index = WorkflowIndex::new(workflow);
        let delta = add_state(workflow, &dynamic_index, build_inserted_state(&node))?;
        merge_command_changes(&mut changes, delta);
    }

    changes.index_changed = true;
    Ok(changes)
}

fn add_state(
    workflow: &mut Workflow,
    index: &WorkflowIndex,
    state_dto: crate::core::model::StateDto,
) -> Result<WorkflowCommandChanges, String> {
    let state = State::from_dto(state_dto);
    if state.id.as_str().trim().is_empty() {
        return Err("State id must not be empty".to_string());
    }
    if state.scxml_id.trim().is_empty() {
        return Err("SCXML state id must not be empty".to_string());
    }
    if index.state_position(&state.id).is_some() {
        return Err(format!("State '{}' already exists", state.id));
    }

    if let Some(parent_id) = state.parent_id.as_ref() {
        index
            .state(workflow, parent_id)
            .ok_or_else(|| format!("Unknown parent state '{parent_id}'"))?;
    }

    let new_id = state.id.clone();
    let new_scxml_id = state.scxml_id.clone();
    let parent_id = state.parent_id.clone();
    let scope_needs_initial = if let Some(parent_id) = parent_id.as_ref() {
        index.state(workflow, parent_id).is_some_and(|parent| {
            parent.kind == StateKind::Compound && parent.initial_child_id.is_none()
        })
    } else {
        workflow.initial_state_id.is_none()
    };
    let make_initial = state.is_initial || scope_needs_initial;
    let mut state = state;
    state.is_initial = make_initial;
    workflow.states.push(state);

    let mut changed = vec![new_id.as_str().to_string()];
    if make_initial {
        if let Some(parent_id) = parent_id.as_ref() {
            if let Some(parent_position) = index.state_position(parent_id) {
                workflow.states[parent_position].initial_child_id = Some(new_id.clone());
                workflow.states[parent_position].initial_child_scxml_id =
                    Some(new_scxml_id.clone());
                changed.push(parent_id.as_str().to_string());
            }
            let sibling_positions = index
                .children_of(Some(parent_id))
                .iter()
                .filter_map(|id| index.state_position(id))
                .collect::<Vec<_>>();
            for sibling_position in sibling_positions {
                let sibling = &mut workflow.states[sibling_position];
                sibling.is_initial = sibling.id == new_id;
                changed.push(sibling.id.as_str().to_string());
            }
        } else {
            workflow.initial_state_id = Some(new_id.clone());
            workflow.initial_scxml_state_id = Some(new_scxml_id);
            let root_positions = index
                .children_of(None)
                .iter()
                .filter_map(|id| index.state_position(id))
                .collect::<Vec<_>>();
            for root_position in root_positions {
                let root = &mut workflow.states[root_position];
                root.is_initial = root.id == new_id;
                changed.push(root.id.as_str().to_string());
            }
        }
    }

    changed.sort();
    changed.dedup();
    Ok(WorkflowCommandChanges {
        changed_state_ids: changed,
        index_changed: true,
        ..WorkflowCommandChanges::default()
    })
}

fn remove_states(
    workflow: &mut Workflow,
    index: &WorkflowIndex,
    state_ids: Vec<String>,
) -> Result<WorkflowCommandChanges, String> {
    let requested = state_ids
        .into_iter()
        .map(StateId::from)
        .filter(|id| index.state_position(id).is_some())
        .collect::<HashSet<_>>();
    if requested.is_empty() {
        return Ok(WorkflowCommandChanges::default());
    }

    // Expand the deletion set through the cached parent->children index rather
    // than repeatedly rescanning every state until no more descendants appear.
    let mut removed = requested;
    let mut pending = removed.iter().cloned().collect::<VecDeque<_>>();
    while let Some(parent_id) = pending.pop_front() {
        for child_id in index.children_of(Some(&parent_id)) {
            if removed.insert(child_id.clone()) {
                pending.push_back(child_id.clone());
            }
        }
    }

    let removed_state_info = removed
        .iter()
        .filter_map(|id| index.state(workflow, id))
        .map(|state| {
            let mut ancestors = HashSet::new();
            let mut current = index.parent_of(workflow, &state.id);
            while let Some(parent_id) = current {
                if !ancestors.insert(parent_id.clone()) {
                    break;
                }
                current = index.parent_of(workflow, parent_id);
            }
            (state.scxml_id.clone(), ancestors)
        })
        .collect::<Vec<_>>();
    let removed_scxml_ids = removed
        .iter()
        .filter_map(|id| index.state(workflow, id))
        .map(|state| state.scxml_id.clone())
        .collect::<HashSet<_>>();

    let provenance_removed_transition_ids = workflow
        .transitions
        .iter()
        .filter(|transition| {
            !transition.logical_sources.is_empty()
                && transition
                    .logical_sources
                    .iter()
                    .all(|source| removed.contains(&source.state_id))
        })
        .map(|transition| transition.id.clone())
        .collect::<HashSet<_>>();

    // One SCXML boundary transition can represent equivalent exits from more
    // than one logical child. Removing one child must keep the transition as
    // long as another logical source still exists. Keep track of retained
    // transitions whose provenance changed so the canonical patch updates the
    // frontend as well.
    let mut provenance_changed_transition_ids = Vec::new();
    for transition in workflow.transitions.iter_mut() {
        let source_count_before = transition.logical_sources.len();
        transition
            .logical_sources
            .retain(|source| !removed.contains(&source.state_id));
        if !transition.logical_sources.is_empty()
            && transition.logical_sources.len() != source_count_before
        {
            provenance_changed_transition_ids.push(transition.id.as_str().to_string());
        }
    }

    let mut removed_transition_ids = Vec::new();
    workflow.transitions.retain(|transition| {
        let direct = removed.contains(&transition.source_state_id)
            || transition
                .target_state_id
                .as_ref()
                .is_some_and(|target| removed.contains(target))
            || provenance_removed_transition_ids.contains(&transition.id);

        // Compatibility for parsed/legacy snapshots that do not carry editor
        // transition provenance yet. Editor-exported transitions use the
        // explicit logical source list above.
        let hoisted = !direct
            && transition.logical_sources.is_empty()
            && removed_state_info.iter().any(|(scxml_id, ancestors)| {
                !scxml_id.is_empty()
                    && transition.event.starts_with(&format!("{scxml_id}."))
                    && ancestors.contains(&transition.source_state_id)
            });

        if direct || hoisted {
            removed_transition_ids.push(transition.id.as_str().to_string());
            false
        } else {
            true
        }
    });

    for state in workflow.states.iter_mut() {
        if removed.contains(&state.id) {
            continue;
        }
        let state_id = state.id.clone();
        state.editor.edge_targets.retain(|route| {
            let targets_removed_state = removed_scxml_ids.contains(&route.target_scxml_id);
            let originates_from_removed_child =
                removed_state_info.iter().any(|(scxml_id, ancestors)| {
                    !scxml_id.is_empty()
                        && route.event.starts_with(&format!("{scxml_id}."))
                        && ancestors.contains(&state_id)
                });
            !targets_removed_state && !originates_from_removed_child
        });
    }

    // Normal slot declarations point at the owning state's SCXML id. Clean
    // those eagerly for incremental deletions. Inherited-slot ownership is
    // still rebuilt through the full-sync fallback used by the frontend when
    // deleting a slot-bearing state.
    let slot_declaration_count_before = workflow.slot_declarations.len();
    workflow
        .slot_declarations
        .retain(|slot| !removed_scxml_ids.contains(&slot.state));
    let slot_declarations_changed =
        workflow.slot_declarations.len() != slot_declaration_count_before;

    workflow.states.retain(|state| !removed.contains(&state.id));

    if workflow
        .initial_state_id
        .as_ref()
        .is_some_and(|id| removed.contains(id))
    {
        let next_root = workflow
            .states
            .iter()
            .find(|state| state.parent_id.is_none())
            .map(|state| (state.id.clone(), state.scxml_id.clone()));
        workflow.initial_state_id = next_root.as_ref().map(|(id, _)| id.clone());
        workflow.initial_scxml_state_id = next_root.map(|(_, scxml_id)| scxml_id);
    }

    let remaining_ids = workflow
        .states
        .iter()
        .map(|state| state.id.clone())
        .collect::<HashSet<_>>();
    let first_child_by_parent = workflow
        .states
        .iter()
        .filter_map(|state| {
            state.parent_id.as_ref().map(|parent_id| {
                (
                    parent_id.clone(),
                    (state.id.clone(), state.scxml_id.clone()),
                )
            })
        })
        .fold(HashMap::new(), |mut acc, (parent_id, child)| {
            acc.entry(parent_id).or_insert(child);
            acc
        });
    let mut parent_initial_updates = Vec::new();
    for parent in workflow.states.iter_mut() {
        let invalid_initial = parent
            .initial_child_id
            .as_ref()
            .is_some_and(|id| !remaining_ids.contains(id));
        if !invalid_initial {
            continue;
        }

        let replacement = first_child_by_parent.get(&parent.id).cloned();
        parent.initial_child_id = replacement.as_ref().map(|(id, _)| id.clone());
        parent.initial_child_scxml_id = replacement.map(|(_, scxml_id)| scxml_id);
        parent_initial_updates.push(parent.id.clone());
    }

    let root_initial = workflow.initial_state_id.clone();
    let parent_initials = workflow
        .states
        .iter()
        .filter_map(|state| {
            state
                .initial_child_id
                .as_ref()
                .map(|child_id| (state.id.clone(), child_id.clone()))
        })
        .collect::<Vec<_>>();
    for state in workflow.states.iter_mut() {
        let should_be_initial = if let Some(parent_id) = state.parent_id.as_ref() {
            parent_initials.iter().any(|(candidate_parent, child_id)| {
                candidate_parent == parent_id && child_id == &state.id
            })
        } else {
            root_initial.as_ref() == Some(&state.id)
        };
        state.is_initial = should_be_initial;
    }

    let mut changed_state_ids = removed
        .iter()
        .map(|id| id.as_str().to_string())
        .collect::<Vec<_>>();
    changed_state_ids.extend(
        parent_initial_updates
            .into_iter()
            .map(|id| id.as_str().to_string()),
    );
    changed_state_ids.sort();
    changed_state_ids.dedup();
    provenance_changed_transition_ids.extend(removed_transition_ids);
    provenance_changed_transition_ids.sort();
    provenance_changed_transition_ids.dedup();

    Ok(WorkflowCommandChanges {
        changed_state_ids,
        changed_transition_ids: provenance_changed_transition_ids,
        slot_declarations_changed,
        index_changed: true,
        ..WorkflowCommandChanges::default()
    })
}

fn update_state_editor_position(
    workflow: &mut Workflow,
    index: &WorkflowIndex,
    state_id: String,
    x: f64,
    y: f64,
) -> Result<WorkflowCommandChanges, String> {
    let id = StateId::from(state_id);
    let position = index
        .state_position(&id)
        .ok_or_else(|| format!("Unknown state '{id}'"))?;
    update_editor_position(&mut workflow.states[position], x, y);

    Ok(WorkflowCommandChanges {
        changed_state_ids: vec![id.as_str().to_string()],
        omit_state_patch: true,
        ..WorkflowCommandChanges::default()
    })
}

fn replace_state_editor_positions(
    workflow: &mut Workflow,
    index: &WorkflowIndex,
    state_id: String,
    positions: Vec<crate::core::model::EditorPositionDto>,
) -> Result<WorkflowCommandChanges, String> {
    let id = StateId::from(state_id);
    let state_position = index
        .state_position(&id)
        .ok_or_else(|| format!("Unknown state '{id}'"))?;

    let next_positions = positions
        .into_iter()
        .map(|position| EditorPosition {
            x: position.x,
            y: position.y,
            instance_id: position.instance_id,
            clone_type: position.clone_type,
        })
        .collect::<Vec<_>>();

    let primary = next_positions
        .iter()
        .find(|position| position.clone_type.is_none())
        .or_else(|| next_positions.first())
        .cloned();

    let editor = &mut workflow.states[state_position].editor;
    if let Some(primary) = primary {
        editor.x = primary.x;
        editor.y = primary.y;
    }
    editor.positions = next_positions;

    Ok(WorkflowCommandChanges {
        changed_state_ids: vec![id.as_str().to_string()],
        omit_state_patch: true,
        ..WorkflowCommandChanges::default()
    })
}

fn set_state_source(
    workflow: &mut Workflow,
    index: &WorkflowIndex,
    state_id: String,
    source: Option<String>,
) -> Result<WorkflowCommandChanges, String> {
    let id = StateId::from(state_id);
    let position = index
        .state_position(&id)
        .ok_or_else(|| format!("Unknown state '{id}'"))?;
    workflow.states[position].source = source;
    Ok(WorkflowCommandChanges {
        changed_state_ids: vec![id.as_str().to_string()],
        ..WorkflowCommandChanges::default()
    })
}

/// Apply one grouped logical operation to selected *individual* sources.
/// The group itself is never a semantic transition. Legacy multi-source
/// records are split only if the selected sources are a strict subset; the
/// untouched sources preserve their original transition id and position.
fn edit_transition_members(
    workflow: &mut Workflow,
    index: &WorkflowIndex,
    members: Vec<TransitionMemberDto>,
    target_state_id: Option<String>,
) -> Result<WorkflowCommandChanges, String> {
    if members.is_empty() {
        return Err("Select at least one transition".into());
    }
    let new_target = target_state_id
        .map(|raw| {
            let target = StateId::from(raw.as_str());
            let name = index.state(workflow, &target)
                .ok_or_else(|| format!("Unknown transition target '{target}'"))?
                .scxml_id.clone();
            Ok::<_, String>((target, name))
        })
        .transpose()?;

    let mut selected = HashMap::<TransitionId, HashSet<(StateId, String)>>::new();
    for member in members {
        let transition_id = TransitionId::from(member.transition_id.trim());
        let source_id = StateId::from(member.source_state_id.trim());
        let transition = index.transition(workflow, &transition_id)
            .ok_or_else(|| format!("Unknown transition '{transition_id}'"))?;
        if transition.target_state_id.is_none() {
            return Err(format!("Targetless event transition '{transition_id}' cannot be redirected or deleted here"));
        }
        let handle = if transition.logical_sources.is_empty() {
            if transition.source_state_id != source_id {
                return Err(format!(
                    "Transition '{transition_id}' has no logical source '{source_id}'"
                ));
            }
            String::new()
        } else {
            let matches = transition.logical_sources.iter()
                .filter(|source| source.state_id == source_id &&
                    member.source_handle.as_deref().map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map_or(true, |requested| source.handle == requested))
                .collect::<Vec<_>>();
            if matches.is_empty() {
                return Err(format!(
                    "Transition '{transition_id}' has no logical source '{source_id}' with the requested handle"
                ));
            }
            if matches.len() != 1 {
                return Err(format!(
                    "Transition '{transition_id}' needs a sourceHandle to select one of several handles on '{source_id}'"
                ));
            }
            matches[0].handle.clone()
        };
        if !selected.entry(transition_id).or_default().insert((source_id, handle)) {
            return Err("Duplicate transition selection".into());
        }
    }

    let mut candidate = workflow.clone();
    let mut used_ids = candidate.transitions.iter()
        .map(|transition| transition.id.as_str().to_string())
        .collect::<HashSet<_>>();
    let mut changed_ids = Vec::new();
    let mut next = Vec::with_capacity(candidate.transitions.len());
    for transition in candidate.transitions.drain(..) {
        let Some(selected_sources) = selected.get(&transition.id) else {
            next.push(transition);
            continue;
        };
        changed_ids.push(transition.id.as_str().to_string());
        let remaining = transition.logical_sources.iter()
            .filter(|source| !selected_sources.contains(&(source.state_id.clone(), source.handle.clone())))
            .cloned().collect::<Vec<_>>();
        let selected_members = transition.logical_sources.iter()
            .filter(|source| selected_sources.contains(&(source.state_id.clone(), source.handle.clone())))
            .cloned().collect::<Vec<_>>();
        if !remaining.is_empty() {
            // Keep the original transition and id for the unaffected routes.
            let mut retained = transition.clone();
            retained.logical_sources = remaining;
            next.push(retained);
            if let Some((target, name)) = new_target.as_ref() {
                let mut redirected = transition.clone();
                redirected.logical_sources = selected_members;
                redirected.target_state_id = Some(target.clone());
                redirected.target_scxml_id = name.clone();
                redirected.target_instance_id = None;
                let base = format!("{}__redirect", transition.id);
                let mut id = base.clone();
                let mut counter = 2;
                while !used_ids.insert(id.clone()) {
                    id = format!("{base}_{counter}");
                    counter += 1;
                }
                redirected.id = TransitionId::from(id.as_str());
                changed_ids.push(id);
                next.push(redirected);
            }
        } else if let Some((target, name)) = new_target.as_ref() {
            let mut redirected = transition;
            redirected.target_state_id = Some(target.clone());
            redirected.target_scxml_id = name.clone();
            redirected.target_instance_id = None;
            next.push(redirected);
        }
        // No target means deletion, and no unselected logical sources remain.
    }
    candidate.transitions = next;
    changed_ids.extend(recalculate_transition_owners(&mut candidate)?);

    // If two source instances emit the same unguarded SCXML event from the
    // same owner, they cannot be dispatched to different targets merely by
    // adding visual exit points. Reject rather than silently change behavior.
    // Guarded conditional alternatives are not covered by this check.
    if new_target.is_some() {
        let changed_set = changed_ids.iter().map(String::as_str).collect::<HashSet<_>>();
        for (index, left) in candidate.transitions.iter().enumerate() {
            for right in candidate.transitions.iter().skip(index + 1) {
                if (changed_set.contains(left.id.as_str()) || changed_set.contains(right.id.as_str()))
                    && left.source_state_id == right.source_state_id
                    && left.event == right.event
                    && left.condition == right.condition
                    && left.target_state_id != right.target_state_id
                {
                    return Err(format!(
                        "Cannot independently redirect sources sharing SCXML event '{}' on '{}'; source-specific event dispatch is required",
                        left.event, left.source_state_id
                    ));
                }
            }
        }
    }
    *workflow = candidate;
    Ok(WorkflowCommandChanges {
        changed_transition_ids: changed_ids,
        index_changed: true,
        ..WorkflowCommandChanges::default()
    })
}

/// Reorder only one logical source's transitions, without changing relative
/// order of any other source. The authoritative SCXML owner may be a container;
/// the document vector's order is what the serializer uses within each owner.
fn reorder_source_transitions(
    workflow: &mut Workflow,
    index: &WorkflowIndex,
    source_state_id: String,
    transition_ids: Vec<String>,
) -> Result<WorkflowCommandChanges, String> {
    let source = StateId::from(source_state_id.as_str());
    index
        .state(workflow, &source)
        .ok_or_else(|| format!("Unknown transition source '{source}'"))?;

    let positions = workflow
        .transitions
        .iter()
        .enumerate()
        .filter_map(|(position, transition)| {
            let from_source = if transition.logical_sources.is_empty() {
                transition.source_state_id == source
            } else {
                transition.logical_sources.iter().any(|item| item.state_id == source)
            };
            from_source.then_some(position)
        })
        .collect::<Vec<_>>();

    let current_ids = positions
        .iter()
        .map(|position| workflow.transitions[*position].id.as_str().to_string())
        .collect::<Vec<_>>();
    let requested = transition_ids
        .iter()
        .map(|id| id.trim().to_string())
        .collect::<Vec<_>>();
    let requested_set = requested.iter().cloned().collect::<HashSet<_>>();
    let current_set = current_ids.iter().cloned().collect::<HashSet<_>>();
    if requested.len() != current_ids.len()
        || requested_set.len() != requested.len()
        || requested_set != current_set
    {
        return Err(format!(
            "Transition reordering for '{source}' must include each of its transitions exactly once"
        ));
    }
    // A legacy combined exit belongs to several logical sources. Reordering
    // it in only one source could silently change another source's priority.
    // Such transitions must first be split explicitly by the edit operation.
    if positions.iter().any(|position| workflow.transitions[*position].logical_sources.len() > 1) {
        return Err(format!(
            "Shared transition for '{source}' must be split before reordering"
        ));
    }
    if current_ids == requested {
        return Ok(WorkflowCommandChanges::default());
    }

    let transitions_by_id = positions
        .iter()
        .map(|position| {
            let transition = &workflow.transitions[*position];
            (transition.id.as_str().to_string(), transition.clone())
        })
        .collect::<HashMap<_, _>>();
    for (position, id) in positions.into_iter().zip(requested.iter()) {
        workflow.transitions[position] = transitions_by_id[id].clone();
    }
    Ok(WorkflowCommandChanges {
        changed_transition_ids: requested,
        transition_order_changed: true,
        index_changed: true,
        ..WorkflowCommandChanges::default()
    })
}

fn replace_targeted_transitions(
    workflow: &mut Workflow,
    index: &WorkflowIndex,
    source_state_id: String,
    transitions: Vec<TargetedTransitionCommandDto>,
) -> Result<WorkflowCommandChanges, String> {
    let source_id = StateId::from(source_state_id);
    index
        .state(workflow, &source_id)
        .ok_or_else(|| format!("Unknown transition source state '{source_id}'"))?;

    // Work transactionally because recalculating logical transition ownership
    // can discover invalid parent/provenance combinations. The frontend sends a
    // logical source; Rust owns where that transition is serialized in SCXML.
    let original_positions = workflow.transitions.iter().enumerate()
        .map(|(position, transition)| (transition.id.clone(), position))
        .collect::<HashMap<_, _>>();
    let mut candidate = workflow.clone();
    let mut changed_transition_ids = Vec::new();
    let mut retained = Vec::with_capacity(candidate.transitions.len());

    for mut existing in candidate.transitions.drain(..) {
        // Targetless behavior exits/sent events are not represented by editor
        // transition edges and must survive targeted transition replacement.
        if existing.target_state_id.is_none() {
            retained.push(existing);
            continue;
        }

        let logical_source_match = existing
            .logical_sources
            .iter()
            .any(|logical| logical.state_id == source_id);
        let legacy_direct_match =
            existing.logical_sources.is_empty() && existing.source_state_id == source_id;

        if logical_source_match {
            changed_transition_ids.push(existing.id.as_str().to_string());
            existing
                .logical_sources
                .retain(|logical| logical.state_id != source_id);
            if !existing.logical_sources.is_empty() {
                retained.push(existing);
            }
            continue;
        }

        if legacy_direct_match {
            changed_transition_ids.push(existing.id.as_str().to_string());
            continue;
        }

        retained.push(existing);
    }
    candidate.transitions = retained;

    let preserved_ids = candidate
        .transitions
        .iter()
        .map(|transition| transition.id.clone())
        .collect::<HashSet<_>>();
    let candidate_index = WorkflowIndex::new(&candidate);
    let mut seen_ids = HashSet::new();

    for transition in transitions {
        let transition_id = TransitionId::from(transition.id.trim());
        if transition_id.as_str().is_empty() {
            return Err("Transition id must not be empty".to_string());
        }
        if !seen_ids.insert(transition_id.clone()) {
            return Err(format!(
                "Duplicate replacement transition id '{transition_id}'"
            ));
        }
        if preserved_ids.contains(&transition_id) {
            return Err(format!(
                "Transition id '{transition_id}' is already used by another semantic transition"
            ));
        }

        let target_id = StateId::from(transition.target_state_id);
        let target_scxml_id = candidate_index
            .state(&candidate, &target_id)
            .ok_or_else(|| format!("Unknown transition target state '{target_id}'"))?
            .scxml_id
            .clone();
        let raw_event = transition.event.trim().to_string();
        let source_handle = if transition.source_handle.trim().is_empty() {
            raw_event
                .rsplit_once('.')
                .map(|(_, handle)| handle)
                .unwrap_or(raw_event.as_str())
                .to_string()
        } else {
            transition.source_handle.trim().to_string()
        };

        candidate.transitions.push(Transition {
            id: transition_id.clone(),
            // Start at the logical source. recalculate_transition_owners() will
            // hoist this to the correct Compound/Parallel SCXML owner.
            source_state_id: source_id.clone(),
            target_state_id: Some(target_id),
            target_scxml_id,
            logical_sources: vec![TransitionSource {
                state_id: source_id.clone(),
                handle: source_handle.clone(),
            }],
            event: if raw_event.is_empty() {
                source_handle
            } else {
                raw_event
            },
            condition: transition.condition,
            assignments: transition
                .assignments
                .into_iter()
                .map(|assignment| Assignment {
                    location: assignment.location,
                    expression: assignment.expression,
                })
                .collect(),
            sent_events: Vec::new(),
            target_instance_id: transition.target_instance_id,
        });
        changed_transition_ids.push(transition_id.as_str().to_string());
    }

    // Editing an existing transition retains its previous SCXML priority.
    // Genuinely new transitions (without a previous id) are appended; an edit
    // must not move a high-priority guarded transition behind its fallback.
    candidate.transitions.sort_by_key(|transition| {
        original_positions.get(&transition.id).copied().unwrap_or(usize::MAX)
    });

    changed_transition_ids.extend(recalculate_transition_owners(&mut candidate)?);
    changed_transition_ids.sort();
    changed_transition_ids.dedup();
    *workflow = candidate;

    Ok(WorkflowCommandChanges {
        changed_transition_ids,
        index_changed: true,
        ..WorkflowCommandChanges::default()
    })
}

#[cfg(test)]
mod tests {
    use crate::core::document::{WorkflowCommandDto, WorkflowDocumentStore};
    use crate::core::model::Workflow;
    use crate::core::scxml::{parse_scxml, serialize_scxml};

    #[test]
    fn slot_snapshot_retains_reopened_resources_without_changing_document_metadata() {
        let original = parse_scxml(
            r##"<scxml initial="Root" name="Parent">
            <datamodel><data id="count" type="integer" expr="0"/>
                <data id="#_SLOTS"><slots><slot xpath="/manual"/></slots></data>
            </datamodel>
            <state id="Root" initial="Child">
                <metadata><editor:position instance="root" x="10.5" y="20"/>
                    <editor:position instance="copy" clone="reference" x="-4" y="6"/>
                </metadata>
                <datamodel><data id="text" type="String" expr="'keep'"/></datamodel>
                <onentry><assign location="count" expr="1"/></onentry>
                <transition event="Child.success" target="End" cond="count &gt; 0"/>
                <state id="Child" src="${BEH}/child.xml">
                    <metadata><editor:position x="80" y="90"/></metadata>
                </state>
            </state><final id="End"/>
        </scxml>"##,
        )
        .unwrap();
        let original_dto = original.to_dto();
        let store = WorkflowDocumentStore::default();
        store.replace(original).unwrap();
        let command = serde_json::from_value(serde_json::json!({
            "type": "replaceSlotsSnapshot",
            "states": [{"stateId": "state-1", "stateName": "Root",
                        "inputSlots": [{"key": "Model", "path": "/manual", "typeName": "Object"}],
                        "outputSlots": [{"key": "Own", "path": "/local", "inherited": true,
                                         "inheritedState": "Ancestor", "inheritedXpath": "/outer"}]}],
            "extraSlotDeclarations": [
                {"xpath": "/manual"},
                {"xpath": "needed"},
                {"key": "", "state": "", "xpath": " /needed "},
                {"xpath": "/"},
                {"key": "Detached", "xpath": "/key-only"},
                {"state": "Root", "xpath": "/state-only"},
                {"key": "Model", "state": "Root", "xpath": "/manual"},
                {"key": "Own", "state": "Ancestor", "xpath": "/outer", "inherited": true},
                {"key": "Invalid", "state": "Root", "xpath": " "},
                {"xpath": ""},
                {"xpath": "/invalid-inherit", "inherited": true}
            ]
        })).unwrap();
        let result = store.apply(Some(1), command).unwrap();
        let declarations = serde_json::json!([
            {"key": "Model", "state": "Root", "xpath": "/manual", "inherited": false},
            {"key": "Own", "state": "Ancestor", "xpath": "/outer", "inherited": true},
            {"key": "", "state": "", "xpath": "/manual", "inherited": false},
            {"key": "", "state": "", "xpath": "/needed", "inherited": false},
            {"key": "", "state": "", "xpath": "/", "inherited": false},
            {"key": "Detached", "state": "", "xpath": "/key-only", "inherited": false},
            {"key": "", "state": "Root", "xpath": "/state-only", "inherited": false}
        ]);
        assert_eq!(result.revision, 2);
        assert_eq!(
            serde_json::to_value(result.patch.slot_declarations.unwrap()).unwrap(),
            declarations
        );
        let snapshot = store.snapshot().unwrap().unwrap();
        assert_eq!(snapshot.revision, 2);
        assert_eq!(
            serde_json::to_value(&snapshot.workflow.slot_declarations).unwrap(),
            declarations
        );
        assert_eq!(snapshot.workflow.states[0].input_slots[0].key, "Model");
        assert_eq!(
            snapshot.workflow.states[0].output_slots[0]
                .inherited
                .as_deref(),
            Some("/outer")
        );
        let mut expected_dto = original_dto;
        expected_dto.states[0].input_slots = snapshot.workflow.states[0].input_slots.clone();
        expected_dto.states[0].output_slots = snapshot.workflow.states[0].output_slots.clone();
        expected_dto.slot_declarations = snapshot.workflow.slot_declarations.clone();
        assert_eq!(
            serde_json::to_value(&snapshot.workflow).unwrap(),
            serde_json::to_value(expected_dto).unwrap()
        );

        let xml = serialize_scxml(&Workflow::from_dto(snapshot.workflow).unwrap()).unwrap();
        let reopened = parse_scxml(&xml).unwrap();
        assert_eq!(
            serde_json::to_value(reopened.to_dto().slot_declarations).unwrap(),
            declarations
        );
        store.replace(reopened).unwrap();
        let command: WorkflowCommandDto = serde_json::from_value(serde_json::json!({
            "type": "replaceSlotsSnapshot", "extraSlotDeclarations": declarations
        }))
        .unwrap();
        let result = store.apply(Some(3), command).unwrap();
        assert_eq!(result.revision, 4);
        assert_eq!(
            serde_json::to_value(result.patch.slot_declarations.unwrap()).unwrap(),
            declarations
        );
        let after = store.snapshot().unwrap().unwrap();
        assert_eq!(
            serialize_scxml(&Workflow::from_dto(after.workflow).unwrap()).unwrap(),
            xml
        );
    }
}
