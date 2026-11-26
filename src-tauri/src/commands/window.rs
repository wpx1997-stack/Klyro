//! Native window chrome commands.

use tauri::Window;

use crate::error::CommandError;

/// Matches the native Windows title bar and border to the app's resolved
/// header color so the frame and the web header read as one surface.
#[tauri::command]
pub fn set_window_chrome_color(window: Window, color: String) -> Result<(), CommandError> {
    #[cfg(target_os = "windows")]
    {
        set_caption_color(&window, &color)?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, color);
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn set_caption_color(window: &Window, color: &str) -> Result<(), CommandError> {
    use std::ffi::c_void;

    use windows::Win32::Graphics::Dwm::{
        DWMWA_BORDER_COLOR, DWMWA_CAPTION_COLOR, DwmSetWindowAttribute,
    };

    let hwnd = window
        .hwnd()
        .map_err(|error| CommandError::internal(error.to_string()))?;
    let value =
        parse_hex_color(color).map_err(|message| CommandError::new("invalid_input", message))?;
    unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_CAPTION_COLOR,
            &value as *const u32 as *const c_void,
            std::mem::size_of::<u32>() as u32,
        )
        .map_err(|error| CommandError::internal(error.to_string()))?;
        // Older Windows builds may reject the border attribute; the caption
        // color is the important surface, so border failure is non-fatal.
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            &value as *const u32 as *const c_void,
            std::mem::size_of::<u32>() as u32,
        );
    }
    Ok(())
}

/// Converts `#RRGGBB` (or `RRGGBB`) to a Windows `COLORREF` (`0x00BBGGRR`).
fn parse_hex_color(color: &str) -> Result<u32, String> {
    let trimmed = color.trim();
    let hex = trimmed.strip_prefix('#').unwrap_or(trimmed);
    if hex.len() != 6 || !hex.chars().all(|ch| ch.is_ascii_hexdigit()) {
        return Err(format!("无效的窗口颜色：{color}"));
    }
    let value = u32::from_str_radix(hex, 16).map_err(|error| error.to_string())?;
    let red = (value >> 16) & 0xff;
    let green = (value >> 8) & 0xff;
    let blue = value & 0xff;
    Ok(red | (green << 8) | (blue << 16))
}

#[cfg(test)]
mod tests {
    use super::parse_hex_color;

    #[test]
    fn parses_hex_as_windows_colorref() {
        assert_eq!(parse_hex_color("#eef1f6"), Ok(0x00f6f1ee));
        assert_eq!(parse_hex_color("EEF1F6"), Ok(0x00f6f1ee));
    }

    #[test]
    fn rejects_invalid_chrome_colors() {
        assert!(parse_hex_color("").is_err());
        assert!(parse_hex_color("#fff").is_err());
        assert!(parse_hex_color("#gggggg").is_err());
        assert!(parse_hex_color("red").is_err());
    }
}
