use super::{GatewayError, Result};
use serde_json::Value;

const EVENT: usize = 256 * 1024;
const WIRE: usize = 8 * 1024 * 1024;
const OUTPUT: usize = 256 * 1024;

#[derive(Default)]
pub(super) struct Decoder {
    frames: Frames,
    text: Text,
}

#[derive(Default)]
pub(super) struct Frames {
    line: Vec<u8>,
    data: Vec<u8>,
    had_data: bool,
    error_event: bool,
    pending_cr: bool,
    saw_line: bool,
    wire_bytes: usize,
}

#[derive(Default)]
struct Text {
    stopped: bool,
    visible: bool,
    output_bytes: usize,
}

impl Decoder {
    pub(super) fn push(
        &mut self,
        bytes: &[u8],
        emit: &mut impl FnMut(&str) -> bool,
    ) -> Result<bool> {
        self.frames.push(bytes, |data| self.text.accept(data, emit))
    }
}

impl Frames {
    // Process physical SSE lines, not TCP frames. Buffer raw bytes until a full
    // event exists: both UTF-8 and the CRLF delimiter can be split anywhere.
    pub(super) fn push(
        &mut self,
        bytes: &[u8],
        mut accept: impl FnMut(&[u8]) -> Result<bool>,
    ) -> Result<bool> {
        if bytes.len() > WIRE - self.wire_bytes {
            return Err(GatewayError("limit"));
        }
        self.wire_bytes += bytes.len();
        for &b in bytes {
            if std::mem::take(&mut self.pending_cr) && b == b'\n' {
                continue;
            }
            if matches!(b, b'\r' | b'\n') {
                self.pending_cr = b == b'\r';
                if self.end_line(&mut accept)? {
                    return Ok(true);
                }
                self.line.clear();
            } else {
                if self.line.len() == EVENT {
                    return Err(GatewayError("limit"));
                }
                self.line.push(b);
            }
        }
        Ok(false)
    }

    fn end_line(&mut self, accept: &mut impl FnMut(&[u8]) -> Result<bool>) -> Result<bool> {
        let mut line = self.line.as_slice();
        if !self.saw_line {
            self.saw_line = true;
            line = line.strip_prefix(b"\xef\xbb\xbf").unwrap_or(line);
        }
        if !line.is_empty() {
            let (field, value) = match line.iter().position(|b| *b == b':') {
                Some(i) => (
                    &line[..i],
                    line[i + 1..].strip_prefix(b" ").unwrap_or(&line[i + 1..]),
                ),
                None => (line, &[][..]),
            };
            match field {
                b"data" => {
                    let separator = usize::from(self.had_data);
                    if value.len() + separator > EVENT - self.data.len() {
                        return Err(GatewayError("limit"));
                    }
                    if self.had_data {
                        self.data.push(b'\n');
                    }
                    self.data.extend_from_slice(value);
                    self.had_data = true;
                }
                b"event" => self.error_event = value == b"error",
                _ => {}
            }
            return Ok(false);
        }
        if std::mem::take(&mut self.error_event) {
            return Err(GatewayError("stream"));
        }
        if !std::mem::take(&mut self.had_data) {
            return Ok(false);
        }
        let result = accept(&self.data);
        self.data.clear();
        result
    }
}

impl Text {
    fn accept(&mut self, data: &[u8], emit: &mut impl FnMut(&str) -> bool) -> Result<bool> {
        if data == b"[DONE]" {
            return if self.stopped && self.visible {
                Ok(true)
            } else {
                Err(GatewayError("stream"))
            };
        }
        let value: Value = serde_json::from_slice(data).map_err(|_| GatewayError("stream"))?;
        if value.get("error").is_some_and(|v| !v.is_null()) {
            return Err(GatewayError("stream"));
        }
        let choices = value
            .get("choices")
            .and_then(Value::as_array)
            .ok_or(GatewayError("stream"))?;
        for choice in choices {
            if choice.get("index").and_then(Value::as_u64) != Some(0) {
                continue;
            }
            if let Some(delta) = choice.pointer("/delta/content").filter(|v| !v.is_null()) {
                let text = delta.as_str().ok_or(GatewayError("stream"))?;
                if self.stopped && !text.is_empty() {
                    return Err(GatewayError("stream"));
                }
                if text.len() > OUTPUT - self.output_bytes {
                    return Err(GatewayError("limit"));
                }
                self.output_bytes += text.len();
                self.visible |= !text.trim().is_empty();
                if !text.is_empty() && !emit(text) {
                    return Err(GatewayError("stream"));
                }
            }
            if let Some(reason) = choice.get("finish_reason").filter(|v| !v.is_null()) {
                if self.stopped {
                    return Err(GatewayError("stream"));
                }
                match reason.as_str() {
                    Some("stop") => self.stopped = true,
                    Some("length") => return Err(GatewayError("limit")),
                    _ => return Err(GatewayError("stream")),
                }
            }
        }
        Ok(false)
    }
}
