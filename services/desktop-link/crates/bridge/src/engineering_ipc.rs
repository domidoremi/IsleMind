//! Acceptance-only recording of the typed Adapter IPC used by the main app.
use crate::admin::security::Descriptor;
use anyhow::{ensure, Context, Result};
use desktop_link_protocol::{AdapterEnvelope, CommandReceipt};
use std::{
    fs::File,
    io::{self, Write},
    os::windows::{ffi::OsStrExt, io::FromRawHandle},
    path::{Component, Path, Prefix},
    ptr::null_mut,
};
use windows_sys::Win32::{
    Foundation::{GENERIC_WRITE, INVALID_HANDLE_VALUE},
    Storage::FileSystem::{
        CreateFileW, GetVolumeInformationByHandleW, CREATE_NEW, FILE_ATTRIBUTE_NORMAL,
        FILE_SHARE_READ,
    },
};

// Volume capability flag from winnt.h; no additional windows-sys module is needed.
const FILE_PERSISTENT_ACLS: u32 = 0x0000_0008;
const TRACE_LIMIT: u64 = 64 * 1024 * 1024;

pub(crate) fn output_directory(path: &Path) -> Result<std::path::PathBuf> {
    ensure!(
        path.is_absolute() && path.is_dir(),
        "absolute acceptance output directory required"
    );
    let path = std::fs::canonicalize(path)?;
    ensure!(
        matches!(path.components().next(), Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))),
        "engineering IPC requires a local output directory"
    );
    Ok(path)
}

pub(crate) struct EngineeringIpc {
    file: File,
    seq: u64,
    bytes: u64,
}

impl EngineeringIpc {
    pub(crate) fn create(directory: &Path, epoch: &str) -> Result<Self> {
        ensure!(
            epoch.len() == 32
                && epoch
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
            "invalid engineering IPC epoch"
        );
        let path = directory.join(format!("adapter-engineering-{epoch}.jsonl"));
        let path = path
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>();
        let descriptor = Descriptor::current_user()?;
        // Set a protected current-user DACL at creation, before writing any task data.
        let handle = unsafe {
            CreateFileW(
                path.as_ptr(),
                GENERIC_WRITE,
                FILE_SHARE_READ,
                &descriptor.attributes(),
                CREATE_NEW,
                FILE_ATTRIBUTE_NORMAL,
                null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error()).context("create private engineering IPC trace");
        }
        // CreateFileW returned a new owned handle.
        let file = unsafe { File::from_raw_handle(handle) };
        let mut flags = 0;
        let found = unsafe {
            GetVolumeInformationByHandleW(
                handle,
                null_mut(),
                0,
                null_mut(),
                null_mut(),
                &mut flags,
                null_mut(),
                0,
            )
        };
        ensure!(
            found != 0 && flags & FILE_PERSISTENT_ACLS != 0,
            "engineering IPC volume cannot protect the trace"
        );
        Ok(Self {
            file,
            seq: 0,
            bytes: 0,
        })
    }

    pub(crate) fn record(&mut self, direction: &str, envelope: &AdapterEnvelope) -> Result<()> {
        self.record_with_receipt(direction, envelope, None)
    }

    pub(crate) fn record_completion(
        &mut self,
        envelope: &AdapterEnvelope,
        committed: &CommandReceipt,
    ) -> Result<()> {
        self.record_with_receipt("from_adapter", envelope, Some(committed))
    }

    fn record_with_receipt(
        &mut self,
        direction: &str,
        envelope: &AdapterEnvelope,
        committed: Option<&CommandReceipt>,
    ) -> Result<()> {
        let seq = self.seq + 1;
        let mut record = serde_json::json!({"seq":seq,"direction":direction,"envelope":envelope});
        if let Some(receipt) = committed {
            record["bridgeCommittedReceipt"] = serde_json::to_value(receipt)?;
        }
        let mut line = serde_json::to_vec(&record)?;
        line.push(b'\n');
        let bytes = self.bytes + line.len() as u64;
        ensure!(bytes <= TRACE_LIMIT, "engineering IPC trace byte limit");
        self.file.write_all(&line)?;
        self.file.sync_data()?;
        self.bytes = bytes;
        self.seq = seq;
        Ok(())
    }
}
