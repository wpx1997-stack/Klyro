//! Application-level logging helpers.
//!
//! These logs are separate from per-session recordings: they rotate by size
//! and must never contain passwords, authentication packets, terminal input or
//! file contents.

/// Parses the `QS_LOG` override. Unknown or missing values fall back to `Info`.
pub fn parse_log_level(value: Option<&str>) -> log::LevelFilter {
    let normalized = value.map(|value| value.trim().to_ascii_lowercase());
    match normalized.as_deref() {
        Some("trace") => log::LevelFilter::Trace,
        Some("debug") => log::LevelFilter::Debug,
        Some("info") => log::LevelFilter::Info,
        Some("warn") => log::LevelFilter::Warn,
        Some("error") => log::LevelFilter::Error,
        _ => log::LevelFilter::Info,
    }
}

/// Reads the optional `QS_LOG` environment variable.
pub fn log_level_from_env() -> log::LevelFilter {
    parse_log_level(std::env::var("QS_LOG").ok().as_deref())
}

/// Strips control characters and caps a log field at `max_bytes`.
///
/// The cap is applied on UTF-8 boundaries, so multi-byte text is never split.
pub fn sanitize_log_field(input: &str, max_bytes: usize) -> String {
    let mut output = String::with_capacity(input.len().min(max_bytes));
    for ch in input.chars() {
        if ch.is_control() {
            continue;
        }
        if output.len() + ch.len_utf8() > max_bytes {
            break;
        }
        output.push(ch);
    }
    output
}

/// Records panics in the application log before chaining to the previous hook.
pub fn install_panic_hook() {
    use std::sync::Once;
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            log::error!("panic: {info}");
            previous(info);
        }));
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_strips_control_characters_and_caps_length() {
        let value = sanitize_log_field("a\u{0}b\nc\u{1b}[31m", 8);
        assert!(!value.contains('\u{0}'));
        assert!(!value.contains('\u{1b}'));
        assert!(value.len() <= 8);
    }

    #[test]
    fn sanitize_respects_utf8_boundaries() {
        let value = sanitize_log_field("日志目录", 5);
        assert_eq!(value, "日");
    }

    #[test]
    fn log_level_parsing_is_whitelisted_and_defaults_to_info() {
        assert_eq!(parse_log_level(Some("debug")), log::LevelFilter::Debug);
        assert_eq!(parse_log_level(Some(" ERROR ")), log::LevelFilter::Error);
        assert_eq!(parse_log_level(Some("verbose")), log::LevelFilter::Info);
        assert_eq!(parse_log_level(None), log::LevelFilter::Info);
    }
}
