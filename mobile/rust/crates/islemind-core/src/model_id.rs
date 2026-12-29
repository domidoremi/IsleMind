/// A concrete Magpie WorkBuddy or WorkBuddy AI model, never a dynamic alias.
pub fn is_workbuddy(id: &str) -> bool {
    let Some(slug) = id
        .strip_prefix("workbuddy/")
        .or_else(|| id.strip_prefix("workbuddy-ai/"))
    else {
        return false;
    };
    !slug.eq_ignore_ascii_case("auto")
        && slug.len() <= 180
        && slug
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && slug
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}
