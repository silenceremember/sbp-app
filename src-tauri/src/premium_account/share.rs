//! Exports require an explicit action in the main window.
//! No path, text or destination is supplied by the WebView.
use super::{Result, Session, account_login};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use image::{ExtendedColorType, GrayImage, ImageEncoder, Luma, codecs::png::PngEncoder};
use qrcode::{Color, EcLevel, QrCode};
use serde::{Deserialize, Serialize};
use std::{io::Write, path::Path};
use tauri::{Manager, State, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use zeroize::Zeroizing;

const FAILED: &str = "premium_share_failed";
const SAVE: &str = "premium_share_save";
const LIMIT: &str = "premium_share_qr_limit";
const PART_BYTES: usize = 850;

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Copy,
    Qr,
    File,
}

#[derive(Default, Serialize)]
pub struct ShareResult {
    done: bool,
    frames: Vec<String>,
}

fn save(path: &Path, key: &str) -> Result<()> {
    if !path
        .extension()
        .is_some_and(|s| s.eq_ignore_ascii_case("vpn"))
    {
        return Err(SAVE);
    }
    let mut file = tempfile::NamedTempFile::new_in(path.parent().ok_or(SAVE)?).map_err(|_| SAVE)?;
    file.write_all(key.as_bytes()).map_err(|_| SAVE)?;
    file.persist_noclobber(path).map_err(|_| SAVE)?;
    Ok(())
}

fn png(text: &str) -> Result<String> {
    let code =
        QrCode::with_error_correction_level(text.as_bytes(), EcLevel::L).map_err(|_| FAILED)?;
    let scale = 4;
    let side = (code.width() as u32 + 8) * scale;
    let image = GrayImage::from_fn(side, side, |x, y| {
        let coords = (
            (x / scale).wrapping_sub(4) as usize,
            (y / scale).wrapping_sub(4) as usize,
        );
        let dark =
            coords.0 < code.width() && coords.1 < code.width() && code[coords] == Color::Dark;
        Luma([if dark { 0 } else { 255 }])
    });
    let mut bytes = Zeroizing::new(Vec::new());
    PngEncoder::new(&mut *bytes)
        .write_image(image.as_raw(), side, side, ExtendedColorType::L8)
        .map_err(|_| FAILED)?;
    Ok(format!(
        "data:image/png;base64,{}",
        STANDARD.encode(&*bytes)
    ))
}

// Amnezia QR uses QDataStream framing over encoded text, excluding vpn://.
fn qr_frames(key: &str) -> Result<Vec<String>> {
    let data = key
        .strip_prefix("vpn://")
        .filter(|s| !s.is_empty())
        .ok_or(FAILED)?
        .as_bytes();
    let count = u8::try_from(data.len().div_ceil(PART_BYTES)).map_err(|_| LIMIT)?;
    data.chunks(PART_BYTES)
        .enumerate()
        .map(|(index, chunk)| {
            let mut frame = Zeroizing::new(Vec::with_capacity(chunk.len() + 8));
            frame.extend_from_slice(&1984u16.to_be_bytes());
            frame.extend_from_slice(&[count, index as u8]);
            frame.extend_from_slice(&(chunk.len() as u32).to_be_bytes());
            frame.extend_from_slice(chunk);
            png(&Zeroizing::new(URL_SAFE_NO_PAD.encode(&*frame)))
        })
        .collect()
}

fn visible_main(window: &WebviewWindow) -> bool {
    window.label() == "main"
        && window.is_visible().unwrap_or(false)
        && !window.is_minimized().unwrap_or(true)
}

fn export(window: WebviewWindow, format: Format) -> Result<ShareResult> {
    if !visible_main(&window) {
        return Err(FAILED);
    }
    let (question, button) = match format {
        Format::Copy => ("Скопировать ключ в буфер обмена?", "Скопировать"),
        Format::Qr => ("Показать QR-код на экране?", "Показать"),
        Format::File => ("Сохранить ключ в файле .vpn?", "Сохранить"),
    };
    let confirmed = window.dialog()
        .message(format!("{question}\n\nЛюбой, у кого есть ключ, сможет отключать устройства и передавать подписку дальше."))
        .title("Поделиться подпиской Amnezia Premium")
        .parent(&window)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(button.into(),"Отмена".into()))
        .blocking_show();
    if !confirmed || !visible_main(&window) {
        return Ok(ShareResult::default());
    }
    let key = account_login(window.app_handle())?;
    let mut frames = Vec::new();
    match format {
        Format::Copy => crate::qr::copy_subscription(&key, &window)?,
        Format::Qr => frames = qr_frames(&key)?,
        Format::File => {
            let Some(file) = window
                .dialog()
                .file()
                .set_parent(&window)
                .set_file_name("Amnezia Premium.vpn")
                .add_filter("Amnezia Premium", &["vpn"])
                .blocking_save_file()
            else {
                return Ok(ShareResult::default());
            };
            save(&file.into_path().map_err(|_| SAVE)?, &key)?;
        }
    }
    Ok(ShareResult { done: true, frames })
}

#[tauri::command]
pub async fn premium_share(
    window: WebviewWindow,
    session: State<'_, Session>,
    format: Format,
) -> Result<ShareResult> {
    // Don't allow replacing the account while its confirmation is visible.
    let _guard = session.0.try_lock().map_err(|_| "premium_busy")?;
    tauri::async_runtime::spawn_blocking(move || export(window, format))
        .await
        .map_err(|_| FAILED)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::premium_account::premium_is_key;

    fn sample(extra: usize) -> String {
        let data = serde_json::json!({
            "config_version": 2,
            "api_config": {"service_type":"amnezia-premium"},
            "auth_data": {"api_key":"synthetic-owner-key"},
            "extra": "x".repeat(extra),
        });
        format!("vpn://{}", URL_SAFE_NO_PAD.encode(data.to_string()))
    }

    #[test]
    fn png_frames_round_trip_through_the_native_scanner() {
        for (extra, count) in [(0, 1), (1000, 2)] {
            let key = sample(extra);
            let frames = qr_frames(&key).unwrap();
            assert_eq!(frames.len(), count);
            let mut decoded = b"vpn://".to_vec();
            for (index, frame) in frames.iter().enumerate() {
                let bytes = STANDARD
                    .decode(frame.strip_prefix("data:image/png;base64,").unwrap())
                    .unwrap();
                let image = image::load_from_memory(&bytes).unwrap().into_luma8();
                let codes = crate::qr::decode(image).unwrap();
                assert_eq!(codes.len(), 1);
                let packet = URL_SAFE_NO_PAD.decode(&codes[0]).unwrap();
                assert_eq!(&packet[..4], &[7, 192, count as u8, index as u8]);
                assert_eq!(&packet[4..8], &((packet.len() - 8) as u32).to_be_bytes());
                decoded.extend_from_slice(&packet[8..]);
            }
            assert_eq!(decoded, key.as_bytes());
            assert!(premium_is_key(String::from_utf8(decoded).unwrap()));
        }
    }

    #[test]
    fn qr_rejects_empty_or_unrepresentable_series() {
        assert_eq!(qr_frames("vpn://").err(), Some(FAILED));
        assert_eq!(
            qr_frames(&format!("vpn://{}", "A".repeat(PART_BYTES * 255 + 1))).err(),
            Some(LIMIT)
        );
    }

    #[test]
    fn vpn_file_preserves_the_full_key_and_never_overwrites() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("Premium.vpn");
        let key = sample(10);
        assert!(save(&file.with_extension("conf"), &key).is_err());
        save(&file, &key).unwrap();
        assert_eq!(save(&file, &sample(0)), Err(SAVE));
        let stored = std::fs::read_to_string(file).unwrap();
        assert_eq!(key, stored);
        assert!(premium_is_key(stored));
        assert_eq!(dir.path().read_dir().unwrap().count(), 1);
    }
}
