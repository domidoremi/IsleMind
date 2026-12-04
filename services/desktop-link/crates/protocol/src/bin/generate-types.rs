use anyhow::{Context, Result};
use prost::Message;
use prost_types::{DescriptorProto, FileDescriptorSet};
use std::{fmt::Write, path::Path};

fn camel(value: &str) -> String {
    let mut output = String::new();
    let mut upper = false;
    for c in value.chars() {
        if c == '_' {
            upper = true;
        } else if upper {
            output.extend(c.to_uppercase());
            upper = false;
        } else {
            output.push(c);
        }
    }
    output
}
fn ts_name(value: &str) -> String {
    value
        .trim_start_matches(".islemind.desktoplink.v1.")
        .replace('.', "_")
}
fn walk(output: &mut String, prefix: &str, msg: &DescriptorProto) {
    let name = format!("{prefix}{}", msg.name.as_deref().unwrap());
    writeln!(output, "export interface {name} {{").unwrap();
    for field in &msg.field {
        if field.oneof_index.is_some() && !field.proto3_optional.unwrap_or(false) {
            continue;
        }
        let kind = match field.r#type.unwrap() {
            4 | 6 => "UInt64".into(),
            3 | 16 | 18 => "Int64".into(),
            8 => "boolean".into(),
            9 => "string".into(),
            12 => "readonly number[]".into(),
            11 => ts_name(field.type_name.as_deref().unwrap()),
            _ => "number".into(),
        };
        let kind = if field.label == Some(3) {
            format!("ReadonlyArray<{kind}>")
        } else if field.proto3_optional.unwrap_or(false) || field.r#type == Some(11) {
            format!("{kind} | null")
        } else {
            kind
        };
        writeln!(
            output,
            "  readonly {}: {kind}",
            camel(field.name.as_deref().unwrap())
        )
        .unwrap();
    }
    for (index, oneof) in msg.oneof_decl.iter().enumerate() {
        let fields: Vec<_> = msg
            .field
            .iter()
            .filter(|f| f.oneof_index == Some(index as i32) && !f.proto3_optional.unwrap_or(false))
            .collect();
        if fields.is_empty() {
            continue;
        }
        let variants: Vec<_> = fields
            .iter()
            .map(|f| {
                format!(
                    "{{ readonly {}: {} }}",
                    camel(f.name.as_deref().unwrap()),
                    match f.r#type.unwrap() {
                        11 => ts_name(f.type_name.as_deref().unwrap()),
                        9 => "string".into(),
                        8 => "boolean".into(),
                        3 | 16 | 18 => "Int64".into(),
                        4 | 6 => "UInt64".into(),
                        _ => "number".into(),
                    }
                )
            })
            .collect();
        writeln!(
            output,
            "  readonly {}: {} | null",
            camel(oneof.name.as_deref().unwrap()),
            variants.join(" | ")
        )
        .unwrap();
    }
    writeln!(output, "}}\n").unwrap();
    for nested in &msg.nested_type {
        walk(output, &format!("{name}_"), nested);
    }
}
fn main() -> Result<()> {
    let file = std::env::args()
        .nth(1)
        .context("usage: generate-types <typescript-output> [--check]")?;
    let check = std::env::args().any(|v| v == "--check");
    let set = FileDescriptorSet::decode(desktop_link_protocol::DESCRIPTOR)?;
    let mut output=format!("// Generated from services/desktop-link/protocol/desktop_link.proto. Do not edit.\n// schema: {}\nexport type UInt64 = string\nexport type Int64 = string\n\n",hex::encode(desktop_link_protocol::schema_fingerprint()));
    for f in set.file {
        for msg in f.message_type {
            walk(&mut output, "", &msg);
        }
    }
    let output = format!("{}\n", output.trim_end());
    if check {
        anyhow::ensure!(
            std::fs::read_to_string(&file)? == output,
            "stale TypeScript contract"
        );
    } else {
        if let Some(parent) = Path::new(&file).parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(file, output)?;
    }
    Ok(())
}
