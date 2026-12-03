//! The React Native v1 standalone export is a definition, not a run or grant.
use std::{collections::HashSet, fmt, marker::PhantomData};

use anyhow::{Result, ensure};
use serde::{
    Deserialize, Deserializer,
    de::{IgnoredAny, MapAccess, Visitor, value::MapAccessDeserializer},
};

use super::{LegacyWorkspaceAssistantDraft, LegacyWorkspaceSkillDraft};

const MAX_BYTES: usize = 64 * 1024;
const FORMAT: &str = "assistant_import_format";
const SKILL_FORMAT: &str = "skill_import_format";
const PORTABLE_SKILL_SCHEMA: &str = "islemind.skill.portable.v2";

// Only deserialize fields that identify the export or contribute to the preview.
#[derive(Deserialize)]
struct SkillEnvelope {
    schema: String,
    #[serde(deserialize_with = "object")]
    manifest: SkillManifest,
    #[serde(deserialize_with = "object")]
    skill: SkillDefinition,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SkillManifest {
    schema: String,
    source: String,
    kind: String,
    skill_id: String,
    skill_name: String,
    #[serde(default, deserialize_with = "present_value")]
    workflow: Option<IgnoredAny>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SkillDefinition {
    schema: String,
    id: String,
    name: String,
    system_prompt: String,
    tags: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Definition {
    schema: String,
    version: u32,
    id: String,
    revision: u64,
    name: String,
    instructions: String,
    #[serde(deserialize_with = "object")]
    model_binding: ModelBinding,
    allowed_tool_ids: Vec<String>,
    knowledge_ids: Vec<String>,
    skill_ids: Vec<String>,
    delegate_agent_ids: Vec<String>,
    #[serde(deserialize_with = "object")]
    reviewer_policy: ReviewerPolicy,
    #[serde(deserialize_with = "object")]
    budget: Budget,
    #[serde(deserialize_with = "object")]
    children: Children,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ModelBinding {
    provider_id: String,
    model_id: String,
    action_capability: String,
    capability_revision: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ReviewerPolicy {
    mode: String,
    #[serde(default, deserialize_with = "present_value")]
    agent_id: Option<String>,
    max_reviews: u32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Budget {
    model_requests: u32,
    tools: u32,
    tokens: u32,
    active_ms: u32,
    #[serde(default, deserialize_with = "present_value")]
    amount_usd: Option<f64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Children {
    max_concurrent: u32,
    max_total: u32,
    max_depth: u32,
}

// A derived struct can also accept a positional array. The old format only accepts objects.
fn object<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> std::result::Result<T, D::Error> {
    struct Object<T>(PhantomData<T>);
    impl<'de, T: Deserialize<'de>> Visitor<'de> for Object<T> {
        type Value = T;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a definition object")
        }

        fn visit_map<M: MapAccess<'de>>(self, map: M) -> std::result::Result<T, M::Error> {
            T::deserialize(MapAccessDeserializer::new(map))
        }
    }
    deserializer.deserialize_map(Object(PhantomData))
}

fn present_value<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

fn valid_id(id: &str) -> bool {
    id.len() <= 128
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

fn valid_references(ids: &[String], limit: usize) -> bool {
    let mut seen = HashSet::new();
    ids.len() <= limit && ids.iter().all(|id| valid_id(id) && seen.insert(id))
}

fn valid_model(binding: &ModelBinding) -> bool {
    valid_id(&binding.provider_id)
        && (1..=512).contains(&binding.model_id.encode_utf16().count())
        && !binding.model_id.contains("://")
        && !binding
            .model_id
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
        && matches!(
            binding.action_capability.as_str(),
            "native_tool_calling" | "validated_structured_actions" | "text_only"
        )
        && !binding.capability_revision.trim().is_empty()
        && binding.capability_revision.encode_utf16().count() <= 128
}

fn valid_reviewer(policy: &ReviewerPolicy, id: &str) -> bool {
    match (policy.mode.as_str(), policy.max_reviews, &policy.agent_id) {
        ("off", 0, None) => true,
        ("read_only", 1..=2, Some(reviewer)) => valid_id(reviewer) && reviewer != id,
        _ => false,
    }
}

fn valid_budget(budget: &Budget) -> bool {
    (1..=256).contains(&budget.model_requests)
        && (1..=512).contains(&budget.tools)
        && (1..=10_000_000).contains(&budget.tokens)
        && (1..=86_400_000).contains(&budget.active_ms)
        && budget
            .amount_usd
            .is_none_or(|amount| (0.0..=1_000_000.0).contains(&amount))
}

pub(super) fn preview(bytes: &[u8]) -> Result<LegacyWorkspaceAssistantDraft> {
    ensure!(bytes.len() <= MAX_BYTES, "assistant_import_size");
    // Strict structs reject unknown fields and duplicate keys at every object level.
    let mut deserializer = serde_json::Deserializer::from_slice(bytes);
    let d: Definition = object(&mut deserializer).map_err(|_| anyhow::anyhow!(FORMAT))?;
    deserializer.end().map_err(|_| anyhow::anyhow!(FORMAT))?;
    ensure!(
        d.schema == "islemind.agent-definition"
            && d.version == 1
            && valid_id(&d.id)
            && (1..=9_007_199_254_740_991).contains(&d.revision)
            && valid_model(&d.model_binding)
            && valid_references(&d.allowed_tool_ids, 128)
            && valid_references(&d.knowledge_ids, 128)
            && valid_references(&d.skill_ids, 128)
            && valid_references(&d.delegate_agent_ids, 6)
            && !d.delegate_agent_ids.contains(&d.id)
            && valid_reviewer(&d.reviewer_policy, &d.id)
            && valid_budget(&d.budget)
            && d.children.max_concurrent <= 2
            && d.children.max_total <= 6
            && d.children.max_depth <= 1
            && d.children.max_concurrent <= d.children.max_total
            && (d.children.max_depth > 0 || d.children.max_total == 0),
        FORMAT
    );
    ensure!(
        !d.name.trim().is_empty()
            && d.name.encode_utf16().count() <= 120
            && !d.name.chars().any(char::is_control)
            && d.instructions.encode_utf16().count() <= 24_000,
        FORMAT
    );
    let instructions = d.instructions.replace("\r\n", "\n");
    ensure!(
        !instructions
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\t')),
        FORMAT
    );
    Ok(LegacyWorkspaceAssistantDraft {
        name: d.name,
        instructions,
    })
}

pub(super) fn preview_skill(bytes: &[u8]) -> Result<LegacyWorkspaceSkillDraft> {
    ensure!(bytes.len() <= MAX_BYTES, "skill_import_size");
    let text = std::str::from_utf8(bytes).map_err(|_| anyhow::anyhow!(SKILL_FORMAT))?;
    let mut deserializer = serde_json::Deserializer::from_str(text);
    let envelope: SkillEnvelope =
        object(&mut deserializer).map_err(|_| anyhow::anyhow!(SKILL_FORMAT))?;
    deserializer
        .end()
        .map_err(|_| anyhow::anyhow!(SKILL_FORMAT))?;
    let SkillEnvelope {
        schema,
        manifest,
        skill,
    } = envelope;
    ensure!(
        schema == PORTABLE_SKILL_SCHEMA
            && manifest.schema == PORTABLE_SKILL_SCHEMA
            && manifest.source == "islemind"
            && skill.schema == "islemind.skill.v1",
        SKILL_FORMAT
    );
    ensure!(
        manifest.kind != "agent-workflow-skill"
            && manifest.workflow.is_none()
            && !skill.tags.iter().any(|tag| {
                tag == "agent-workflow"
                    || tag.starts_with("workflow:")
                    || tag.starts_with("workflow-import:")
            }),
        "skill_import_workflow"
    );
    let instructions = skill.system_prompt.replace("\r\n", "\n");
    ensure!(
        manifest.kind == "skill"
            && !skill.id.trim().is_empty()
            && manifest.skill_id == skill.id
            && manifest.skill_name == skill.name
            && !skill.name.trim().is_empty()
            && !skill.name.chars().any(char::is_control)
            && !instructions
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\t')),
        SKILL_FORMAT
    );
    Ok(LegacyWorkspaceSkillDraft {
        name: skill.name,
        instructions,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::agent_workspace::preview_legacy_workspace_assistant_json;
    use serde_json::{Value, json};

    // Shape emitted by the old app's encodeAgentDefinition/exportSaved.
    const EXPORTED: &str = r#"{"schema":"islemind.agent-definition","version":1,"id":"old-agent-1","revision":7,"name":"Research","instructions":"Use citations.\r\n\tKeep it brief.","modelBinding":{"providerId":"old-provider","modelId":"workbuddy-ai/fixture","actionCapability":"native_tool_calling","capabilityRevision":"checked"},"allowedToolIds":["file.write"],"knowledgeIds":["old-docs"],"skillIds":["old-skill"],"delegateAgentIds":["old-child"],"reviewerPolicy":{"mode":"read_only","agentId":"old-reviewer","maxReviews":1},"budget":{"modelRequests":24,"tools":48,"tokens":120000,"activeMs":1800000,"amountUsd":0.5},"children":{"maxConcurrent":2,"maxTotal":6,"maxDepth":1}}"#;

    #[test]
    fn projects_only_the_editable_text_from_a_standalone_export() -> Result<()> {
        let draft = preview_legacy_workspace_assistant_json(EXPORTED.as_bytes().to_vec())?;
        assert_eq!(draft.name, "Research");
        assert_eq!(draft.instructions, "Use citations.\n\tKeep it brief.");

        let mut definition: Value = serde_json::from_str(EXPORTED)?;
        definition["name"] = json!("A".repeat(100));
        definition["instructions"] = json!("Keep all of this. ".repeat(800));
        let draft = preview(&serde_json::to_vec(&definition)?)?;
        assert_eq!(draft.name.len(), 100);
        assert_eq!(
            Some(draft.instructions.as_str()),
            definition["instructions"].as_str()
        );
        definition["instructions"] = json!("");
        definition["reviewerPolicy"] = json!({"mode":"off","maxReviews":0});
        definition["budget"]
            .as_object_mut()
            .unwrap()
            .remove("amountUsd");
        assert!(
            preview(&serde_json::to_vec(&definition)?)?
                .instructions
                .is_empty()
        );
        Ok(())
    }

    #[test]
    fn rejects_malformed_or_authoritative_data_without_echoing_input() -> Result<()> {
        let definition: Value = serde_json::from_str(EXPORTED)?;
        for (pointer, invalid) in [
            ("/schema", json!("islemind.backup")),
            ("/version", json!(2)),
            ("/name", json!("two\nlines")),
            ("/instructions", json!("bad\u{001b}control")),
            ("/allowedToolIds", json!({"grant": "all"})),
            ("/reviewerPolicy/agentId", Value::Null),
            ("/budget/modelRequests", json!(0)),
            ("/children", json!([2, 6, 1])),
        ] {
            let mut invalid_definition = definition.clone();
            *invalid_definition.pointer_mut(pointer).unwrap() = invalid;
            assert_eq!(
                preview(&serde_json::to_vec(&invalid_definition)?)
                    .unwrap_err()
                    .to_string(),
                FORMAT,
                "{pointer}"
            );
        }
        for prefix in [
            r#""name":"duplicate","#,
            r#""instructions":"duplicate","#,
            r#""run":{"approved":true},"#,
            r#""__proto__":{},"#,
        ] {
            let invalid = format!("{{{prefix}{}", &EXPORTED[1..]);
            assert_eq!(preview(invalid.as_bytes()).unwrap_err().to_string(), FORMAT);
        }
        for value in [
            EXPORTED.replace(
                "\"modelBinding\":{",
                "\"modelBinding\":{\"apiKey\":\"synthetic\",",
            ),
            EXPORTED.replace("\"budget\":{", "\"budget\":{\"tools\":40,"),
            format!("[{EXPORTED}]"),
            format!("{EXPORTED}{{}}"),
        ] {
            assert_eq!(preview(value.as_bytes()).unwrap_err().to_string(), FORMAT);
        }
        assert_eq!(preview(&[0xff]).unwrap_err().to_string(), FORMAT);
        Ok(())
    }

    #[test]
    fn caps_file_size_before_deserialization() -> Result<()> {
        let mut bytes = EXPORTED.as_bytes().to_vec();
        bytes.resize(MAX_BYTES, b' ');
        assert_eq!(preview(&bytes)?.name, "Research");
        bytes.push(b' ');
        assert_eq!(
            preview(&bytes).unwrap_err().to_string(),
            "assistant_import_size"
        );
        Ok(())
    }

    // The old conversationSkillPolicy exporter emits a v2 envelope around a v1 skill.
    const EXPORTED_SKILL: &str = r#"{"schema":"islemind.skill.portable.v2","manifest":{"schema":"islemind.skill.portable.v2","source":"islemind","kind":"skill","skillId":"old-skill","skillName":"Tide notes","hasEnabledTools":true},"skill":{"schema":"islemind.skill.v1","id":"old-skill","name":"Tide notes","systemPrompt":"Use citations.\r\n\tKeep it brief.","tags":[],"model":"old-model","enabledTools":["file.write"],"knowledgeSources":["old-library"],"variables":[{"name":"source"}]}}"#;

    #[test]
    fn portable_skill_projects_only_unsaved_editable_text() -> Result<()> {
        let draft =
            super::super::preview_legacy_workspace_skill_json(EXPORTED_SKILL.as_bytes().to_vec())?;
        assert_eq!(
            draft,
            LegacyWorkspaceSkillDraft {
                name: "Tide notes".into(),
                instructions: "Use citations.\n\tKeep it brief.".into(),
            }
        );
        let mut envelope: Value = serde_json::from_str(EXPORTED_SKILL)?;
        let long = "Use citations. ".repeat(1024);
        envelope["skill"]["systemPrompt"] = json!(&long);
        assert_eq!(
            preview_skill(&serde_json::to_vec(&envelope)?)?.instructions,
            long
        );
        Ok(())
    }

    #[test]
    fn skill_preview_rejects_workflow_markers_even_with_a_plain_manifest() -> Result<()> {
        let envelope: Value = serde_json::from_str(EXPORTED_SKILL)?;
        let mut workflow = envelope.clone();
        workflow["manifest"]["kind"] = json!("agent-workflow-skill");
        let mut workflow_manifest = envelope.clone();
        workflow_manifest["manifest"]["workflow"] = Value::Null;
        let tagged = [
            "agent-workflow",
            "workflow:old",
            "workflow-import:review-required",
        ]
        .map(|tag| {
            let mut value = envelope.clone();
            value["skill"]["tags"] = json!([tag]);
            value
        });
        for value in [workflow, workflow_manifest].into_iter().chain(tagged) {
            assert_eq!(
                preview_skill(&serde_json::to_vec(&value)?)
                    .unwrap_err()
                    .to_string(),
                "skill_import_workflow"
            );
        }
        Ok(())
    }

    #[test]
    fn skill_preview_rejects_ambiguous_and_malformed_exports() -> Result<()> {
        for invalid in [
            EXPORTED_SKILL.replacen("\"schema\":", "\"schema\":\"duplicate\",\"schema\":", 1),
            EXPORTED_SKILL.replace("\"kind\":", "\"kind\":\"skill\",\"kind\":"),
            EXPORTED_SKILL.replace(
                "\"systemPrompt\":",
                "\"systemPrompt\":\"duplicate\",\"systemPrompt\":",
            ),
            EXPORTED_SKILL.replace("islemind.skill.v1", "islemind.skill.v2"),
            EXPORTED_SKILL.replace("\"skillName\":\"Tide notes\"", "\"skillName\":\"Mismatch\""),
            EXPORTED_SKILL.replace("Use citations.", r"Hidden \u0000 byte."),
            format!("[{EXPORTED_SKILL}]"),
            format!("{EXPORTED_SKILL}{{}}"),
        ] {
            assert_eq!(
                preview_skill(invalid.as_bytes()).unwrap_err().to_string(),
                SKILL_FORMAT
            );
        }
        assert_eq!(
            preview_skill(&[0xff]).unwrap_err().to_string(),
            SKILL_FORMAT
        );
        let mut bytes = EXPORTED_SKILL.as_bytes().to_vec();
        bytes.resize(MAX_BYTES, b' ');
        assert!(preview_skill(&bytes).is_ok());
        bytes.push(b' ');
        assert_eq!(
            preview_skill(&bytes).unwrap_err().to_string(),
            "skill_import_size"
        );
        Ok(())
    }
}
