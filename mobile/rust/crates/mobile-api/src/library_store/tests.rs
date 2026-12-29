use super::*;
use crate::{api::gateway::GatewayConnection, chat_store::ChatStore};

#[test]
fn search_excerpt_preserves_numeric_tokens_and_exact_source_offsets() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut store = ChatStore::open(&dir.path().join("library.db"))?;
    let ws = store.current_workspace()?;
    let briefing = "海🌊 The synthetic harbor briefing is at 16:20. The check word is STARHARBOR.";
    let right_before_colon = format!("MARKER{}16:20 next", " ".repeat(152));
    let right_after_colon = format!("MARKER{}16:20 next", " ".repeat(151));
    let left_long_number = format!("{} MARKER complete", "9".repeat(80));
    let long_query = "Q".repeat(120);
    let long_match = format!("湾🌊 {}{}{long_query} rest", "0".repeat(17), " ".repeat(23));
    for (body, query, expected) in [
        (
            briefing,
            "STARHARBOR",
            "16:20. The check word is STARHARBOR.",
        ),
        (&right_before_colon, "MARKER", &right_before_colon[..158]),
        (&right_after_colon, "MARKER", &right_after_colon[..157]),
        (&left_long_number, "MARKER", " MARKER complete"),
        (
            &long_match,
            &long_query,
            long_match
                .strip_prefix("湾🌊 ")
                .unwrap()
                .strip_suffix(" rest")
                .unwrap(),
        ),
    ] {
        let doc = save(
            store.sql(),
            &ws,
            None,
            None,
            LibraryKind::Document,
            "Test source",
            body,
        )?;
        let found = search(store.sql(), &ws, query, None)?;
        let row = found.iter().find(|row| row.id == doc.id).unwrap();
        assert_eq!(row.excerpt, expected);
        assert!(row.excerpt.chars().count() <= 160);
        let selection = Selection {
            id: &row.id,
            revision: row.revision,
            offset: row.offset,
            excerpt: &row.excerpt,
        };
        assert_eq!(
            selection_title(store.sql(), &ws, selection)?,
            Some(doc.title)
        );
    }
    Ok(())
}

#[test]
fn multilingual_search_and_citations_follow_workspace_revision_and_deletion() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("library.db");
    let mut s = ChatStore::open(&path)?;
    let ws = s.current_workspace()?;
    let conv = s.current_conversation()?;
    let doc = save(
        s.sql(),
        &ws,
        None,
        None,
        LibraryKind::Document,
        "潮汐🌊",
        "東京湾の潮汐；TIDAL table；本地检索。",
    )?;
    for query in ["東京", "東京湾", "tal", "tidal", "检索", "本地检索", "？\""] {
        let hits = search(s.sql(), &ws, query, None)?;
        if ["tal", "？\""].contains(&query) {
            assert!(hits.is_empty())
        } else {
            assert_eq!(hits[0].id, doc.id)
        }
    }
    let binding = GatewayConnection {
        base_url: "http://127.0.0.1:1/v1".into(),
        model_id: "workbuddy/test".into(),
    };
    let turn = s.insert(&conv, "问题", &binding)?;
    s.save(turn.id, "答", crate::api::chat::ChatPhase::Completed, None)?;
    let sel = Selection {
        id: &doc.id,
        revision: doc.revision,
        offset: 0,
        excerpt: "東京湾",
    };
    assert!(cite(s.sql(), &ws, &conv, turn.id, Selection { offset: 1, ..sel }).is_err());
    cite(s.sql(), &ws, &conv, turn.id, sel)?;
    let other = create_workspace(s.sql(), "另一个")?;
    assert!(read(s.sql(), &ws, &doc.id).is_err());
    assert!(search(s.sql(), &other.id, "東京湾", None)?.is_empty());
    assert!(cite(s.sql(), &other.id, &conv, turn.id, sel).is_err());
    select_workspace(s.sql(), &ws)?;
    assert_eq!(s.current_conversation()?, conv);
    let newdoc = save(
        s.sql(),
        &ws,
        Some(&doc.id),
        Some(1),
        doc.kind,
        "原文",
        "新版文字",
    )?;
    assert!(
        save(
            s.sql(),
            &ws,
            Some(&doc.id),
            Some(1),
            doc.kind,
            "覆盖",
            "旧版本"
        )
        .is_err()
    );
    assert!(cite(s.sql(), &ws, &conv, turn.id, sel).is_err());
    assert!(search(s.sql(), &ws, "東京湾", None)?.is_empty());
    delete(s.sql(), &ws, &doc.id, newdoc.revision)?;
    assert!(read(s.sql(), &ws, &doc.id).is_err());
    assert!(search(s.sql(), &ws, "新版", None)?.is_empty());
    let mut turns = s.latest(&conv)?;
    load_sources(s.sql(), &conv, &mut turns)?;
    assert_eq!(turns[0].sources.as_ref().unwrap()[0].excerpt, "東京湾");
    Ok(())
}
