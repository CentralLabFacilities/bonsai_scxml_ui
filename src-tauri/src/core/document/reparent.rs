use std::collections::{HashMap, HashSet};

use crate::core::editor_export::build_inserted_state;
use crate::core::editor_export::types::EditorExportNodeDto;
use crate::core::model::{
    EditorMetadata, EditorPosition, State, StateId, StateKind, Transition, TransitionId, Workflow, WorkflowIndex,
};
use crate::core::transitions::events::scxml_transition_event;

use super::commands::WorkflowCommandChanges;
use super::types::{ParallelLaneEditorPatchDto, ParallelLaneMoveContextDto};

pub(super) fn update_editor_position(state: &mut State, x: f64, y: f64) {
    state.editor.x = x;
    state.editor.y = y;

    if let Some(primary) = state
        .editor
        .positions
        .iter_mut()
        .find(|position| position.clone_type.is_none())
    {
        primary.x = x;
        primary.y = y;
    } else {
        state.editor.positions.insert(
            0,
            EditorPosition {
                x,
                y,
                instance_id: None,
                clone_type: None,
            },
        );
    }
}

pub(super) fn normalize_initial_scope(
    workflow: &mut Workflow,
    parent_id: Option<&StateId>,
    select_single_if_missing: bool,
) -> Vec<String> {
    let child_positions = workflow
        .states
        .iter()
        .enumerate()
        .filter_map(|(position, state)| (state.parent_id.as_ref() == parent_id).then_some(position))
        .collect::<Vec<_>>();

    let current_initial = if let Some(parent_id) = parent_id {
        workflow
            .states
            .iter()
            .find(|state| &state.id == parent_id)
            .and_then(|parent| parent.initial_child_id.clone())
    } else {
        workflow.initial_state_id.clone()
    };

    let is_direct_child = |id: &StateId| {
        child_positions
            .iter()
            .any(|position| workflow.states[*position].id == *id)
    };

    let flagged_initial = child_positions
        .iter()
        .map(|position| &workflow.states[*position])
        .find(|state| state.is_initial)
        .map(|state| state.id.clone());
    let had_initial = current_initial.is_some() || flagged_initial.is_some();
    let selected_id = current_initial
        .filter(|id| is_direct_child(id))
        .or(flagged_initial)
        .or_else(|| {
            (had_initial || (select_single_if_missing && child_positions.len() == 1))
                .then(|| {
                    child_positions
                        .first()
                        .map(|position| workflow.states[*position].id.clone())
                })
                .flatten()
        });

    let selected_scxml_id = selected_id.as_ref().and_then(|selected_id| {
        child_positions
            .iter()
            .map(|position| &workflow.states[*position])
            .find(|state| state.id == *selected_id)
            .map(|state| state.scxml_id.clone())
    });

    let mut changed = Vec::new();
    for position in child_positions {
        let state = &mut workflow.states[position];
        let should_be_initial = selected_id.as_ref() == Some(&state.id);
        if state.is_initial != should_be_initial {
            state.is_initial = should_be_initial;
            changed.push(state.id.as_str().to_string());
        }
    }

    if let Some(parent_id) = parent_id {
        if let Some(parent) = workflow
            .states
            .iter_mut()
            .find(|state| &state.id == parent_id)
        {
            if parent.initial_child_id != selected_id
                || parent.initial_child_scxml_id != selected_scxml_id
            {
                parent.initial_child_id = selected_id;
                parent.initial_child_scxml_id = selected_scxml_id;
                changed.push(parent.id.as_str().to_string());
            }
        }
    } else {
        workflow.initial_state_id = selected_id;
        workflow.initial_scxml_state_id = selected_scxml_id;
    }

    changed
}

fn is_state_within(
    workflow: &Workflow,
    index: &WorkflowIndex,
    state_id: &StateId,
    ancestor_id: &StateId,
) -> bool {
    state_id == ancestor_id || index.is_ancestor_of(workflow, ancestor_id, state_id)
}

fn has_parallel_scope(workflow: &Workflow, index: &WorkflowIndex, state_id: &StateId) -> bool {
    let mut current = index.parent_of(workflow, state_id);
    let mut visited = HashSet::new();
    while let Some(parent_id) = current {
        if !visited.insert(parent_id.clone()) {
            return true;
        }
        let Some(parent) = index.state(workflow, parent_id) else {
            return true;
        };
        if matches!(parent.kind, StateKind::Parallel | StateKind::ParallelLane) {
            return true;
        }
        current = parent.parent_id.as_ref();
    }
    false
}

/// Return the region directly under a Parallel that contains `state_id`.
/// The region can be a lane wrapper or a flattened semantic lane state.
fn parallel_region_of(
    workflow: &Workflow,
    index: &WorkflowIndex,
    state_id: &StateId,
    parallel_id: &StateId,
) -> Option<StateId> {
    let mut current = state_id.clone();
    let mut visited = HashSet::new();
    while visited.insert(current.clone()) {
        let parent_id = index.parent_of(workflow, &current)?;
        if parent_id == parallel_id {
            return Some(current);
        }
        current = parent_id.clone();
    }
    None
}

fn transition_owner_for_logical_source(
    workflow: &Workflow,
    index: &WorkflowIndex,
    source_id: &StateId,
    target_id: Option<&StateId>,
) -> Result<StateId, String> {
    let source = index
        .state(workflow, source_id)
        .ok_or_else(|| format!("Unknown logical transition source '{source_id}'"))?;

    let mut owner = source_id.clone();
    let mut current = source.parent_id.clone();
    let mut visited = HashSet::new();

    while let Some(parent_id) = current {
        if !visited.insert(parent_id.clone()) {
            return Err(format!(
                "Parent cycle while resolving transition owner for '{}'",
                source.scxml_id
            ));
        }

        let parent = index
            .state(workflow, &parent_id)
            .ok_or_else(|| format!("Unknown transition ancestor '{parent_id}'"))?;
        let target_inside = target_id
            .is_some_and(|target| is_state_within(workflow, index, target, &parent_id));
        match parent.kind {
            StateKind::Compound if !target_inside => {
                owner = parent_id.clone();
            }
            StateKind::Parallel => {
                let source_region = parallel_region_of(workflow, index, source_id, &parent_id);
                if target_inside {
                    // A transition may stay within a lane, but must not jump
                    // into another active region of the same Parallel.
                    let target_region = target_id
                        .and_then(|target| parallel_region_of(workflow, index, target, &parent_id));
                    if source_region.is_some()
                        && target_region.is_some()
                        && source_region != target_region
                    {
                        return Err(format!(
                            "Transition from '{}' crosses lanes of Parallel '{}'",
                            source.scxml_id, parent.scxml_id
                        ));
                    }
                } else {
                    // The exit belongs to the originating lane, not to the
                    // Parallel itself. A lane can be a wrapper or flattened
                    // to its single semantic child in the editor export.
                    owner = source_region.unwrap_or_else(|| parent_id.clone());
                }
            }
            _ => {}
        }
        current = parent.parent_id.clone();
    }

    Ok(owner)
}

/// Recalculate source ownership without merging different user-authored routes.
/// Existing legacy multi-source records are kept when they still share one
/// SCXML owner and event. If a reparent makes those sources incompatible, split
/// the record next to its original position, retaining the original id for the
/// first route and allocating stable collision-free ids for the others.
pub(super) fn recalculate_transition_owners(
    workflow: &mut Workflow,
) -> Result<Vec<String>, String> {
    let index = WorkflowIndex::new(workflow);
    let mut used_ids = workflow
        .transitions
        .iter()
        .map(|transition| transition.id.as_str().to_string())
        .collect::<HashSet<_>>();
    let mut changed = Vec::new();
    let mut next = Vec::with_capacity(workflow.transitions.len());

    for transition in &workflow.transitions {
        // Targetless Nop/<send> forwarding is not a boundary exit. Do not
        // hoist its event to a container when unrelated hierarchy changes.
        if transition.logical_sources.is_empty()
            || (transition.target_state_id.is_none() && transition.target_scxml_id.is_empty())
        {
            next.push(transition.clone());
            continue;
        }

        let mut groups: Vec<(StateId, String, Vec<crate::core::model::TransitionSource>)> =
            Vec::new();
        for logical_source in &transition.logical_sources {
            let source = index
                .state(workflow, &logical_source.state_id)
                .ok_or_else(|| {
                    format!(
                        "Unknown logical transition source '{}'",
                        logical_source.state_id
                    )
                })?;
            let owner = transition_owner_for_logical_source(
                workflow,
                &index,
                &logical_source.state_id,
                transition.target_state_id.as_ref(),
            )?;
            let event = scxml_transition_event(&logical_source.handle, &source.scxml_id);
            if let Some(group) = groups
                .iter_mut()
                .find(|(current_owner, current_event, _)| {
                    *current_owner == owner && *current_event == event
                })
            {
                group.2.push(logical_source.clone());
            } else {
                groups.push((owner, event, vec![logical_source.clone()]));
            }
        }

        for (group_index, (owner, event, sources)) in groups.into_iter().enumerate() {
            let mut updated = transition.clone();
            if group_index > 0 {
                let base = format!("{}__split{group_index}", transition.id);
                let mut id = base.clone();
                let mut suffix = 2;
                while !used_ids.insert(id.clone()) {
                    id = format!("{base}_{suffix}");
                    suffix += 1;
                }
                updated.id = TransitionId::from(id.as_str());
                changed.push(id);
            }
            updated.source_state_id = owner;
            updated.event = event;
            updated.logical_sources = sources;
            if updated.source_state_id != transition.source_state_id
                || updated.event != transition.event
                || updated.logical_sources != transition.logical_sources
            {
                changed.push(updated.id.as_str().to_string());
            }
            next.push(updated);
        }
    }

    workflow.transitions = next;
    Ok(changed)
}

fn lane_state_name(context: &ParallelLaneMoveContextDto) -> String {
    let lane = State::from_dto(build_inserted_state(&context.lane));
    lane.scxml_id
}

fn lane_parallel_id(context: &ParallelLaneMoveContextDto) -> Result<StateId, String> {
    if context.lane.node_type != "parallelLane" {
        return Err(format!(
            "Editor lane '{}' is not a Parallel lane",
            context.lane.id
        ));
    }
    let parent_id = context
        .lane
        .parent_id
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| format!("Parallel lane '{}' has no parent Parallel", context.lane.id))?;
    Ok(StateId::from(parent_id))
}

fn lane_member_ids(context: &ParallelLaneMoveContextDto) -> Result<Vec<StateId>, String> {
    let mut seen = HashSet::new();
    let mut members = Vec::new();
    for raw_id in &context.member_state_ids {
        let id = StateId::from(raw_id.as_str());
        if id.as_str().is_empty() {
            continue;
        }
        if !seen.insert(id.clone()) {
            return Err(format!(
                "Parallel lane '{}' contains duplicate state '{}'",
                context.lane.id, id
            ));
        }
        members.push(id);
    }
    Ok(members)
}

pub(super) fn reconcile_parallel_lane(
    workflow: &mut Workflow,
    context: &ParallelLaneMoveContextDto,
) -> Result<(Vec<String>, ParallelLaneEditorPatchDto), String> {
    let members = lane_member_ids(context)?;
    // A Parallel child <state> is already a compound state when it contains
    // more than one child. Do not insert a second, synthetic <state> between
    // the region and its children. Older versions created an extra lane_N
    // state; only remove one if the editor explicitly identifies it as the
    // automatic lane wrapper.

    let lane_id = StateId::from(context.lane.id.as_str());
    if lane_id.as_str().is_empty() {
        return Err("Parallel lane id must not be empty".into());
    }
    let parallel_id = lane_parallel_id(context)?;
    if members.iter().any(|member_id| member_id == &lane_id) {
        return Err(format!(
            "Parallel lane '{}' cannot contain itself",
            context.lane.id
        ));
    }

    let parallel = workflow
        .states
        .iter()
        .find(|state| state.id == parallel_id)
        .ok_or_else(|| format!("Unknown parent Parallel '{}'", parallel_id))?;
    if parallel.kind != StateKind::Parallel {
        return Err(format!(
            "Parallel lane '{}' parent '{}' is not a Parallel state",
            context.lane.id, parallel.scxml_id
        ));
    }

    let mut changed = Vec::new();
    let mut wrapper_initial = None;
    if let Some(wrapper_node) = context.wrapper.as_ref() {
        if wrapper_node.node_type != "compound"
            || wrapper_node.parent_id.as_deref() != Some(context.lane.id.as_str())
        {
            return Err(format!(
                "Automatic wrapper '{}' must be a direct Compound child of lane '{}'",
                wrapper_node.id, context.lane.id
            ));
        }
        let wrapper_id = StateId::from(wrapper_node.id.as_str());
        if let Some(wrapper_position) = workflow
            .states
            .iter()
            .position(|state| state.id == wrapper_id)
        {
            let wrapper = &workflow.states[wrapper_position];
            if wrapper.kind != StateKind::Compound || wrapper.parent_id.as_ref() != Some(&lane_id) {
                return Err(format!(
                    "Lane wrapper '{}' has unexpected semantic ownership",
                    wrapper_node.id
                ));
            }
            if workflow.transitions.iter().any(|transition| {
                transition.source_state_id == wrapper_id
                    || transition.target_state_id.as_ref() == Some(&wrapper_id)
                    || transition
                        .logical_sources
                        .iter()
                        .any(|source| source.state_id == wrapper_id)
            }) {
                // Do not silently discard transitions belonging to a state.
                return Err(format!(
                    "Cannot unwrap automatic lane state '{}' while it owns transitions",
                    wrapper_node.id
                ));
            }
            if workflow.states.iter().any(|state| {
                state.parent_id.as_ref() == Some(&wrapper_id) && !members.contains(&state.id)
            }) {
                return Err(format!(
                    "Cannot unwrap lane state '{}': it contains children not listed in the lane",
                    wrapper_node.id
                ));
            }
            if !wrapper.on_entry.is_empty()
                || !wrapper.on_exit.is_empty()
                || !wrapper.events.is_empty()
                || !wrapper.parameters.is_empty()
                || !wrapper.input_slots.is_empty()
                || !wrapper.output_slots.is_empty()
            {
                return Err(format!(
                    "Cannot unwrap lane state '{}': it contains semantic actions or data",
                    wrapper_node.id
                ));
            }
            wrapper_initial = wrapper.initial_child_id.clone();
            let offset_x = wrapper.editor.x;
            let offset_y = wrapper.editor.y;
            workflow.states.remove(wrapper_position);
            changed.push(wrapper_id.as_str().to_string());
            // Preserve absolute placement even for wrappers moved before
            // reconciliation. The editor likewise translates visual members.
            for member in workflow.states.iter_mut().filter(|state| {
                members.contains(&state.id)
                    && (state.parent_id.as_ref() == Some(&wrapper_id)
                        || state.parent_id.as_ref() == Some(&parallel_id))
            }) {
                if member.parent_id.as_ref() == Some(&wrapper_id) {
                    member.parent_id = Some(lane_id.clone());
                }
                member.editor.x += offset_x;
                member.editor.y += offset_y;
                for position in &mut member.editor.positions {
                    position.x += offset_x;
                    position.y += offset_y;
                }
                changed.push(member.id.as_str().to_string());
            }
        } else {
            wrapper_initial = wrapper_node.initial_child_id.as_deref().map(StateId::from);
        }
    }

    for member_id in &members {
        if !workflow.states.iter().any(|state| state.id == *member_id) {
            return Err(format!(
                "Unknown Parallel lane member '{}' in lane '{}'",
                member_id, context.lane.id
            ));
        }
    }

    let lane_scxml_id = lane_state_name(context);
    let flatten = members.len() == 1
        && workflow
            .states
            .iter()
            .find(|state| state.id == members[0])
            .is_some_and(|state| state.scxml_id == lane_scxml_id);

    let existing_lane = workflow.states.iter().position(|state| state.id == lane_id);
    let existing_initial = existing_lane
        .and_then(|position| workflow.states[position].initial_child_id.clone())
        .filter(|id| members.contains(id));
    let flagged_initial = members
        .iter()
        .find(|member_id| {
            workflow
                .states
                .iter()
                .find(|state| state.id == **member_id)
                .is_some_and(|state| state.is_initial)
        })
        .cloned();
    let initial_child_id = wrapper_initial
        .filter(|id| members.contains(id))
        .or(existing_initial)
        .or(flagged_initial)
        .or_else(|| members.first().cloned());

    if flatten {
        if let Some(position) = existing_lane {
            let unexpected_child = workflow.states.iter().find(|state| {
                state.parent_id.as_ref() == Some(&lane_id) && !members.contains(&state.id)
            });
            if let Some(child) = unexpected_child {
                return Err(format!(
                    "Parallel lane '{}' contains semantic child '{}' that is not present in the editor lane context",
                    context.lane.id, child.id
                ));
            }
            if workflow.transitions.iter().any(|transition| {
                transition.source_state_id == lane_id
                    || transition.target_state_id.as_ref() == Some(&lane_id)
            }) {
                return Err(format!(
                    "Flattening Parallel lane '{}' requires transition retargeting",
                    context.lane.id
                ));
            }
            workflow.states.remove(position);
            changed.push(lane_id.as_str().to_string());
        }

        let member_id = &members[0];
        let member = workflow
            .states
            .iter_mut()
            .find(|state| state.id == *member_id)
            .ok_or_else(|| format!("Unknown Parallel lane member '{}'", member_id))?;
        if member.parent_id.as_ref() != Some(&parallel_id) || member.is_initial {
            member.parent_id = Some(parallel_id.clone());
            member.is_initial = false;
            changed.push(member.id.as_str().to_string());
        }
    } else {
        if existing_lane.is_none() {
            let mut lane = State::from_dto(build_inserted_state(&context.lane));
            lane.id = lane_id.clone();
            lane.kind = StateKind::ParallelLane;
            lane.parent_id = Some(parallel_id.clone());
            lane.is_initial = false;
            lane.initial_child_id = None;
            lane.initial_child_scxml_id = None;
            workflow.states.push(lane);
            changed.push(lane_id.as_str().to_string());
        } else if let Some(position) = workflow.states.iter().position(|state| state.id == lane_id)
        {
            let lane = &mut workflow.states[position];
            if lane.kind != StateKind::ParallelLane || lane.parent_id.as_ref() != Some(&parallel_id)
            {
                lane.kind = StateKind::ParallelLane;
                lane.parent_id = Some(parallel_id.clone());
                changed.push(lane_id.as_str().to_string());
            }
        }

        let unexpected_child = workflow.states.iter().find(|state| {
            state.parent_id.as_ref() == Some(&lane_id) && !members.contains(&state.id)
        });
        if let Some(child) = unexpected_child {
            return Err(format!(
                "Parallel lane '{}' contains semantic child '{}' that is not present in the editor lane context",
                context.lane.id, child.id
            ));
        }

        for member_id in &members {
            let member = workflow
                .states
                .iter_mut()
                .find(|state| state.id == *member_id)
                .ok_or_else(|| format!("Unknown Parallel lane member '{}'", member_id))?;
            let should_be_initial = initial_child_id.as_ref() == Some(member_id);
            if member.parent_id.as_ref() != Some(&lane_id) || member.is_initial != should_be_initial
            {
                member.parent_id = Some(lane_id.clone());
                member.is_initial = should_be_initial;
                changed.push(member.id.as_str().to_string());
            }
        }

        let selected_scxml_id = initial_child_id.as_ref().and_then(|selected_id| {
            workflow
                .states
                .iter()
                .find(|state| state.id == *selected_id)
                .map(|state| state.scxml_id.clone())
        });
        let lane = workflow
            .states
            .iter_mut()
            .find(|state| state.id == lane_id)
            .ok_or_else(|| {
                format!(
                    "Parallel lane '{}' disappeared during normalization",
                    lane_id
                )
            })?;
        if lane.initial_child_id != initial_child_id
            || lane.initial_child_scxml_id != selected_scxml_id
        {
            lane.initial_child_id = initial_child_id.clone();
            lane.initial_child_scxml_id = selected_scxml_id;
            changed.push(lane.id.as_str().to_string());
        }
    }

    changed.sort();
    changed.dedup();
    Ok((
        changed,
        ParallelLaneEditorPatchDto {
            lane_id: lane_id.as_str().to_string(),
            parent_parallel_id: parallel_id.as_str().to_string(),
            initial_child_id: initial_child_id.map(|id| id.as_str().to_string()),
            member_state_ids: members.iter().map(|id| id.as_str().to_string()).collect(),
            wrapper_state_id: None,
            wrapper_label: None,
            wrapper_initial_child_id: None,
        },
    ))
}

pub(super) fn reconcile_parallel_lane_command(
    workflow: &mut Workflow,
    context: ParallelLaneMoveContextDto,
) -> Result<WorkflowCommandChanges, String> {
    let mut candidate = workflow.clone();
    let (mut changed_state_ids, lane_patch) = reconcile_parallel_lane(&mut candidate, &context)?;
    let changed_transition_ids = recalculate_transition_owners(&mut candidate)?;
    changed_state_ids.sort();
    changed_state_ids.dedup();
    *workflow = candidate;

    Ok(WorkflowCommandChanges {
        changed_state_ids,
        changed_transition_ids,
        index_changed: true,
        parallel_lane_updates: vec![lane_patch],
        ..WorkflowCommandChanges::default()
    })
}

fn validate_non_parallel_target(
    workflow: &Workflow,
    index: &WorkflowIndex,
    moving_id: &StateId,
    parent_id: Option<&StateId>,
) -> Result<(), String> {
    let Some(parent_id) = parent_id else {
        return Ok(());
    };
    if parent_id == moving_id {
        return Err("A state cannot be its own parent".into());
    }
    let parent = index
        .state(workflow, parent_id)
        .ok_or_else(|| format!("Unknown parent state '{parent_id}'"))?;
    if parent.kind != StateKind::Compound || has_parallel_scope(workflow, index, parent_id) {
        return Err(format!(
            "State '{}' can only be incrementally moved into a non-Parallel Compound",
            index
                .state(workflow, moving_id)
                .map(|state| state.scxml_id.as_str())
                .unwrap_or(moving_id.as_str())
        ));
    }
    if is_state_within(workflow, index, parent_id, moving_id) {
        return Err(format!(
            "Moving '{}' into '{}' would create a parent cycle",
            index
                .state(workflow, moving_id)
                .map(|state| state.scxml_id.as_str())
                .unwrap_or(moving_id.as_str()),
            parent.scxml_id
        ));
    }
    Ok(())
}

fn remove_transitions_for_cross_lane_move(
    workflow: &mut Workflow,
    moved_id: &StateId,
) -> Vec<String> {
    let moved_scxml_id = workflow
        .states
        .iter()
        .find(|state| &state.id == moved_id)
        .map(|state| state.scxml_id.clone())
        .unwrap_or_default();
    let mut changed = Vec::new();
    let mut retained = Vec::with_capacity(workflow.transitions.len());

    for mut transition in workflow.transitions.drain(..) {
        let transition_id = transition.id.as_str().to_string();
        let targets_moved_state = transition.target_state_id.as_ref() == Some(moved_id);
        let directly_owned_by_moved_state = &transition.source_state_id == moved_id;
        let legacy_hoisted_from_moved_state = transition.logical_sources.is_empty()
            && !moved_scxml_id.is_empty()
            && transition.event.starts_with(&format!("{moved_scxml_id}."));
        let source_count_before = transition.logical_sources.len();
        transition
            .logical_sources
            .retain(|source| &source.state_id != moved_id);
        let removed_logical_source = transition.logical_sources.len() != source_count_before;

        if targets_moved_state
            || directly_owned_by_moved_state
            || legacy_hoisted_from_moved_state
            || (removed_logical_source && transition.logical_sources.is_empty())
        {
            changed.push(transition_id);
            continue;
        }

        if removed_logical_source {
            changed.push(transition_id);
        }
        retained.push(transition);
    }

    workflow.transitions = retained;

    if !moved_scxml_id.is_empty() {
        let event_prefix = format!("{moved_scxml_id}.");
        for state in &mut workflow.states {
            state.editor.edge_targets.retain(|route| {
                route.target_scxml_id != moved_scxml_id && !route.event.starts_with(&event_prefix)
            });
        }
    }

    changed
}

pub(super) fn move_editor_state(
    workflow: &mut Workflow,
    index: &WorkflowIndex,
    state_id: String,
    parent_state_id: Option<String>,
    source_lane: Option<ParallelLaneMoveContextDto>,
    target_lane: Option<ParallelLaneMoveContextDto>,
    x: f64,
    y: f64,
) -> Result<WorkflowCommandChanges, String> {
    let id = StateId::from(state_id);
    let state_position = index
        .state_position(&id)
        .ok_or_else(|| format!("Unknown state '{id}'"))?;
    if workflow.states[state_position].kind == StateKind::ParallelLane {
        return Err("Parallel lane helper states are not draggable".into());
    }

    let has_lane_context = source_lane.is_some() || target_lane.is_some();
    if !has_lane_context && has_parallel_scope(workflow, index, &id) {
        return Err(
            "Parallel-scoped states must include Parallel lane context or use the structural editor exporter".into(),
        );
    }

    let next_parent_id = parent_state_id.map(StateId::from);
    let crosses_parallel_lanes = source_lane
        .as_ref()
        .zip(target_lane.as_ref())
        .is_some_and(|(source, target)| source.lane.id != target.lane.id);
    if target_lane.is_none() {
        validate_non_parallel_target(workflow, index, &id, next_parent_id.as_ref())?;
    }

    let previous_parent_id = workflow.states[state_position].parent_id.clone();
    if !has_lane_context && previous_parent_id == next_parent_id {
        update_editor_position(&mut workflow.states[state_position], x, y);
        return Ok(WorkflowCommandChanges {
            changed_state_ids: vec![id.as_str().to_string()],
            ..WorkflowCommandChanges::default()
        });
    }

    // Perform the move transactionally. Transition re-ownership can discover a
    // shared-boundary case that still needs the full editor exporter; in that
    // case the stored workflow must remain untouched so the frontend bridge can
    // safely fall back to a structural resync.
    let mut candidate = workflow.clone();
    let temporary_target_parent = if let Some(target_lane) = target_lane.as_ref() {
        Some(lane_parallel_id(target_lane)?)
    } else {
        next_parent_id.clone()
    };
    candidate.states[state_position].parent_id = temporary_target_parent;
    update_editor_position(&mut candidate.states[state_position], x, y);

    let mut changed_state_ids = vec![id.as_str().to_string()];
    let mut parallel_lane_updates = Vec::new();

    if source_lane.is_none() {
        changed_state_ids.extend(normalize_initial_scope(
            &mut candidate,
            previous_parent_id.as_ref(),
            false,
        ));
    }

    if let Some(source_lane) = source_lane.as_ref() {
        let (lane_changes, lane_patch) = reconcile_parallel_lane(&mut candidate, source_lane)?;
        changed_state_ids.extend(lane_changes);
        parallel_lane_updates.push(lane_patch);
    }

    if let Some(target_lane) = target_lane.as_ref() {
        let (lane_changes, lane_patch) = reconcile_parallel_lane(&mut candidate, target_lane)?;
        changed_state_ids.extend(lane_changes);
        parallel_lane_updates.push(lane_patch);
    } else {
        changed_state_ids.extend(normalize_initial_scope(
            &mut candidate,
            next_parent_id.as_ref(),
            true,
        ));
    }

    // Parallel lanes are independent concurrent regions. A transition attached
    // to a state in one lane cannot be carried across to a different lane by a
    // drag because its old source/target semantics no longer describe the
    // workflow. Drop those transitions transactionally with the move instead
    // of silently re-owning them on the new lane.
    let mut changed_transition_ids = if crosses_parallel_lanes {
        remove_transitions_for_cross_lane_move(&mut candidate, &id)
    } else {
        Vec::new()
    };
    changed_transition_ids.extend(recalculate_transition_owners(&mut candidate)?);
    changed_transition_ids.sort();
    changed_transition_ids.dedup();
    *workflow = candidate;

    changed_state_ids.sort();
    changed_state_ids.dedup();
    Ok(WorkflowCommandChanges {
        changed_state_ids,
        changed_transition_ids,
        index_changed: true,
        parallel_lane_updates,
        ..WorkflowCommandChanges::default()
    })
}
