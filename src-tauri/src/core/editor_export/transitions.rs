use std::collections::{HashMap, HashSet};

use crate::core::model::{EditorEdgeTargetDto, StateKindDto, TransitionDto};
use crate::core::transitions::events::scxml_transition_event;

use super::{
    helpers::{assignment, node_kind, state_name},
    index::ExportIndex,
    types::{
        EditorExportEdgeDto, EditorExportEventDto, EditorExportNodeDto, EditorExportRequestDto,
    },
};

// Return the semantic source of an editor edge. A boundary edge's visible
// source/handle are rendering artifacts and must not become SCXML events.
fn semantic_edge_source<'a>(edge: &'a EditorExportEdgeDto) -> (&'a str, &'a str) {
    let logical = edge
        .logical_sources
        .iter()
        .find(|source| !source.state_id.trim().is_empty() && !source.handle.trim().is_empty());
    let state_id = logical
        .map(|source| source.state_id.as_str())
        .unwrap_or(edge.source.as_str());
    let handle = logical
        .map(|source| source.handle.trim())
        .or_else(|| (!edge.source_handle.trim().is_empty()).then_some(edge.source_handle.trim()))
        .or_else(|| (!edge.label.trim().is_empty()).then_some(edge.label.trim()))
        .unwrap_or("success");
    (state_id, handle)
}

// Editor boundary edges start visually on a Compound or lane. Export ownership
// must be derived from the underlying skill, never the canvas anchor.
fn semantic_transition_owner<'a>(
    edge: &EditorExportEdgeDto,
    index: &ExportIndex<'a>,
) -> Option<&'a str> {
    let (source_id, _) = semantic_edge_source(edge);
    index.transition_owner_id(source_id, &edge.target)
}

fn edge_logical_sources(
    edge: &EditorExportEdgeDto,
    fallback_state_id: &str,
    fallback_handle: &str,
) -> Vec<crate::core::model::TransitionSourceDto> {
    let mut seen = HashSet::new();
    let mut sources = edge
        .logical_sources
        .iter()
        .filter_map(|source| {
            let state_id = source.state_id.trim();
            let handle = source.handle.trim();
            if state_id.is_empty() || handle.is_empty() {
                return None;
            }
            let key = (state_id.to_string(), handle.to_string());
            seen.insert(key.clone())
                .then_some(crate::core::model::TransitionSourceDto {
                    state_id: key.0,
                    handle: key.1,
                })
        })
        .collect::<Vec<_>>();

    if sources.is_empty() && !fallback_state_id.trim().is_empty() {
        sources.push(crate::core::model::TransitionSourceDto {
            state_id: fallback_state_id.trim().to_string(),
            handle: if fallback_handle.trim().is_empty() {
                "success".to_string()
            } else {
                fallback_handle.trim().to_string()
            },
        });
    }

    sources
}

fn direct_logical_source(
    state_id: &str,
    handle: &str,
) -> Vec<crate::core::model::TransitionSourceDto> {
    vec![crate::core::model::TransitionSourceDto {
        state_id: state_id.to_string(),
        handle: handle.to_string(),
    }]
}

// Two different editor edges are two separately editable SCXML transitions,
// even if they currently have the same event, guard, target and assignments.
// Only an exact repeat of the same edge id can be a visual duplicate. The
// final export ID allocator handles other collisions without conflating their
// logical sources.
fn push_transition_by_id(
    result: &mut Vec<TransitionDto>,
    seen: &mut HashMap<String, usize>,
    transition: TransitionDto,
) {
    if let Some(index) = seen.get(&transition.id).copied() {
        let previous = &result[index];
        if previous.source_state_id == transition.source_state_id
            && previous.event == transition.event
            && previous.target_state_id == transition.target_state_id
            && previous.target_scxml_id == transition.target_scxml_id
            && previous.logical_sources.iter().map(|source| (&source.state_id, &source.handle))
                .eq(transition.logical_sources.iter().map(|source| (&source.state_id, &source.handle)))
            && previous.condition == transition.condition
            && previous.assignments.iter().map(|value| (&value.location, &value.expression))
                .eq(transition.assignments.iter().map(|value| (&value.location, &value.expression)))
        {
            return;
        }
        // Different semantic transitions with a colliding editor id must not
        // disappear here. build_workflow_from_editor makes IDs unique later.
    } else {
        seen.insert(transition.id.clone(), result.len());
    }
    result.push(transition);
}

fn target_details(target_id: &str, index: &ExportIndex<'_>) -> (Option<String>, String) {
    let semantic_target_id = index.semantic_state_id(target_id);
    let target_name = index
        .nodes_by_id
        .get(semantic_target_id.as_str())
        .map(|node| state_name(node))
        .unwrap_or_else(|| target_id.to_string());
    (Some(semantic_target_id), target_name)
}

fn first_event_name(event: &EditorExportEventDto) -> String {
    if !event.raw_event.trim().is_empty() {
        event.raw_event.trim().to_string()
    } else if !event.name.trim().is_empty() {
        event.name.trim().to_string()
    } else {
        event.id.trim().to_string()
    }
}

fn build_normal_transitions(
    node: &EditorExportNodeDto,
    request: &EditorExportRequestDto,
    index: &ExportIndex<'_>,
) -> Vec<TransitionDto> {
    if node.node_type == "parallelLane" {
        return Vec::new();
    }

    let mut combined: Vec<(
        String,
        String,
        String,
        Vec<crate::core::model::AssignmentDto>,
        String,
        Vec<crate::core::model::TransitionSourceDto>,
    )> = Vec::new();

    for edge in request.edges.iter() {
        let (logical_source_id, logical_handle) = semantic_edge_source(edge);
        if logical_source_id != node.id
            || semantic_transition_owner(edge, index) != Some(node.id.as_str())
        {
            continue;
        }
        let raw_event = logical_handle.to_string();
        let logical_sources = edge_logical_sources(edge, &node.id, &raw_event);
        combined.push((
            raw_event,
            edge.target.clone(),
            edge.condition.clone(),
            edge.assignments.iter().map(assignment).collect(),
            edge.id.clone(),
            logical_sources,
        ));
    }

    for (event_index, event) in node.events.iter().enumerate() {
        if event.target.trim().is_empty()
            || !index
                .nodes_by_id
                .contains_key(index.semantic_state_id(&event.target).as_str())
        {
            continue;
        }
        if index.transition_owner_id(&node.id, &event.target) != Some(node.id.as_str()) {
            continue;
        }
        let raw_event = first_event_name(event);
        let target_name = index
            .nodes_by_id
            .get(event.target.as_str())
            .map(|target| state_name(target))
            .unwrap_or_else(|| event.target.clone());
        let already_exists = combined.iter().any(|(existing_event, target, _, _, _, _)| {
            let existing_target_name = index
                .nodes_by_id
                .get(target.as_str())
                .map(|target| state_name(target))
                .unwrap_or_else(|| target.clone());
            existing_target_name == target_name
                && (existing_event == &event.id || existing_event == &event.name)
        });
        if already_exists {
            continue;
        }
        let logical_sources = direct_logical_source(&node.id, &raw_event);
        combined.push((
            raw_event,
            event.target.clone(),
            event.condition.clone(),
            event.assignments.iter().map(assignment).collect(),
            format!("event-{}-{event_index}", node.id),
            logical_sources,
        ));
    }

    combined
        .into_iter()
        .filter_map(
            |(raw_event, target_id, condition, assignments, id, logical_sources)| {
                if target_id.trim().is_empty()
                    || !index
                        .nodes_by_id
                        .contains_key(index.semantic_state_id(&target_id).as_str())
                {
                    return None;
                }
                let (target_state_id, target_scxml_id) = target_details(&target_id, index);
                Some(TransitionDto {
                    id,
                    source_state_id: node.id.clone(),
                    target_state_id,
                    target_scxml_id,
                    logical_sources,
                    event: scxml_transition_event(&raw_event, &state_name(node)),
                    condition,
                    assignments,
                    sent_events: Vec::new(),
                    target_instance_id: None,
                })
            },
        )
        .collect()
}

fn build_container_transitions(
    node: &EditorExportNodeDto,
    request: &EditorExportRequestDto,
    index: &ExportIndex<'_>,
) -> Vec<TransitionDto> {
    let order_rank = node
        .container_transition_order
        .iter()
        .enumerate()
        .map(|(position, id)| (id.as_str(), position))
        .collect::<HashMap<_, _>>();

    let mut leaving = request
        .edges
        .iter()
        .enumerate()
        .filter_map(|(edge_index, edge)| {
            let (logical_source_id, _) = semantic_edge_source(edge);
            let source_inside = index.is_inside_container(logical_source_id, &node.id);
            let target_inside = index.is_inside_container(&edge.target, &node.id);
            let owns_transition =
                semantic_transition_owner(edge, index) == Some(node.id.as_str());
            (source_inside && !target_inside && owns_transition).then_some((edge_index, edge))
        })
        .collect::<Vec<_>>();

    leaving.sort_by_key(|(edge_index, edge)| {
        (
            order_rank
                .get(edge.id.as_str())
                .copied()
                .unwrap_or(usize::MAX),
            *edge_index,
        )
    });

    let mut result = Vec::new();
    let mut seen = HashMap::new();

    for (_, edge) in leaving {
        if !index
            .nodes_by_id
            .contains_key(index.semantic_state_id(&edge.target).as_str())
        {
            continue;
        }
        // Boundary projections use a synthetic display source/handle. Resolve
        // the SCXML event against the actual logical state, otherwise export
        // can write e.g. "parallel_1.success" or a generated boundary ID.
        let (logical_state_id, raw_handle) = semantic_edge_source(edge);
        let source = index.nodes_by_id.get(logical_state_id);
        let source_is_skill = source.is_some_and(|source| {
            matches!(source.node_type.as_str(), "custom" | "submachine")
        });
        let full_event = if source_is_skill {
            // The real skill/exit token are authoritative. An old imported
            // boundary descriptor may say Lane_1.success, but a container's
            // name must never replace a known skill's emitted event.
            scxml_transition_event(
                raw_handle,
                &source.map(|source| state_name(source)).unwrap_or_default(),
            )
        } else if !edge.imported_raw_event.trim().is_empty() {
            // Preserve explicit imported non-skill/container handlers when
            // no skill source has been established. Do not guess its owner.
            edge.imported_raw_event.trim().to_string()
        } else if edge.source == node.id && logical_state_id == node.id && raw_handle.contains('.')
        {
            // Direct container transitions can use global/dotted SCXML event
            // descriptors. Do not prefix those with the container label.
            raw_handle.to_string()
        } else {
            scxml_transition_event(
                raw_handle,
                &source.map(|source| state_name(source)).unwrap_or_default(),
            )
        };
        let (target_state_id, target_scxml_id) = target_details(&edge.target, index);
        if full_event.is_empty() || target_scxml_id.is_empty() {
            continue;
        }
        let transition = TransitionDto {
            id: edge.id.clone(),
            source_state_id: node.id.clone(),
            target_state_id,
            target_scxml_id,
            logical_sources: edge_logical_sources(edge, logical_state_id, raw_handle),
            event: full_event,
            condition: edge.condition.clone(),
            assignments: edge.assignments.iter().map(assignment).collect(),
            sent_events: Vec::new(),
            target_instance_id: None,
        };
        push_transition_by_id(&mut result, &mut seen, transition);
    }

    for (event_index, event) in node.events.iter().enumerate() {
        if event.target.trim().is_empty()
            || !index
                .nodes_by_id
                .contains_key(index.semantic_state_id(&event.target).as_str())
            || (!event.source_node_id.trim().is_empty()
                && !event.transition_handle_id.trim().is_empty())
        {
            continue;
        }
        let raw_event = first_event_name(event);
        if raw_event.is_empty() {
            continue;
        }
        let (target_state_id, target_scxml_id) = target_details(&event.target, index);

        // A previously imported <parallel><transition .../> may still exist
        // in the Parallel's event list after the editor reconstructs its
        // canonical skill-to-outside edge. When that edge now belongs to a
        // lane, do not serialize a second transition on the old Parallel.
        if node.node_type == "parallel"
            && request.edges.iter().any(|edge| {
                let (logical_source_id, _) = semantic_edge_source(edge);
                if !index.is_strict_descendant(logical_source_id, &node.id)
                    || semantic_transition_owner(edge, index) == Some(node.id.as_str())
                {
                    return false;
                }
                let (_, edge_target) = target_details(&edge.target, index);
                if edge_target != target_scxml_id || edge.condition.trim() != event.condition.trim()
                {
                    return false;
                }
                let (source_id, handle) = semantic_edge_source(edge);
                let source = index.nodes_by_id.get(source_id);
                let skill_owned = source.is_some_and(|source| {
                    matches!(source.node_type.as_str(), "custom" | "submachine")
                });
                let edge_event = if skill_owned || edge.imported_raw_event.trim().is_empty() {
                    scxml_transition_event(
                        handle,
                        &source.map(|source| state_name(source)).unwrap_or_default(),
                    )
                } else {
                    edge.imported_raw_event.trim().to_string()
                };
                edge_event == raw_event
            })
        {
            continue;
        }

        let transition = TransitionDto {
            id: format!("event-{}-{event_index}", node.id),
            source_state_id: node.id.clone(),
            target_state_id,
            target_scxml_id,
            logical_sources: direct_logical_source(&node.id, &raw_event),
            event: raw_event,
            condition: event.condition.clone(),
            assignments: event.assignments.iter().map(assignment).collect(),
            sent_events: Vec::new(),
            target_instance_id: None,
        };
        push_transition_by_id(&mut result, &mut seen, transition);
    }

    result
}

fn build_behavior_exit_transition(node: &EditorExportNodeDto) -> Vec<TransitionDto> {
    if !node.is_behavior_exit || node.node_type == "parallelLane" {
        return Vec::new();
    }

    let configured = if node.behavior_exit_transitions.is_empty() {
        vec![("Nop.fatal".to_string(), node.behavior_exit_events.clone())]
    } else {
        node.behavior_exit_transitions
            .iter()
            .map(|item| {
                (
                    if item.trigger_event.trim().is_empty() {
                        "Nop.fatal".to_string()
                    } else {
                        item.trigger_event.trim().to_string()
                    },
                    item.send_events.clone(),
                )
            })
            .collect()
    };

    let Some((trigger_event, send_event)) = configured.into_iter().find_map(|(trigger, sends)| {
        sends
            .into_iter()
            .find(|event| !event.trim().is_empty())
            .map(|event| (trigger, event))
    }) else {
        return Vec::new();
    };

    vec![TransitionDto {
        id: format!("behavior-exit-{}", node.id),
        source_state_id: node.id.clone(),
        target_state_id: None,
        target_scxml_id: String::new(),
        logical_sources: direct_logical_source(&node.id, &trigger_event),
        event: trigger_event,
        condition: String::new(),
        assignments: Vec::new(),
        sent_events: vec![send_event],
        target_instance_id: None,
    }]
}

pub(super) fn build_edge_target_routes(
    request: &EditorExportRequestDto,
    index: &ExportIndex<'_>,
) -> HashMap<String, Vec<EditorEdgeTargetDto>> {
    let mut occurrences: HashMap<(String, String), u32> = HashMap::new();
    let mut routes: HashMap<String, Vec<EditorEdgeTargetDto>> = HashMap::new();

    for edge in &request.edges {
        if edge.editor_target_instance_id.trim().is_empty() {
            continue;
        }
        let (logical_source_id, logical_handle) = semantic_edge_source(edge);
        let source = index.nodes_by_id.get(logical_source_id);
        let semantic_target_id = index.semantic_state_id(&edge.target);
        let Some(target) = index.nodes_by_id.get(semantic_target_id.as_str()) else {
            continue;
        };
        let event = scxml_transition_event(
            logical_handle,
            &source.map(|node| state_name(node)).unwrap_or_default(),
        );
        let target_scxml_id = state_name(target);
        let key = (event.clone(), target_scxml_id.clone());
        let occurrence = occurrences.entry(key).or_insert(0);
        routes
            .entry(semantic_target_id)
            .or_default()
            .push(EditorEdgeTargetDto {
                event,
                target_scxml_id,
                occurrence: *occurrence,
                target_instance_id: edge.editor_target_instance_id.clone(),
            });
        *occurrence += 1;
    }

    routes
}

pub(super) fn build_transitions(
    request: &EditorExportRequestDto,
    index: &ExportIndex<'_>,
) -> Vec<TransitionDto> {
    let mut transitions = Vec::new();

    for node in &request.nodes {
        if index.is_flattened_lane(&node.id) {
            continue;
        }

        if matches!(node_kind(node), StateKindDto::Final)
            && index.effective_children(&node.id).is_empty()
        {
            continue;
        } else if node.is_behavior_exit && node.node_type != "parallelLane" {
            transitions.extend(build_behavior_exit_transition(node));
        } else if matches!(
            node.node_type.as_str(),
            "compound" | "parallel" | "parallelLane"
        ) {
            transitions.extend(build_container_transitions(node, request, index));
        } else {
            transitions.extend(build_normal_transitions(node, request, index));
        }
    }

    transitions
}

#[cfg(test)]
mod boundary_event_regression_tests {
    use super::semantic_edge_source;
    use crate::core::editor_export::types::{EditorExportEdgeDto, EditorTransitionSourceDto};
    use crate::core::transitions::events::scxml_transition_event;

    #[test]
    fn boundary_handle_cannot_replace_logical_skill_event() {
        let edge = EditorExportEdgeDto {
            source: "parallel-1".into(),
            source_handle: "skill-node-123-error.cancelled".into(),
            logical_sources: vec![EditorTransitionSourceDto {
                state_id: "skill-node-123".into(),
                handle: "error.cancelled".into(),
            }],
            ..EditorExportEdgeDto::default()
        };
        let (id, handle) = semantic_edge_source(&edge);
        assert_eq!(id, "skill-node-123");
        assert_eq!(handle, "error.cancelled");
        assert_eq!(
            scxml_transition_event(handle, "Grasp#42"),
            "Grasp.error.cancelled"
        );
    }

    #[test]
    fn direct_edge_still_uses_its_own_handle() {
        let edge = EditorExportEdgeDto {
            source: "skill-42".into(),
            source_handle: "success".into(),
            ..EditorExportEdgeDto::default()
        };
        assert_eq!(semantic_edge_source(&edge), ("skill-42", "success"));
    }
}
