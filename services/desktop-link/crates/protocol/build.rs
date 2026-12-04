use prost::Message;
use prost_types::{DescriptorProto, FileDescriptorSet};
use std::{env, path::PathBuf};

fn main() {
    env::set_var("PROTOC", protoc_bin_vendored::protoc_bin_path().unwrap());
    let root = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap()).join("../../protocol");
    let descriptor = PathBuf::from(env::var("OUT_DIR").unwrap()).join("desktop-link.bin");
    let mut cfg = prost_build::Config::new();
    cfg.boxed(".islemind.desktoplink.v1.PendingControl.control.approval");
    cfg.boxed(".islemind.desktoplink.v1.BridgeMessage.message.session_snapshot");
    cfg.boxed(".islemind.desktoplink.v1.BridgeMessage.message.unknown_command_observation");
    cfg.boxed(".islemind.desktoplink.v1.TransportFrame.frame.control");
    cfg.file_descriptor_set_path(&descriptor);
    cfg.type_attribute(".", "#[derive(serde::Serialize, serde::Deserialize)]");
    cfg.message_attribute(
        ".",
        "#[serde(default, deny_unknown_fields, rename_all = \"camelCase\")]",
    );
    cfg.enum_attribute(".", "#[serde(rename_all = \"camelCase\")]");
    cfg.compile_protos(&[root.join("desktop_link.proto")], &[&root])
        .unwrap();
    // u64 revisions must survive a JS round trip without IEEE-754 precision loss.
    let set = FileDescriptorSet::decode(std::fs::read(&descriptor).unwrap().as_slice()).unwrap();
    fn visit(cfg: &mut prost_build::Config, parent: &str, msg: &DescriptorProto) {
        let name = format!("{parent}.{}", msg.name.as_deref().unwrap());
        for field in &msg.field {
            if matches!(field.r#type, Some(4 | 6)) {
                assert_eq!(
                    field.label,
                    Some(1),
                    "review optional/repeated u64 JSON encoding"
                );
                cfg.field_attribute(
                    format!("{name}.{}", field.name.as_deref().unwrap()),
                    "#[serde(with = \"crate::json_u64\")]",
                );
            }
            if matches!(field.r#type, Some(3 | 16 | 18)) {
                let module = if field.proto3_optional.unwrap_or(false) {
                    "crate::json_i64_option"
                } else {
                    "crate::json_i64"
                };
                cfg.field_attribute(
                    format!("{name}.{}", field.name.as_deref().unwrap()),
                    format!("#[serde(with = \"{module}\")]"),
                );
            }
        }
        for nested in &msg.nested_type {
            visit(cfg, &name, nested);
        }
    }
    for file in &set.file {
        for msg in &file.message_type {
            visit(&mut cfg, file.package.as_deref().unwrap(), msg);
        }
    }
    cfg.compile_protos(&[root.join("desktop_link.proto")], &[&root])
        .unwrap();
    println!("cargo:rerun-if-changed={}", root.display());
}
