use anyhow::{ensure, Context, Result};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    ffi::OsString,
    fs::{File, OpenOptions},
    io,
    os::windows::{ffi::OsStringExt, fs::OpenOptionsExt, io::AsRawHandle},
    path::{Path, PathBuf},
};
use tokio::process::Child;
use windows_sys::Win32::{
    Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_SHARE_READ,
    },
    System::Threading::QueryFullProcessImageNameW,
};

pub(crate) fn pin(path: &Path) -> Result<File> {
    // Keep the launch file open without write/delete sharing across CreateProcess and Hello.
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(path)
        .context("open Adapter image read-only")?;
    ensure!(file.metadata()?.is_file(), "Adapter image is not a file");
    Ok(file)
}

fn file_identity(file: &File) -> io::Result<(u32, u32, u32)> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // Both the file handle and destination record are valid for the synchronous call.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((
        info.dwVolumeSerialNumber,
        info.nFileIndexHigh,
        info.nFileIndexLow,
    ))
}

pub(crate) struct AdapterImage {
    pid: u32,
    image_sha256: String,
}

pub(crate) fn identify(pinned: File, child: &mut Child) -> Result<AdapterImage> {
    ensure!(
        child.try_wait()?.is_none(),
        "Adapter exited before image capture"
    );
    let pid = child.id().context("missing Adapter PID")?;
    let process = child
        .raw_handle()
        .context("missing Adapter process handle")?;
    let mut path = vec![0_u16; 32768];
    let mut length = path.len() as u32;
    // Use the handle owned by the original Child, never a new process opened by PID.
    if unsafe { QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut length) } == 0 {
        return Err(io::Error::last_os_error()).context("query live Adapter image");
    }
    let path = PathBuf::from(OsString::from_wide(&path[..length as usize]));
    ensure!(path.is_absolute(), "Adapter image path is not absolute");
    let mut actual = pin(&path)?;
    ensure!(
        file_identity(&actual)? == file_identity(&pinned)?,
        "live Adapter image differs from pinned launch file"
    );
    let mut digest = Sha256::new();
    io::copy(&mut actual, &mut digest).context("read live Adapter image")?;
    ensure!(
        child.try_wait()?.is_none(),
        "Adapter exited during image capture"
    );
    Ok(AdapterImage {
        pid,
        image_sha256: hex::encode(digest.finalize()),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StartupReceipt<'a> {
    schema: &'static str,
    source: &'static str,
    bridge_run_id: &'a str,
    profile_id: &'a str,
    session_id: &'a str,
    runtime_epoch: &'a str,
    create_command_id: &'a str,
    dispatch_attempt_id: &'a str,
    adapter_pid: u32,
    image_sha256: String,
}

pub(crate) struct EvidenceSink {
    output: PathBuf,
    bridge_run_id: String,
}

impl EvidenceSink {
    pub(crate) fn new(output: &Path) -> Self {
        Self {
            output: output.into(),
            bridge_run_id: desktop_link_core::new_id(),
        }
    }

    pub(crate) fn write(
        &self,
        image: AdapterImage,
        profile_id: &str,
        session_id: &str,
        runtime_epoch: &str,
        create_command_id: &str,
        dispatch_attempt_id: &str,
    ) -> Result<()> {
        ensure!(
            runtime_epoch.len() == 32 && runtime_epoch.bytes().all(|byte| byte.is_ascii_hexdigit()),
            "invalid Adapter capture epoch"
        );
        let record = StartupReceipt {
            schema: "islemind.desktop-link.windows-adapter-startup-capture.v1",
            source: "process_bound_adapter_image",
            bridge_run_id: &self.bridge_run_id,
            profile_id,
            session_id,
            runtime_epoch,
            create_command_id,
            dispatch_attempt_id,
            adapter_pid: image.pid,
            image_sha256: image.image_sha256,
        };
        let file = OpenOptions::new().write(true).create_new(true).open(
            self.output
                .join(format!("adapter-startup-{runtime_epoch}.json")),
        )?;
        serde_json::to_writer_pretty(&file, &record)?;
        file.sync_all()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::Read, process::Stdio};
    use tokio::process::Command;

    #[test]
    #[ignore = "spawned as an isolated child by the process image tests"]
    fn waiting_child() {
        let _ = io::stdin().read(&mut [0]);
    }

    fn spawn(executable: &Path) -> Result<Child> {
        Ok(Command::new(executable)
            .args([
                "--ignored",
                "--exact",
                "adapter_image::tests::waiting_child",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .creation_flags(0x08000000)
            .kill_on_drop(true)
            .spawn()?)
    }

    #[tokio::test]
    async fn captures_live_child_and_writes_exact_run_binding_once() -> Result<()> {
        let executable = std::env::current_exe()?;
        let pinned = pin(&executable)?;
        let mut child = spawn(&executable)?;
        let image = identify(pinned, &mut child)?;
        assert_eq!(Some(image.pid), child.id());
        let mut digest = Sha256::new();
        io::copy(&mut File::open(executable)?, &mut digest)?;
        assert_eq!(image.image_sha256, hex::encode(digest.finalize()));
        child.kill().await?;

        let output = tempfile::tempdir()?;
        let sink = EvidenceSink::new(output.path());
        let epoch = desktop_link_core::new_id();
        let pid = image.pid;
        let digest = image.image_sha256.clone();
        sink.write(image, "profile", "session", &epoch, "create", "attempt")?;
        let path = output.path().join(format!("adapter-startup-{epoch}.json"));
        let record: serde_json::Value = serde_json::from_reader(File::open(&path)?)?;
        assert_eq!(record["bridgeRunId"], sink.bridge_run_id);
        assert_eq!(record["runtimeEpoch"], epoch);
        assert_eq!(record["sessionId"], "session");
        assert_eq!(record["createCommandId"], "create");
        assert_eq!(record["dispatchAttemptId"], "attempt");
        assert_eq!(record["imageSha256"], digest);
        assert_eq!(record["adapterPid"], pid);
        assert!(sink
            .write(
                AdapterImage {
                    pid,
                    image_sha256: "other".into()
                },
                "other",
                "other",
                &epoch,
                "other",
                "other"
            )
            .is_err());
        assert_eq!(
            serde_json::from_reader::<_, serde_json::Value>(File::open(path)?)?,
            record
        );
        Ok(())
    }

    #[tokio::test]
    async fn rejects_same_bytes_from_wrong_file_and_an_exited_child() -> Result<()> {
        let executable = std::env::current_exe()?;
        let directory = tempfile::tempdir()?;
        let decoy = directory.path().join("other.exe");
        std::fs::copy(&executable, &decoy)?;
        let mut child = spawn(&executable)?;
        assert!(matches!(identify(pin(&decoy)?, &mut child), Err(error)
            if error.to_string().contains("differs from pinned launch file")));
        child.kill().await?;
        assert!(identify(pin(&executable)?, &mut child).is_err());
        Ok(())
    }
}
