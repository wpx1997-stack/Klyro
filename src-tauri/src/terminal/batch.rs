//! Output batching for terminal reads.
//!
//! The reader loop calls [`BatchBuffer::push`] for every chunk it receives and
//! flushes the accumulated bytes either when they reach
//! [`FLUSH_THRESHOLD_BYTES`] or when [`FLUSH_INTERVAL_MS`] elapses, whichever
//! comes first.
//!
//! The timer lives in the reader loop, not here: this module is pure so it can
//! be tested without a runtime or a Tauri channel.

/// How often the reader loop flushes a partial batch.
pub const FLUSH_INTERVAL_MS: u64 = 8;

/// The byte count at which a batch flushes immediately.
///
/// The design specifies "16 KB" and leaves the exact value to the implementer.
/// The batching test flushes a 10,000 + 6,000 byte burst as one message, so the
/// threshold is 16,000 bytes.
pub const FLUSH_THRESHOLD_BYTES: usize = 16_000;

/// Accumulates raw terminal output until it is worth one IPC message.
#[derive(Debug, Default)]
pub struct BatchBuffer {
    bytes: Vec<u8>,
}

impl BatchBuffer {
    pub fn new() -> Self {
        BatchBuffer::default()
    }

    /// Appends output and returns the accumulated bytes once they reach
    /// [`FLUSH_THRESHOLD_BYTES`].
    ///
    /// Returns `None` while the batch is still below the threshold; the reader
    /// loop then flushes on its next timer tick.
    pub fn push(&mut self, data: &[u8]) -> Option<Vec<u8>> {
        self.bytes.extend_from_slice(data);
        if self.bytes.len() >= FLUSH_THRESHOLD_BYTES {
            Some(self.take())
        } else {
            None
        }
    }

    /// Whether there are pending bytes for the reader loop to flush on its
    /// timer tick.
    pub fn should_flush(&self) -> bool {
        !self.bytes.is_empty()
    }

    /// Takes the pending bytes, leaving the buffer empty.
    pub fn take(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::BatchBuffer;

    #[test]
    fn batch_flushes_at_16k() {
        let mut b = BatchBuffer::new();
        assert!(b.push(&vec![1; 10_000]).is_none());
        let flushed = b.push(&vec![2; 6_000]).expect("16k flush");
        assert_eq!(flushed.len(), 16_000);
        assert!(b.take().is_empty());
    }

    #[test]
    fn timer_flush_takes_pending_bytes() {
        let mut b = BatchBuffer::new();
        assert!(!b.should_flush());
        assert!(b.push(b"prompt").is_none());
        assert!(b.should_flush());
        assert_eq!(b.take(), b"prompt");
        assert!(!b.should_flush());
        assert!(b.take().is_empty());
    }
}
