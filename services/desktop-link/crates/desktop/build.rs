fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        // Deterministic code-native development icon; no generated binary asset is checked in.
        let path =
            std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("bridge.ico");
        let mut image = vec![];
        image.extend_from_slice(&40u32.to_le_bytes());
        image.extend_from_slice(&32i32.to_le_bytes());
        image.extend_from_slice(&64i32.to_le_bytes());
        image.extend_from_slice(&1u16.to_le_bytes());
        image.extend_from_slice(&32u16.to_le_bytes());
        image.extend_from_slice(&[0; 24]);
        for y in 0i32..32 {
            for x in 0i32..32 {
                image.extend_from_slice(&[
                    143,
                    162,
                    36,
                    if (x - 16).pow(2) + (y - 16).pow(2) < 196 {
                        255
                    } else {
                        0
                    },
                ]);
            }
        }
        image.extend_from_slice(&[0; 128]);
        let mut ico = vec![0, 0, 1, 0, 1, 0, 32, 32, 0, 0, 1, 0, 32, 0];
        ico.extend_from_slice(&(image.len() as u32).to_le_bytes());
        ico.extend_from_slice(&22u32.to_le_bytes());
        ico.extend(image);
        std::fs::write(&path, ico).unwrap();
        tauri_build::try_build(
            tauri_build::Attributes::new()
                .windows_attributes(tauri_build::WindowsAttributes::new().window_icon_path(path)),
        )
        .unwrap();
    }
}
