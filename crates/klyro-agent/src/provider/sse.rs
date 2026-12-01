//! 增量 Server-Sent Events 解码器。
//!
//! 网络 chunk 可能在任何字节处切开，因此不能假设一次读取就是一条完整事件。

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseEvent {
    pub event: Option<String>,
    pub data: String,
}

#[derive(Debug, Default)]
pub struct SseDecoder {
    buffer: Vec<u8>,
}

impl SseDecoder {
    /// 追加一个网络 chunk，返回其中已经完整的事件。
    ///
    /// 缓冲保持原始字节：UTF-8 多字节字符可能跨 chunk，提前解码会破坏中文。
    pub fn push(&mut self, chunk: &[u8]) -> Vec<SseEvent> {
        self.buffer.extend_from_slice(chunk);
        let mut events = Vec::new();
        while let Some((index, separator_len)) = next_boundary(&self.buffer) {
            let raw = String::from_utf8_lossy(&self.buffer[..index]).into_owned();
            self.buffer.drain(..index + separator_len);
            if let Some(event) = parse_event(&raw) {
                events.push(event);
            }
        }
        events
    }
}

fn next_boundary(buffer: &[u8]) -> Option<(usize, usize)> {
    let lf = find_subslice(buffer, b"\n\n").map(|index| (index, 2));
    let crlf = find_subslice(buffer, b"\r\n\r\n").map(|index| (index, 4));
    match (lf, crlf) {
        (Some(left), Some(right)) => Some(if left.0 <= right.0 { left } else { right }),
        (Some(left), None) => Some(left),
        (None, Some(right)) => Some(right),
        (None, None) => None,
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn parse_event(raw: &str) -> Option<SseEvent> {
    let mut event = None;
    let mut data = Vec::new();
    for line in raw.split('\n') {
        let line = line.trim_end_matches('\r');
        if line.is_empty() || line.starts_with(':') {
            continue;
        }
        let (field, value) = match line.split_once(':') {
            Some((field, value)) => (field, value.strip_prefix(' ').unwrap_or(value)),
            None => (line, ""),
        };
        match field {
            "event" => event = Some(value.to_string()),
            "data" => data.push(value.to_string()),
            _ => {}
        }
    }
    if data.is_empty() && event.is_none() {
        return None;
    }
    Some(SseEvent {
        event,
        data: data.join("\n"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_single_event() {
        let mut decoder = SseDecoder::default();
        let events = decoder.push(b"data: {\"a\":1}\n\n");
        assert_eq!(
            events,
            vec![SseEvent {
                event: None,
                data: "{\"a\":1}".into()
            }]
        );
    }

    #[test]
    fn handles_chunk_boundaries() {
        let mut decoder = SseDecoder::default();
        assert!(decoder.push(b"data: hel").is_empty());
        assert!(decoder.push(b"lo\n").is_empty());
        let events = decoder.push(b"\n");
        assert_eq!(
            events,
            vec![SseEvent {
                event: None,
                data: "hello".into()
            }]
        );
    }

    #[test]
    fn parses_multiple_events_and_crlf() {
        let mut decoder = SseDecoder::default();
        let events = decoder.push(b"data: a\r\n\r\ndata: b\r\n\r\n");
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].data, "a");
        assert_eq!(events[1].data, "b");
    }

    #[test]
    fn ignores_comments_and_joins_multiline_data() {
        let mut decoder = SseDecoder::default();
        let events = decoder.push(b": keep-alive\nevent: message\ndata: line1\ndata: line2\n\n");
        assert_eq!(
            events,
            vec![SseEvent {
                event: Some("message".into()),
                data: "line1\nline2".into(),
            }]
        );
    }

    #[test]
    fn passes_done_sentinel_as_data() {
        let mut decoder = SseDecoder::default();
        let events = decoder.push(b"data: [DONE]\n\n");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data, "[DONE]");
    }

    #[test]
    fn preserves_multibyte_utf8_across_chunks() {
        let mut decoder = SseDecoder::default();
        let bytes = "data: 你好\n\n".as_bytes();
        assert!(decoder.push(&bytes[..8]).is_empty());
        let events = decoder.push(&bytes[8..]);
        assert_eq!(events[0].data, "你好");
    }

    #[test]
    fn data_without_space_is_parsed() {
        let mut decoder = SseDecoder::default();
        let events = decoder.push(b"data:x\n\n");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data, "x");
    }

    #[test]
    fn data_strips_only_one_leading_space() {
        let mut decoder = SseDecoder::default();
        let events = decoder.push(b"data:  x\n\n");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data, " x");
    }

    #[test]
    fn empty_block_produces_no_event() {
        let mut decoder = SseDecoder::default();
        assert!(decoder.push(b"\n\n").is_empty());
    }

    #[test]
    fn ignores_unknown_fields() {
        let mut decoder = SseDecoder::default();
        let events = decoder.push(b"id: 7\nretry: 100\ndata: ok\n\n");
        assert_eq!(
            events,
            vec![SseEvent {
                event: None,
                data: "ok".into(),
            }]
        );
    }

    #[test]
    fn crlf_boundary_split_across_chunks() {
        let mut decoder = SseDecoder::default();
        assert!(decoder.push(b"data: a\r\n\r").is_empty());
        let events = decoder.push(b"\n");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data, "a");
    }

    #[test]
    fn incomplete_trailing_data_produces_no_event() {
        let mut decoder = SseDecoder::default();
        assert!(decoder.push(b"data: partial").is_empty());
    }
}
