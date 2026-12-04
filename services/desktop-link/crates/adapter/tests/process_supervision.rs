#![cfg(all(windows, feature = "test-fixtures"))]
use std::{
    process::Command,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, WAIT_TIMEOUT},
    System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
};

#[test]
fn forced_owner_exit_reaps_the_inherited_windows_job_subtree() {
    let directory = tempfile::tempdir().unwrap();
    let witness = directory.path().join("child-pid");
    let mut command = Command::new(env!("CARGO_BIN_EXE_desktop-link-fixture-agent"));
    // A cross-compiled test executable can use an explicitly copied fixture.
    if let Some(path) = std::env::var_os("DESKTOP_LINK_FIXTURE") {
        command = Command::new(path);
    }
    use std::os::windows::process::CommandExt;
    let mut owner = command
        .arg("--supervision-probe")
        .arg(&witness)
        .creation_flags(0x08000000)
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !witness.is_file() {
        assert!(owner.try_wait().unwrap().is_none(), "probe owner failed");
        assert!(Instant::now() < deadline, "probe never spawned its child");
        std::thread::sleep(Duration::from_millis(20));
    }
    let pid: u32 = std::fs::read_to_string(witness).unwrap().parse().unwrap();
    unsafe {
        let child = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        assert!(!child.is_null());
        assert_eq!(WaitForSingleObject(child, 0), WAIT_TIMEOUT);
        owner.kill().unwrap();
        owner.wait().unwrap();
        let result = WaitForSingleObject(child, 5000);
        CloseHandle(child);
        assert_ne!(
            result, WAIT_TIMEOUT,
            "the child survived its Job Object owner"
        );
    }
}
