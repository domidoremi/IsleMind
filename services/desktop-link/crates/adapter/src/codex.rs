//! Validation for the pinned App Server surface. Extra object fields are forward compatible;
//! missing evidence and unknown states are never successful operation results.
use anyhow::{ensure, Context, Result};
use desktop_link_protocol::approval_requested_event::ActionDetail;
use serde_json::Value;
use std::path::{Component, Path};

#[derive(Clone, PartialEq)]
pub struct FilePatch {
    pub relative_paths: Vec<String>,
    pub details: Vec<ActionDetail>,
}

fn relative_patch_path(root: &Path, value: &str) -> Result<String> {
    ensure!(
        !value.is_empty() && value.len() <= 4096,
        "native patch path bound"
    );
    let path = Path::new(value);
    ensure!(
        !path.components().any(|p| matches!(p, Component::ParentDir)),
        "native patch parent traversal"
    );
    let mut existing = if path.is_absolute() {
        path.to_path_buf()
    } else {
        root.join(path)
    };
    let mut missing = Vec::new();
    let mut resolved = loop {
        match std::fs::canonicalize(&existing) {
            Ok(path) => break path,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                ensure!(missing.len() < 64, "native patch directory depth");
                missing.push(
                    existing
                        .file_name()
                        .context("native patch filename")?
                        .to_os_string(),
                );
                existing = existing
                    .parent()
                    .context("native patch parent")?
                    .to_path_buf();
            }
            Err(error) => return Err(error.into()),
        }
    };
    for part in missing.into_iter().rev() {
        resolved.push(part);
    }
    let relative = resolved
        .strip_prefix(root)
        .context("native patch outside authorized project")?;
    ensure!(
        !relative.as_os_str().is_empty(),
        "native patch targets project directory"
    );
    Ok(relative
        .to_str()
        .context("native patch path encoding")?
        .to_owned())
}

pub fn file_patch(changes: &Value, working_directory: &Path) -> Result<FilePatch> {
    let root = std::fs::canonicalize(working_directory).context("native patch project")?;
    let changes = changes.as_array().context("native patch changes")?;
    ensure!(
        !changes.is_empty() && changes.len() <= 16,
        "native patch file count"
    );
    let mut patch = FilePatch {
        relative_paths: vec![],
        details: vec![],
    };
    let mut total = 0;
    for change in changes {
        let path =
            relative_patch_path(&root, change["path"].as_str().context("native patch path")?)?;
        ensure!(
            !patch.relative_paths.contains(&path),
            "duplicate native patch path"
        );
        let kind = change["kind"]["type"]
            .as_str()
            .context("native patch kind")?;
        ensure!(
            matches!(kind, "add" | "delete" | "update"),
            "unknown native patch kind"
        );
        ensure!(
            change["kind"]["move_path"].is_null(),
            "native patch moves require separate mapping"
        );
        let diff = change["diff"].as_str().context("native patch diff")?;
        ensure!(!diff.is_empty(), "native patch diff unavailable");
        total += path.len() + diff.len();
        ensure!(total <= 20 * 1024, "native patch presentation bound");
        patch.details.push(ActionDetail {
            label: format!("{kind} {path}"),
            value: diff.into(),
        });
        patch.relative_paths.push(path);
    }
    Ok(patch)
}

pub fn turn(value: &Value) -> Result<(&str, &str)> {
    let id = identifier(&value["id"])?;
    value["items"].as_array().context("native turn items")?;
    let status = value["status"].as_str().context("native turn status")?;
    ensure!(
        matches!(
            status,
            "inProgress" | "completed" | "interrupted" | "failed"
        ),
        "unknown native turn status"
    );
    Ok((id, status))
}

pub fn identifier(value: &Value) -> Result<&str> {
    let id = value.as_str().context("native identifier")?;
    ensure!(!id.is_empty() && id.len() <= 512, "native identifier bound");
    Ok(id)
}

pub fn steer(value: &Value, expected: &str) -> Result<()> {
    ensure!(
        identifier(&value["turnId"])? == expected,
        "native steer target"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn missing_required_fields_and_wrong_targets_are_not_evidence() {
        assert!(turn(&json!({"id":"t","status":"inProgress"})).is_err());
        assert!(turn(&json!({"id":"t","items":[],"status":"future"})).is_err());
        assert!(turn(&json!({"id":"t","items":[],"status":"inProgress","extra":true})).is_ok());
        assert!(steer(&json!({}), "t").is_err());
        assert!(steer(&json!({"turnId":"other"}), "t").is_err());
        assert!(steer(&json!({"turnId":"t"}), "t").is_ok());
    }

    #[test]
    fn file_patch_requires_complete_scoped_paths_and_bounded_diff() {
        let project = tempfile::tempdir().unwrap();
        let changes = json!([{"path":"new/file.py","kind":{"type":"add"},"diff":"+value = 1\n"}]);
        let patch = file_patch(&changes, project.path()).unwrap();
        assert_eq!(patch.relative_paths.len(), 1);
        assert_eq!(patch.details[0].value, "+value = 1\n");
        for invalid in [
            json!([]),
            json!([{"path":"../outside.py","kind":{"type":"update"},"diff":"+x"}]),
            json!([{"path":"a.py","kind":{"type":"update","move_path":"b.py"},"diff":"+x"}]),
            json!([{"path":"a.py","kind":{"type":"update"},"diff":""}]),
            json!([{"path":"a.py","kind":{"type":"update"},"diff":"x".repeat(21 * 1024)}]),
            json!([changes[0].clone(), changes[0].clone()]),
        ] {
            assert!(file_patch(&invalid, project.path()).is_err());
        }
        let outside = tempfile::tempdir().unwrap();
        assert!(file_patch(
            &json!([{"path":outside.path().join("outside.py"),"kind":{"type":"add"},"diff":"+x"}]),
            project.path()
        )
        .is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.path(), project.path().join("escape")).unwrap();
            assert!(file_patch(
                &json!([{"path":"escape/outside.py","kind":{"type":"add"},"diff":"+x"}]),
                project.path()
            )
            .is_err());
        }
    }
}
