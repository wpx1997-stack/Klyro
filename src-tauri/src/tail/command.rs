//! Command construction and line framing for remote log tail.

const MAX_LINE_CHARS: usize = 4096;

/// Builds the remote `tail` command with a safely single-quoted path.
pub fn tail_command(path: &str) -> Result<String, String> {
    if path.is_empty() {
        return Err("日志路径不能为空".into());
    }
    if !path.starts_with('/') {
        return Err("日志路径必须是绝对路径".into());
    }
    if path.chars().any(char::is_control) {
        return Err("日志路径包含控制字符".into());
    }
    let escaped = path.replace('\'', "'\\''");
    Ok(format!("tail -F -n 200 -- '{escaped}'"))
}

/// Splits raw command output into display lines.
///
/// Only `\n` terminates a line. Every `\r` is removed so CRLF and bare-CR
/// progress text both render cleanly. Incomplete UTF-8 is carried until a
/// line boundary (or EOF), where it is decoded lossily.
#[derive(Default)]
pub struct LineAssembler {
    buffer: Vec<u8>,
    /// After capping an over-long partial line, drop bytes until its newline.
    discarding: bool,
}

impl LineAssembler {
    pub fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        self.buffer.extend_from_slice(bytes);
        let mut lines = Vec::new();
        let mut consumed = 0;
        while let Some(position) = self.buffer[consumed..]
            .iter()
            .position(|byte| *byte == b'\n')
        {
            let end = consumed + position;
            if self.discarding {
                // This newline ends the truncated physical line; emit nothing.
                self.discarding = false;
            } else {
                lines.push(decode_line(&self.buffer[consumed..end]));
            }
            consumed = end + 1;
        }
        if consumed > 0 {
            self.buffer.drain(..consumed);
        }

        if self.discarding {
            // Remainder of the same physical line: never split it into more
            // display lines.
            self.buffer.clear();
            return lines;
        }

        // A pathological line without a newline must not grow forever.
        if !self.buffer.is_empty() {
            let decoded = String::from_utf8_lossy(&self.buffer);
            if decoded.chars().count() > MAX_LINE_CHARS {
                lines.push(cap_line(decoded.replace('\r', "")));
                self.buffer.clear();
                self.discarding = true;
            }
        }
        lines
    }

    pub fn finish(&mut self) -> Option<String> {
        if self.discarding {
            self.buffer.clear();
            self.discarding = false;
            return None;
        }
        if self.buffer.is_empty() {
            return None;
        }
        let bytes = std::mem::take(&mut self.buffer);
        let line = cap_line(String::from_utf8_lossy(&bytes).replace('\r', ""));
        (!line.is_empty()).then_some(line)
    }
}

fn decode_line(bytes: &[u8]) -> String {
    cap_line(String::from_utf8_lossy(bytes).replace('\r', ""))
}

fn cap_line(line: String) -> String {
    if line.chars().count() <= MAX_LINE_CHARS {
        return line;
    }
    let mut capped: String = line.chars().take(MAX_LINE_CHARS).collect();
    capped.push('…');
    capped
}

#[cfg(test)]
mod tests {
    use super::{LineAssembler, tail_command};

    #[test]
    fn builds_a_quoted_tail_command() {
        assert_eq!(
            tail_command("/var/log/nginx/access.log").unwrap(),
            "tail -F -n 200 -- '/var/log/nginx/access.log'"
        );
        assert_eq!(
            tail_command("/var/log/a b'c.log").unwrap(),
            "tail -F -n 200 -- '/var/log/a b'\\''c.log'"
        );
        assert_eq!(
            tail_command("/var/log/中文.log").unwrap(),
            "tail -F -n 200 -- '/var/log/中文.log'"
        );
        assert!(tail_command("").is_err());
        assert!(tail_command("relative.log").is_err());
        assert!(tail_command("/var/log/a\nb.log").is_err());
        assert!(tail_command("/var/log/a\u{0}b.log").is_err());
    }

    #[test]
    fn assembles_lines_across_chunks_and_handles_crlf() {
        let mut lines = LineAssembler::default();
        assert!(lines.push(b"hel").is_empty());
        assert_eq!(lines.push(b"lo\r\nwor"), vec!["hello"]);
        assert_eq!(lines.push(b"ld\r\n"), vec!["world"]);
        assert_eq!(lines.finish(), None);
    }

    #[test]
    fn removes_bare_cr_without_splitting_and_flushes_eof() {
        let mut lines = LineAssembler::default();
        assert_eq!(
            lines.push(b"progress 10%\rprogress 50%"),
            Vec::<String>::new()
        );
        assert_eq!(lines.push(b"\nlast"), vec!["progress 10%progress 50%"]);
        assert_eq!(lines.finish(), Some("last".into()));
    }

    #[test]
    fn keeps_utf8_split_across_chunks() {
        let mut lines = LineAssembler::default();
        let bytes = "中\n".as_bytes();
        assert!(lines.push(&bytes[..1]).is_empty());
        assert_eq!(lines.push(&bytes[1..]), vec!["中"]);
    }

    #[test]
    fn caps_a_long_line() {
        let mut lines = LineAssembler::default();
        let long = vec![b'x'; 5000];
        let out = lines.push(&long);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].chars().count(), 4097);
        assert!(out[0].ends_with('…'));
    }

    #[test]
    fn discards_the_rest_of_a_capped_line_until_its_newline() {
        let mut lines = LineAssembler::default();
        let long = vec![b'x'; 5000];
        assert_eq!(lines.push(&long).len(), 1);

        assert!(lines.push(b"more of the same line").is_empty());
        assert_eq!(lines.push(b"\nnext\n"), vec!["next"]);
        assert_eq!(lines.finish(), None);
    }
}
