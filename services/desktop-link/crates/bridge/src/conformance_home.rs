use anyhow::{ensure, Context, Result};
use std::{ffi::OsStr, path::Path};

/// Check the explicit run directory without opening credential or configuration files.
pub fn check(authorized: &Path, configured: Option<&OsStr>, disjoint: &[&Path]) -> Result<()> {
    let configured = Path::new(configured.context("set CODEX_HOME for this run")?);
    ensure!(
        authorized.is_absolute() && configured.is_absolute(),
        "--codex-home and CODEX_HOME must be absolute paths"
    );
    let authorized = authorized
        .canonicalize()
        .ok()
        .filter(|path| path.is_dir())
        .context("--codex-home must resolve to an existing authorized directory")?;
    ensure!(
        disjoint
            .iter()
            .all(|path| !authorized.starts_with(path) && !path.starts_with(&authorized)),
        "--codex-home must be separate from the project and working directory"
    );
    let configured = configured
        .canonicalize()
        .ok()
        .context("CODEX_HOME must resolve to the authorized directory")?;
    ensure!(
        configured == authorized,
        "CODEX_HOME does not match the authorized --codex-home directory"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_home_checks_the_resolved_directory_without_opening_its_contents() -> Result<()> {
        let root = tempfile::tempdir()?;
        let root = root.path().canonicalize()?;
        let home = root.join("home");
        let project = root.join("project");
        let working = root.join("working");
        let outside = root.join("home-other");
        let subdir = home.join("subdir");
        for path in [&home, &project, &working, &outside, &subdir] {
            std::fs::create_dir(path)?;
        }
        let unrelated = [project.as_path(), working.as_path()];
        check(&home, Some(home.as_os_str()), &unrelated)?;
        check(&home, Some(subdir.join("..").as_os_str()), &unrelated)?;

        for value in [&outside, &subdir, &home.join("..").join("home-other")] {
            assert!(check(&home, Some(value.as_os_str()), &unrelated).is_err());
        }
        assert!(check(&home, None, &unrelated).is_err());
        assert!(check(&home, Some(OsStr::new("")), &unrelated).is_err());
        assert!(check(&home, Some(OsStr::new("home")), &unrelated).is_err());
        assert!(check(Path::new("home"), Some(home.as_os_str()), &unrelated).is_err());
        assert!(check(&home, Some(root.join("missing").as_os_str()), &unrelated).is_err());
        assert!(check(&root.join("missing"), Some(home.as_os_str()), &unrelated).is_err());
        let file = root.join("file");
        std::fs::write(&file, [])?;
        assert!(check(&file, Some(file.as_os_str()), &unrelated).is_err());
        for shared in [&root, &project, &working] {
            assert!(check(shared, Some(shared.as_os_str()), &unrelated).is_err());
        }
        Ok(())
    }
}
