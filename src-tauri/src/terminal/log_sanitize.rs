//! Plain-text rendering for recorded terminal output.
//!
//! The log file keeps raw bytes for fidelity. Viewing/exporting runs this
//! state machine to remove terminal control sequences and approximate the
//! final visible text.

#[derive(Clone, Copy)]
enum State {
    Normal,
    Escape,
    Csi,
    Osc,
    OscEscape,
}

/// Converts raw terminal bytes to readable UTF-8 text.
pub fn sanitize_log_bytes(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let mut out = String::with_capacity(text.len());
    let mut line = String::new();
    let mut state = State::Normal;
    let mut chars = text.chars().peekable();

    while let Some(ch) = chars.next() {
        match state {
            State::Normal => match ch {
                '\x1b' => state = State::Escape,
                '\r' => {
                    if chars.peek() == Some(&'\n') {
                        chars.next();
                        flush_line(&mut out, &mut line);
                    } else {
                        // A bare CR returns to the start of the line. Keeping
                        // only the overwritten content matches progress bars.
                        line.clear();
                    }
                }
                '\n' => flush_line(&mut out, &mut line),
                '\x08' => {
                    line.pop();
                }
                '\t' => line.push('\t'),
                c if is_control(c) => {}
                c => line.push(c),
            },
            State::Escape => match ch {
                '[' => state = State::Csi,
                ']' => state = State::Osc,
                _ => state = State::Normal,
            },
            State::Csi => {
                // CSI ends at the first byte in the final-byte range.
                if ('\u{40}'..='\u{7e}').contains(&ch) {
                    state = State::Normal;
                }
            }
            State::Osc => match ch {
                '\x07' => state = State::Normal,
                '\x1b' => state = State::OscEscape,
                _ => {}
            },
            State::OscEscape => {
                state = if ch == '\\' {
                    State::Normal
                } else {
                    State::Osc
                };
            }
        }
    }

    if !line.is_empty() {
        out.push_str(&line);
    }
    out
}

fn flush_line(out: &mut String, line: &mut String) {
    out.push_str(line);
    out.push('\n');
    line.clear();
}

fn is_control(ch: char) -> bool {
    (ch as u32) < 0x20 || ch as u32 == 0x7f
}

#[cfg(test)]
mod tests {
    use super::sanitize_log_bytes;

    #[test]
    fn strips_sgr_and_keeps_text() {
        assert_eq!(sanitize_log_bytes(b"\x1b[31mred\x1b[0m\r\n"), "red\n");
    }

    #[test]
    fn strips_osc_titles() {
        assert_eq!(
            sanitize_log_bytes(b"\x1b]0;window title\x07hello\n"),
            "hello\n"
        );
    }

    #[test]
    fn applies_carriage_return_as_line_reset() {
        assert_eq!(
            sanitize_log_bytes(b"progress 10%\rprogress 50%\rprogress 100%\n"),
            "progress 100%\n"
        );
    }

    #[test]
    fn applies_backspace() {
        assert_eq!(sanitize_log_bytes(b"abc\x08d\n"), "abd\n");
    }

    #[test]
    fn preserves_utf8_and_replaces_invalid_bytes() {
        assert_eq!(sanitize_log_bytes("中文\n".as_bytes()), "中文\n");
        assert_eq!(sanitize_log_bytes(b"\xffok\n"), "�ok\n");
    }

    #[test]
    fn keeps_header_lines() {
        assert_eq!(
            sanitize_log_bytes(b"# QuickShell\n# host: x\noutput\n"),
            "# QuickShell\n# host: x\noutput\n"
        );
    }
}
