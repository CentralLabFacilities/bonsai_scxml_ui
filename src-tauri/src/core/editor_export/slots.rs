use std::collections::HashSet;

use crate::core::model::SlotDeclarationDto;

use super::{
    helpers::{normalize_xpath, state_name},
    types::EditorExportRequestDto,
};

pub(super) fn build_slot_declarations(request: &EditorExportRequestDto) -> Vec<SlotDeclarationDto> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();

    for node in &request.nodes {
        let skill_name = state_name(node);
        for item in node.input_slots.iter().chain(node.output_slots.iter()) {
            if item.path.trim().is_empty() {
                continue;
            }

            let inherited = item.inherited;
            let state = if inherited && !item.inherited_state.trim().is_empty() {
                item.inherited_state.trim().to_string()
            } else {
                skill_name.clone()
            };
            let xpath = if inherited && !item.inherited_xpath.trim().is_empty() {
                normalize_xpath(&item.inherited_xpath)
            } else {
                normalize_xpath(&item.path)
            };
            let key = item.key.trim().to_string();
            let dedupe_key = format!("{}|{}|{}|{}", inherited, key, state, xpath);
            if !key.is_empty() && !xpath.is_empty() && seen.insert(dedupe_key) {
                result.push(SlotDeclarationDto {
                    key,
                    state,
                    xpath,
                    inherited,
                });
            }
        }
    }

    for item in &request.extra_slot_declarations {
        let key = item.key.trim().to_string();
        let state = item.state.trim().to_string();
        let xpath = normalize_xpath(&item.xpath);
        // Bonsai cannot load <slot> without key/state; keyless entries stay visual-only.
        if xpath.is_empty() || key.is_empty() || state.is_empty() {
            continue;
        }
        let dedupe_key = format!("{}|{}|{}|{}", item.inherited, key, state, xpath);
        if seen.insert(dedupe_key) {
            result.push(SlotDeclarationDto {
                key,
                state,
                xpath,
                inherited: item.inherited,
            });
        }
    }

    // One XPath defines one slot within the source SCXML. A single inherited
    // declaration makes all bindings to that XPath inherited, regardless of
    // the order in which skills were visited.
    let inherited_paths: HashSet<String> = result.iter().filter(|slot| slot.inherited)
        .map(|slot| slot.xpath.clone()).collect();
    for slot in &mut result {
        slot.inherited |= inherited_paths.contains(&slot.xpath);
    }
    let mut canonical_seen = HashSet::new();
    result.retain(|slot| canonical_seen.insert((slot.key.clone(), slot.state.clone(), slot.xpath.clone())));
    result
}

#[cfg(test)]
mod tests {
    use crate::core::editor_export::{build_workflow_from_editor, EditorExportRequestDto};
    use crate::core::scxml::{parse_scxml, serialize_scxml};

    #[test]
    fn editor_export_round_trip_keeps_bound_resources_and_positions() {
        let request: EditorExportRequestDto = serde_json::from_value(serde_json::json!({
            "nodes": [
                {"id": "root", "nodeType": "compound", "fullSkillName": "Root",
                 "isInitial": true, "initialChildId": "reader", "x": 120, "y": 230,
                 "editorPositions": [
                     {"x": 120, "y": 230, "instanceId": "root-main"},
                     {"x": -4.5, "y": 6, "instanceId": "root-copy", "cloneType": "reference"}
                 ]},
                {"id": "reader", "nodeType": "custom", "parentId": "root",
                 "fullSkillName": "skills.Read#one", "isInitial": true, "x": 12.5, "y": -30,
                 "inputSlots": [
                     {"key": "Model", "path": "needed", "typeName": "Object"},
                     {"key": "Own", "path": "/local", "inherited": true,
                      "inheritedState": "Root", "inheritedXpath": "/outer"}
                 ]},
                {"id": "child", "nodeType": "submachine", "parentId": "root",
                 "fullSkillName": "Child", "source": "${BEH}/child.xml", "x": 80, "y": 90}
            ],
            "dataModel": [{"id": "#_STATE_PREFIX", "expression": "'skills.'"},
                          {"id": "count", "expression": "0"}],
            "extraSlotDeclarations": [
                {"key": "Model", "state": "skills.Read#one", "xpath": "/needed"},
                {"xpath": " needed "},
                {"key": "", "state": "", "xpath": "/needed"},
                {"xpath": "/"},
                {"xpath": "/Ma\u{df}e/\u{6771}\u{4eac}&\"<>"},
                {"key": " Detached ", "xpath": " key-only "},
                {"state": " Root ", "xpath": "/state-only"},
                {"key": "Own", "state": "Root", "xpath": "/outer", "inherited": true},
                {"key": "Invalid", "state": "Root", "xpath": " "},
                {"xpath": ""}
            ]
        }))
        .unwrap();
        let request_before = serde_json::to_value(&request).unwrap();
        let workflow = build_workflow_from_editor(&request).unwrap();
        let declarations = serde_json::json!([
            {"key": "Model", "state": "skills.Read#one", "xpath": "/needed", "inherited": false},
            {"key": "Own", "state": "Root", "xpath": "/outer", "inherited": true}
        ]);
        assert_eq!(
            serde_json::to_value(workflow.to_dto().slot_declarations).unwrap(),
            declarations
        );

        let xml = serialize_scxml(&workflow).unwrap();
        assert!(xml.contains(concat!(
            "                <slot key=\"Model\" state=\"skills.Read#one\" xpath=\"/needed\"/>\n",
            "                <inheritSlot key=\"Own\" state=\"Root\" xpath=\"/outer\"/>\n"
        )));
        assert!(!xml.contains("<slot xpath="));
        assert!(!xml.contains("key=\"Detached\""));
        assert!(!xml.contains("/state-only"));
        assert!(xml.find("id=\"#_STATE_PREFIX\"").unwrap() < xml.find("id=\"#_SLOTS\"").unwrap());
        assert!(xml.find("id=\"#_SLOTS\"").unwrap() < xml.find("id=\"count\"").unwrap());
        assert!(!xml.contains("key=\"\""));
        assert!(!xml.contains("state=\"\""));

        let reopened = parse_scxml(&xml).unwrap();
        assert_eq!(
            serde_json::to_value(reopened.to_dto().slot_declarations).unwrap(),
            declarations
        );
        assert_eq!(serialize_scxml(&reopened).unwrap(), xml);
        for (original, parsed) in workflow.states.iter().zip(&reopened.states) {
            assert_eq!(original.scxml_id, parsed.scxml_id);
            assert_eq!(original.kind, parsed.kind);
            assert_eq!(original.source, parsed.source);
            assert_eq!(
                original.initial_child_scxml_id,
                parsed.initial_child_scxml_id
            );
            assert_eq!(original.is_initial, parsed.is_initial);
            assert_eq!(
                serde_json::to_value(original.to_dto().editor).unwrap(),
                serde_json::to_value(parsed.to_dto().editor).unwrap()
            );
        }
        assert_eq!(serde_json::to_value(&request).unwrap(), request_before);
        assert!(xml.contains("<state id=\"Child\" src=\"${BEH}/child.xml\">"));
    }

    #[test]
    fn same_key_read_write_requests_export_as_one_scxml_slot_declaration() {
        let request: EditorExportRequestDto = serde_json::from_value(serde_json::json!({
            "nodes": [{
                "id": "skill", "nodeType": "custom", "fullSkillName": "Wait#1", "isInitial": true,
                "inputSlots": [{"key": "Entity", "typeName": "EntitySlot", "path": "/entity"}],
                "outputSlots": [{"key": "Entity", "typeName": "EntitySlot", "path": "/entity"}]
            }]
        }))
        .unwrap();
        let workflow = build_workflow_from_editor(&request).unwrap();
        assert_eq!(workflow.states[0].input_slots.len(), 1);
        assert_eq!(workflow.states[0].output_slots.len(), 1);
        let declarations = &workflow.to_dto().slot_declarations;
        assert_eq!(declarations.len(), 1);
        assert_eq!(declarations[0].key, "Entity");
        assert_eq!(declarations[0].xpath, "/entity");
        let xml = serialize_scxml(&workflow).unwrap();
        assert_eq!(xml.matches("<slot key=\"Entity\"").count(), 1);
        let reopened = parse_scxml(&xml).unwrap();
        assert_eq!(reopened.to_dto().slot_declarations.len(), 1);
    }

    #[test]
    fn editor_export_keeps_empty_path_and_inherited_binding_filters() {
        let request: EditorExportRequestDto = serde_json::from_value(serde_json::json!({
            "extraSlotDeclarations": [
                {"key": "", "state": "", "xpath": ""},
                {"key": "Key", "state": "Root", "xpath": " \t "},
                {"xpath": "/missing-inherit-binding", "inherited": true},
                {"key": "Key", "xpath": "/missing-inherit-state", "inherited": true},
                {"state": "Root", "xpath": "/missing-inherit-key", "inherited": true},
                {"key": "Key", "state": "Root", "xpath": " outer ", "inherited": true}
            ]
        }))
        .unwrap();
        let workflow = build_workflow_from_editor(&request).unwrap();
        assert_eq!(
            serde_json::to_value(workflow.to_dto().slot_declarations).unwrap(),
            serde_json::json!([
                {"key": "Key", "state": "Root", "xpath": "/outer", "inherited": true}
            ])
        );
    }
}
