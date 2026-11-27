//! Best-effort remote shell cwd tracking for the SFTP follow feature.
//!
//! OSC 7 only works when the remote shell is configured to emit it. On Linux
//! we can also observe the interactive shell process directly: the exec
//! channel below runs on the same SSH connection as the PTY, so the shell's
//! parent is the same sshd worker as our `/bin/sh`. We locate the sibling
//! shell once, then print its `/proc/<pid>/cwd` as NUL-delimited paths.
//!
//! The command never writes to the remote shell, shell config or files. It
//! exits quietly on non-Linux hosts or restricted `/proc`, leaving OSC 7 as
//! the only mechanism there.

/// Upper bound for one remote cwd path, matching Linux's PATH_MAX.
pub const MAX_CWD_BYTES: usize = 4096;

/// Command sent over a second exec channel on the terminal's SSH connection.
///
/// `exec /bin/sh` replaces the login shell spawned for this exec channel, so
/// `$PPID` is the per-connection sshd worker. The interactive shell is another
/// child of that worker; `$$` excludes this shell itself.
pub const CWD_WATCH_COMMAND: &str = r#"exec /bin/sh -c '
[ -d /proc ] || exit 0
set -u
parent=$PPID
self=$$
shell_pid=
tries=0
while [ -z "$shell_pid" ] && [ "$tries" -lt 10 ]; do
  for d in /proc/[0-9]*; do
    pid=${d##*/}
    [ "$pid" = "$self" ] && continue
    [ -r "$d/stat" ] || continue
    stat=$(cat "$d/stat" 2>/dev/null) || continue
    rest=${stat##*) }
    set -- $rest
    [ "$2" = "$parent" ] || continue
    comm=$(cat "$d/comm" 2>/dev/null) || continue
    case "$comm" in
      bash|rbash|zsh|fish|sh|ash|dash|ksh|ksh93|mksh|pdksh|tcsh|csh|nu|elvish|busybox)
        shell_pid=$pid
        break
        ;;
    esac
  done
  [ -n "$shell_pid" ] && break
  tries=$((tries + 1))
  sleep 1
done
if [ -z "$shell_pid" ]; then
  exit 3
fi
last=
while kill -0 "$shell_pid" 2>/dev/null; do
  cwd=$(readlink "/proc/$shell_pid/cwd" 2>/dev/null) || break
  if [ "$cwd" != "$last" ]; then
    printf "%s\0" "$cwd"
    last=$cwd
  fi
  sleep 1
done
'"#;

/// Incremental NUL-delimited parser for [`CWD_WATCH_COMMAND`] output.
#[derive(Debug, Default)]
pub struct CwdParser {
    pending: Vec<u8>,
}

impl CwdParser {
    /// Consumes one output chunk and returns every complete absolute path.
    ///
    /// Invalid UTF-8, relative paths, empty entries and over-long paths are
    /// dropped. A partial path is carried to the next call; an unterminated
    /// path larger than [`MAX_CWD_BYTES`] is discarded to keep the buffer
    /// bounded.
    pub fn push(&mut self, data: &[u8]) -> Vec<String> {
        self.pending.extend_from_slice(data);
        let mut paths = Vec::new();
        let mut start = 0;
        while let Some(offset) = self.pending[start..].iter().position(|byte| *byte == 0) {
            let end = start + offset;
            let path = &self.pending[start..end];
            if path.len() <= MAX_CWD_BYTES && path.first() == Some(&b'/') {
                if let Ok(text) = std::str::from_utf8(path) {
                    paths.push(text.to_owned());
                }
            }
            start = end + 1;
        }
        if start > 0 {
            self.pending.drain(..start);
        }
        if self.pending.len() > MAX_CWD_BYTES {
            self.pending.clear();
        }
        paths
    }
}

#[cfg(test)]
mod tests {
    use super::{CwdParser, CWD_WATCH_COMMAND, MAX_CWD_BYTES};

    #[test]
    fn parses_multiple_paths_and_chunk_boundaries() {
        let mut parser = CwdParser::default();
        assert_eq!(parser.push(b"/home/qs\0/tmp"), vec!["/home/qs"]);
        assert_eq!(parser.push(b"\0/srv/app\0"), vec!["/tmp", "/srv/app"]);
    }

    #[test]
    fn ignores_relative_empty_invalid_and_overlong_paths() {
        let mut parser = CwdParser::default();
        assert!(parser.push(b"relative\0\0/\xff\0").is_empty());

        let mut overlong = vec![b'/'];
        overlong.resize(MAX_CWD_BYTES + 1, b'a');
        overlong.push(0);
        assert!(parser.push(&overlong).is_empty());
    }

    #[test]
    fn discards_an_unterminated_overlong_carry() {
        let mut parser = CwdParser::default();
        let oversized = vec![b'a'; MAX_CWD_BYTES + 1];
        assert!(parser.push(&oversized).is_empty());
        // The old unterminated bytes were dropped, so this NUL cannot revive
        // them; the following absolute path still parses.
        assert_eq!(parser.push(b"\0/tmp\0"), vec!["/tmp"]);
    }

    #[test]
    fn command_targets_only_linux_proc_and_never_writes() {
        assert!(CWD_WATCH_COMMAND.contains("[ -d /proc ] || exit 0"));
        assert!(CWD_WATCH_COMMAND.contains("readlink \"/proc/$shell_pid/cwd\""));
        assert!(!CWD_WATCH_COMMAND.contains("rm "));
    }
}
