use std::fmt::Write;

use serde::Deserialize;
use serde_json::Value;

use crate::api::agent_workspace::WorkspaceBriefItem;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Brief {
    items: Vec<WorkspaceBriefItem>,
}

/// Validate structure and provenance, not whether each claim follows from its excerpt.
pub(crate) fn parse(text: &str, was_read: impl Fn(i32) -> bool) -> Option<Vec<WorkspaceBriefItem>> {
    // Serde structs also accept positional arrays. The wire contract does not.
    let shape: Value = serde_json::from_str(text).ok()?;
    if !shape.is_object() || !shape.get("items")?.as_array()?.iter().all(Value::is_object) {
        return None;
    }
    let Brief { mut items } = serde_json::from_str(text).ok()?;
    if !(1..=6).contains(&items.len()) {
        return None;
    }
    for item in &mut items {
        let text = item.text.trim();
        if text.is_empty()
            || text.chars().count() > 180
            || text
                .chars()
                .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
            || has_inline_citation(text)
            || !(1..=4).contains(&item.sources.len())
        {
            return None;
        }
        for (index, &source) in item.sources.iter().enumerate() {
            if !(1..=4).contains(&source)
                || !was_read(source)
                || item.sources[..index].contains(&source)
            {
                return None;
            }
        }
        item.text = text.to_owned();
    }
    Some(items)
}

fn has_inline_citation(text: &str) -> bool {
    // Numeric source markers are rendered from `sources`, not model prose.
    text.match_indices(['[', '［']).any(|(start, opening)| {
        let rest = &text[start + opening.len()..];
        let Some((inside, _)) = rest.split_once([']', '］']) else {
            return false;
        };
        inside.chars().any(char::is_numeric)
            && inside.chars().all(|c| c.is_numeric() || c.is_whitespace())
    })
}

pub(crate) fn plain_text(items: &[WorkspaceBriefItem]) -> String {
    let mut text = String::new();
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            text.push('\n');
        }
        text.push_str(&(index + 1).to_string());
        text.push_str(". ");
        text.push_str(&item.text);
        for source in &item.sources {
            // Writing into String is infallible.
            let _ = write!(text, " [{source}]");
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finished_brief_is_plain_text_with_only_cited_read_sources() {
        let text = r#"{"items":[{"text":" Opening moved to 16:45. ","sources":[2,1]}]}"#;
        let items = parse(text, |n| n <= 2).unwrap();
        assert_eq!(plain_text(&items), "1. Opening moved to 16:45. [2] [1]");
        assert!(parse(text, |n| n == 1).is_none());
    }

    #[test]
    fn prose_extra_fields_multiline_and_ambiguous_source_lists_are_not_briefs() {
        for text in [
            "I completed the brief.",
            r#"{"items":[]}"#,
            r#"{"items":[{"text":"yes","sources":[1],"write":true}]}"#,
            r#"{"items":[{"text":"line\nbreak","sources":[1]}]}"#,
            r#"{"items":[{"text":"Not in the source [3]","sources":[1]}]}"#,
            r#"{"items":[{"text":"Unverified [ 3 ]","sources":[1]}]}"#,
            r#"{"items":[{"text":"Unverified ［３］","sources":[1]}]}"#,
            r#"{"items":[{"text":"duplicate key","text":"last value","sources":[1]}]}"#,
            r#"{"items":[["positional item",[1]]]}"#,
            r#"[[{"text":"positional brief","sources":[1]}]]"#,
            r#"{"items":[{"text":"yes","sources":[1,1]}]}"#,
            r#"{"items":[{"text":"yes","sources":["1"]}]}"#,
            r#"{"items":[{"text":"yes","sources":[]}]}"#,
        ] {
            assert!(parse(text, |_| true).is_none(), "{text}");
        }
    }
}
