//! Reads local file paths copied in Windows Explorer.
//!
//! Explorer puts a file list on the clipboard as `CF_HDROP`; the browser
//! clipboard API cannot expose those paths, so Ctrl+V upload needs a small
//! native command. On non-Windows platforms this is a no-op.

use crate::error::CommandError;

/// Returns the file/folder paths currently on the clipboard.
///
/// An empty list means the clipboard has no file list (for example copied
/// text); the caller should stay silent in that case.
#[tauri::command]
pub fn read_clipboard_files() -> Result<Vec<String>, CommandError> {
    #[cfg(windows)]
    {
        windows_clipboard::read_file_list()
    }
    #[cfg(not(windows))]
    {
        Ok(Vec::new())
    }
}

#[cfg(windows)]
mod windows_clipboard {
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::DataExchange::{
        CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    };
    use windows::Win32::System::Ole::CF_HDROP;
    use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};

    use crate::error::CommandError;

    struct ClipboardGuard;

    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            // SAFETY: paired with a successful OpenClipboard above.
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    pub(super) fn read_file_list() -> Result<Vec<String>, CommandError> {
        // No file list means ordinary text/image clipboard content.
        if unsafe { IsClipboardFormatAvailable(CF_HDROP.0 as u32) }.is_err() {
            return Ok(Vec::new());
        }

        // SAFETY: the guard closes the clipboard on every return path.
        unsafe {
            OpenClipboard(None)
                .map_err(|error| CommandError::internal(format!("无法打开剪贴板：{error}")))?;
        }
        let _guard = ClipboardGuard;

        let handle: HANDLE = unsafe {
            GetClipboardData(CF_HDROP.0 as u32)
                .map_err(|error| CommandError::internal(format!("无法读取剪贴板：{error}")))?
        };
        let hdrop = HDROP(handle.0);

        // SAFETY: the clipboard still owns a valid HDROP list while the guard
        // keeps it open; DragQueryFileW only reads it.
        unsafe { collect_paths(hdrop) }
    }

    unsafe fn collect_paths(hdrop: HDROP) -> Result<Vec<String>, CommandError> {
        // `u32::MAX` asks for the item count.
        let count = unsafe { DragQueryFileW(hdrop, u32::MAX, None) };
        let mut paths = Vec::with_capacity(count as usize);

        for index in 0..count {
            let length = unsafe { DragQueryFileW(hdrop, index, None) };
            if length == 0 {
                continue;
            }
            let mut buffer = vec![0u16; length as usize + 1];
            let written = unsafe { DragQueryFileW(hdrop, index, Some(&mut buffer)) };
            if written == 0 {
                continue;
            }
            buffer.truncate(written as usize);
            if let Ok(path) = String::from_utf16(&buffer) {
                paths.push(path);
            }
        }
        Ok(paths)
    }
}
