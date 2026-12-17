use arboard::{Clipboard, ImageData};
use fast_image_resize::images::Image as FirImage;
use fast_image_resize::{FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::codecs::jpeg::JpegEncoder;
use image::{DynamicImage, ImageReader, RgbaImage};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::cmp::Ordering;
use std::fs::{self, File};
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
use std::time::Instant;
use tauri::{AppHandle, Emitter};

const SUPPORTED_EXTS: &[&str] = &["jpg", "jpeg", "png", "webp", "gif", "bmp", "ico", "tga"];

#[derive(Serialize, Clone)]
pub struct ImageEntry {
    pub path: String,
    pub name: String,
    pub extension: String,
    pub size_bytes: u64,
}

#[derive(Serialize)]
pub struct FolderContext {
    pub current_index: usize,
    pub files: Vec<ImageEntry>,
}

#[derive(Serialize)]
pub struct MetadataEntry {
    pub key: String,
    pub value: String,
}

#[derive(Serialize)]
pub struct ImageMetadataReport {
    pub format: String,
    pub width: u32,
    pub height: u32,
    pub color_type: String,
    pub has_gps: bool,
    pub exif_fields: Vec<MetadataEntry>,
    pub text_chunks: Vec<MetadataEntry>,
}

#[derive(Deserialize)]
pub struct TransformSpec {
    pub rotate_deg: i32,
    pub flip_h: bool,
    pub flip_v: bool,
    pub crop_x: Option<u32>,
    pub crop_y: Option<u32>,
    pub crop_w: Option<u32>,
    pub crop_h: Option<u32>,
}

#[derive(Deserialize, Clone)]
pub struct BatchJobSpec {
    pub files: Vec<String>,
    pub output_dir: String,
    pub format: String,
    pub quality: u8,
    pub resize_mode: String,
    pub resize_value: u32,
    pub prevent_upscale: bool,
    pub name_pattern: String,
}

#[derive(Serialize, Clone)]
pub struct BatchProgressEvent {
    pub completed: usize,
    pub total: usize,
    pub current_file: String,
}

#[derive(Serialize)]
pub struct BatchSummary {
    pub processed: usize,
    pub failed: usize,
    pub bytes_before: u64,
    pub bytes_after: u64,
    pub elapsed_ms: u128,
    pub output_dir: String,
    pub errors: Vec<String>,
}

fn is_supported_image(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| SUPPORTED_EXTS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn natural_cmp(a: &str, b: &str) -> Ordering {
    let mut it_a = a.chars().peekable();
    let mut it_b = b.chars().peekable();

    loop {
        match (it_a.peek(), it_b.peek()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(&ca), Some(&cb)) if ca.is_ascii_digit() && cb.is_ascii_digit() => {
                let mut num_a = String::new();
                while let Some(&c) = it_a.peek() {
                    if c.is_ascii_digit() {
                        num_a.push(c);
                        it_a.next();
                    } else {
                        break;
                    }
                }
                let mut num_b = String::new();
                while let Some(&c) = it_b.peek() {
                    if c.is_ascii_digit() {
                        num_b.push(c);
                        it_b.next();
                    } else {
                        break;
                    }
                }
                let val_a: u128 = num_a.parse().unwrap_or(0);
                let val_b: u128 = num_b.parse().unwrap_or(0);
                match val_a.cmp(&val_b) {
                    Ordering::Equal => match num_a.len().cmp(&num_b.len()) {
                        Ordering::Equal => {}
                        ord => return ord,
                    },
                    ord => return ord,
                }
            }
            (Some(&ca), Some(&cb)) => {
                let la = ca.to_lowercase().next().unwrap_or(ca);
                let lb = cb.to_lowercase().next().unwrap_or(cb);
                match la.cmp(&lb) {
                    Ordering::Equal => {
                        it_a.next();
                        it_b.next();
                    }
                    ord => return ord,
                }
            }
        }
    }
}

fn load_and_transform_image(path: &str, spec: &TransformSpec) -> Result<DynamicImage, String> {
    let mut img =
        image::open(path).map_err(|e| format!("Bild konnte nicht dekodiert werden: {e}"))?;

    let norm_rot = ((spec.rotate_deg % 360) + 360) % 360;
    img = match norm_rot {
        90 => img.rotate90(),
        180 => img.rotate180(),
        270 => img.rotate270(),
        _ => img,
    };

    if spec.flip_h {
        img = img.fliph();
    }
    if spec.flip_v {
        img = img.flipv();
    }

    if let (Some(cx), Some(cy), Some(cw), Some(ch)) =
        (spec.crop_x, spec.crop_y, spec.crop_w, spec.crop_h)
    {
        let max_w = img.width();
        let max_h = img.height();
        if cx < max_w && cy < max_h && cw > 0 && ch > 0 {
            let safe_w = cw.min(max_w - cx);
            let safe_h = ch.min(max_h - cy);
            img = img.crop_imm(cx, cy, safe_w, safe_h);
        }
    }

    Ok(img)
}

fn compute_target_dims(
    src_w: u32,
    src_h: u32,
    mode: &str,
    value: u32,
    prevent_upscale: bool,
) -> (u32, u32) {
    if mode == "none" || value == 0 || src_w == 0 || src_h == 0 {
        return (src_w, src_h);
    }

    match mode {
        "width" => {
            if prevent_upscale && src_w <= value {
                return (src_w, src_h);
            }
            let ratio = value as f64 / src_w as f64;
            let dst_h = ((src_h as f64 * ratio).round() as u32).max(1);
            (value.max(1), dst_h)
        }
        "max_edge" => {
            let max_side = src_w.max(src_h);
            if prevent_upscale && max_side <= value {
                return (src_w, src_h);
            }
            let ratio = value as f64 / max_side as f64;
            let dst_w = ((src_w as f64 * ratio).round() as u32).max(1);
            let dst_h = ((src_h as f64 * ratio).round() as u32).max(1);
            (dst_w, dst_h)
        }
        "percent" => {
            let pct = value.clamp(1, 400);
            if prevent_upscale && pct >= 100 {
                return (src_w, src_h);
            }
            let ratio = pct as f64 / 100.0;
            let dst_w = ((src_w as f64 * ratio).round() as u32).max(1);
            let dst_h = ((src_h as f64 * ratio).round() as u32).max(1);
            (dst_w, dst_h)
        }
        _ => (src_w, src_h),
    }
}

fn resize_with_simd(img: DynamicImage, dst_w: u32, dst_h: u32) -> Result<DynamicImage, String> {
    let src_w = img.width();
    let src_h = img.height();
    if src_w == dst_w && src_h == dst_h {
        return Ok(img);
    }

    let rgba = img.to_rgba8();
    let src_image = FirImage::from_vec_u8(src_w, src_h, rgba.into_raw(), PixelType::U8x4)
        .map_err(|e| format!("Quellpuffer-Fehler: {e}"))?;

    let mut dst_image = FirImage::new(dst_w, dst_h, PixelType::U8x4);
    let mut resizer = Resizer::new();
    resizer
        .resize(
            &src_image,
            &mut dst_image,
            &ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3)),
        )
        .map_err(|e| format!("SIMD-Skalierung fehlgeschlagen: {e}"))?;

    let out_rgba = RgbaImage::from_raw(dst_w, dst_h, dst_image.into_vec())
        .ok_or_else(|| "Zielpuffer ungültig".to_string())?;
    Ok(DynamicImage::ImageRgba8(out_rgba))
}

fn sanitize_filename(raw: &str) -> String {
    let invalid = ['<', '>', ':', '"', '/', '\\', '|', '?', '*'];
    let cleaned: String = raw
        .chars()
        .map(|c| if invalid.contains(&c) { '_' } else { c })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "image".to_string()
    } else {
        trimmed.to_string()
    }
}

fn write_clean_image(img: &DynamicImage, dest: &Path, ext: &str, quality: u8) -> Result<(), String> {
    if ext == "jpg" || ext == "jpeg" {
        let rgb = img.to_rgb8();
        let mut out = File::create(dest)
            .map_err(|e| format!("Zieldatei konnte nicht erstellt werden: {e}"))?;
        let mut encoder = JpegEncoder::new_with_quality(&mut out, quality.clamp(10, 100));
        encoder
            .encode(
                rgb.as_raw(),
                rgb.width(),
                rgb.height(),
                image::ExtendedColorType::Rgb8,
            )
            .map_err(|e| format!("JPEG-Export fehlgeschlagen: {e}"))?;
    } else {
        img.save(dest)
            .map_err(|e| format!("Speichern fehlgeschlagen: {e}"))?;
    }
    Ok(())
}

fn read_png_text_chunks(path: &Path) -> Vec<MetadataEntry> {
    let mut results = Vec::new();
    let Ok(file) = File::open(path) else {
        return results;
    };
    let mut reader = BufReader::new(file);

    let mut sig = [0u8; 8];
    if reader.read_exact(&mut sig).is_err() || &sig != b"\x89PNG\r\n\x1a\n" {
        return results;
    }

    loop {
        let mut len_buf = [0u8; 4];
        if reader.read_exact(&mut len_buf).is_err() {
            break;
        }
        let len = u32::from_be_bytes(len_buf) as usize;

        let mut type_buf = [0u8; 4];
        if reader.read_exact(&mut type_buf).is_err() {
            break;
        }

        if &type_buf == b"IEND" || &type_buf == b"IDAT" {
            break;
        }

        if (&type_buf == b"tEXt" || &type_buf == b"iTXt") && len <= 2_000_000 {
            let mut data = vec![0u8; len];
            if reader.read_exact(&mut data).is_err() {
                break;
            }
            let _ = reader.seek(SeekFrom::Current(4));

            if let Some(null_pos) = data.iter().position(|&b| b == 0) {
                let key = String::from_utf8_lossy(&data[..null_pos]).to_string();
                let raw_val = if &type_buf == b"tEXt" {
                    String::from_utf8_lossy(&data[null_pos + 1..]).to_string()
                } else {
                    let rest = &data[null_pos + 1..];
                    if rest.len() > 2 && rest[0] == 0 {
                        let after_flags = &rest[2..];
                        let after_lang = after_flags
                            .iter()
                            .position(|&b| b == 0)
                            .map(|p| &after_flags[p + 1..])
                            .unwrap_or(after_flags);
                        let text_bytes = after_lang
                            .iter()
                            .position(|&b| b == 0)
                            .map(|p| &after_lang[p + 1..])
                            .unwrap_or(after_lang);
                        String::from_utf8_lossy(text_bytes).to_string()
                    } else {
                        "[Komprimierter iTXt-Block]".to_string()
                    }
                };

                let trimmed = if raw_val.chars().count() > 600 {
                    let short: String = raw_val.chars().take(600).collect();
                    format!("{short}…")
                } else {
                    raw_val
                };
                results.push(MetadataEntry {
                    key,
                    value: trimmed,
                });
            }
        } else if reader.seek(SeekFrom::Current(len as i64 + 4)).is_err() {
            break;
        }
    }

    results
}

#[tauri::command]
fn get_startup_file() -> Option<String> {
    std::env::args()
        .skip(1)
        .filter(|arg| !arg.starts_with('-'))
        .map(PathBuf::from)
        .find(|p| p.exists())
        .map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
fn load_folder_context(target_path: String) -> Result<FolderContext, String> {
    let target = PathBuf::from(&target_path);
    let folder = if target.is_dir() {
        target.clone()
    } else {
        target
            .parent()
            .ok_or_else(|| "Übergeordneter Ordner nicht gefunden".to_string())?
            .to_path_buf()
    };

    let read_dir =
        fs::read_dir(&folder).map_err(|e| format!("Fehler beim Lesen des Ordners: {e}"))?;

    let mut files: Vec<ImageEntry> = read_dir
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| path.is_file() && is_supported_image(path))
        .filter_map(|path| {
            let meta = fs::metadata(&path).ok()?;
            let name = path.file_name()?.to_string_lossy().to_string();
            let extension = path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_uppercase();
            Some(ImageEntry {
                path: path.to_string_lossy().to_string(),
                name,
                extension,
                size_bytes: meta.len(),
            })
        })
        .collect();

    files.sort_by(|a, b| natural_cmp(&a.name, &b.name));

    let current_index = if target.is_file() {
        let target_norm = target.to_string_lossy().to_lowercase();
        files
            .iter()
            .position(|f| f.path.to_lowercase() == target_norm)
            .unwrap_or(0)
    } else {
        0
    };

    Ok(FolderContext {
        current_index,
        files,
    })
}

#[tauri::command]
fn move_to_trash(file_path: String) -> Result<(), String> {
    trash::delete(&file_path)
        .map_err(|e| format!("Datei konnte nicht in den Papierkorb verschoben werden: {e}"))
}

#[tauri::command]
fn reveal_in_explorer(file_path: String) -> Result<(), String> {
    let p = Path::new(&file_path);
    if p.is_dir() {
        Command::new("explorer")
            .arg(&file_path)
            .spawn()
            .map_err(|e| format!("Explorer konnte nicht geöffnet werden: {e}"))?;
    } else {
        Command::new("explorer")
            .args(["/select,", &file_path])
            .spawn()
            .map_err(|e| format!("Explorer konnte nicht geöffnet werden: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
fn inspect_metadata(file_path: String) -> Result<ImageMetadataReport, String> {
    let path = PathBuf::from(&file_path);

    let reader = ImageReader::open(&path)
        .map_err(|e| format!("Datei konnte nicht gelesen werden: {e}"))?
        .with_guessed_format()
        .map_err(|e| format!("Bildformat unbekannt: {e}"))?;

    let format = reader
        .format()
        .map(|f| format!("{f:?}").to_uppercase())
        .unwrap_or_else(|| "UNBEKANNT".to_string());

    let (width, height) = reader
        .into_dimensions()
        .map_err(|e| format!("Abmessungen konnten nicht gelesen werden: {e}"))?;

    let color_type = ImageReader::open(&path)
        .ok()
        .and_then(|r| r.with_guessed_format().ok())
        .and_then(|r| r.decode().ok())
        .map(|img| format!("{:?}", img.color()))
        .unwrap_or_else(|| "—".to_string());

    let mut exif_fields = Vec::new();
    let mut has_gps = false;

    if let Ok(file) = File::open(&path) {
        let mut bufreader = BufReader::new(file);
        if let Ok(exif) = exif::Reader::new().read_from_container(&mut bufreader) {
            for field in exif.fields() {
                if field.ifd_num == exif::In::PRIMARY || field.ifd_num == exif::In::THUMBNAIL {
                    let tag_name = field.tag.to_string();
                    if tag_name.starts_with("GPS") {
                        has_gps = true;
                    }
                    let val = field.display_value().with_unit(&exif).to_string();
                    if !val.is_empty() && val.len() < 200 {
                        exif_fields.push(MetadataEntry {
                            key: tag_name,
                            value: val,
                        });
                    }
                }
            }
        }
    }

    let text_chunks = read_png_text_chunks(&path);

    Ok(ImageMetadataReport {
        format,
        width,
        height,
        color_type,
        has_gps,
        exif_fields,
        text_chunks,
    })
}

#[tauri::command]
fn copy_image_to_clipboard(file_path: String, transform: TransformSpec) -> Result<(u32, u32), String> {
    let img = load_and_transform_image(&file_path, &transform)?;
    let rgba = img.to_rgba8();
    let width = rgba.width();
    let height = rgba.height();

    let mut clipboard =
        Clipboard::new().map_err(|e| format!("Zwischenablage nicht erreichbar: {e}"))?;

    clipboard
        .set_image(ImageData {
            width: width as usize,
            height: height as usize,
            bytes: Cow::Borrowed(rgba.as_raw()),
        })
        .map_err(|e| format!("Bild konnte nicht kopiert werden: {e}"))?;

    Ok((width, height))
}

#[tauri::command]
fn save_processed_image(
    source_path: String,
    dest_path: String,
    transform: TransformSpec,
    quality: Option<u8>,
) -> Result<(), String> {
    let img = load_and_transform_image(&source_path, &transform)?;
    let dest = PathBuf::from(&dest_path);
    let ext = dest
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("png")
        .to_ascii_lowercase();

    write_clean_image(&img, &dest, &ext, quality.unwrap_or(92))
}

#[tauri::command]
async fn run_batch_convert(app: AppHandle, spec: BatchJobSpec) -> Result<BatchSummary, String> {
    if spec.files.is_empty() {
        return Err("Keine Dateien für die Stapelverarbeitung ausgewählt.".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let start = Instant::now();
        let out_dir = PathBuf::from(&spec.output_dir);
        fs::create_dir_all(&out_dir)
            .map_err(|e| format!("Zielordner konnte nicht erstellt werden: {e}"))?;

        let total = spec.files.len();
        let pad_width = total.to_string().len().max(3);
        let counter = AtomicUsize::new(0);
        let target_ext = spec.format.to_ascii_lowercase();

        let results: Vec<Result<(u64, u64), String>> = spec
            .files
            .par_iter()
            .enumerate()
            .map(|(idx, src_str)| {
                let src_path = Path::new(src_str);
                let orig_name = src_path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("Bild");

                let res = (|| -> Result<(u64, u64), String> {
                    let bytes_before = fs::metadata(src_path).map(|m| m.len()).unwrap_or(0);
                    let img = image::open(src_path)
                        .map_err(|e| format!("{orig_name}: Dekodierung fehlgeschlagen ({e})"))?;

                    let (dst_w, dst_h) = compute_target_dims(
                        img.width(),
                        img.height(),
                        &spec.resize_mode,
                        spec.resize_value,
                        spec.prevent_upscale,
                    );

                    let final_img = resize_with_simd(img, dst_w, dst_h)
                        .map_err(|e| format!("{orig_name}: {e}"))?;

                    let stem = src_path
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or("image");
                    let index_str = format!("{:0width$}", idx + 1, width = pad_width);
                    let dims_str = format!("{dst_w}x{dst_h}");

                    let rendered_name = spec
                        .name_pattern
                        .replace("{name}", stem)
                        .replace("{index}", &index_str)
                        .replace("{w}x{h}", &dims_str);
                    let safe_stem = sanitize_filename(&rendered_name);

                    let mut dest_path = out_dir.join(format!("{safe_stem}.{target_ext}"));
                    let mut suffix = 1u32;
                    while dest_path.exists() {
                        dest_path = out_dir.join(format!("{safe_stem}_{suffix}.{target_ext}"));
                        suffix += 1;
                    }

                    write_clean_image(&final_img, &dest_path, &target_ext, spec.quality)
                        .map_err(|e| format!("{orig_name}: {e}"))?;

                    let bytes_after = fs::metadata(&dest_path).map(|m| m.len()).unwrap_or(0);
                    Ok((bytes_before, bytes_after))
                })();

                let done = counter.fetch_add(1, AtomicOrdering::Relaxed) + 1;
                let _ = app.emit(
                    "batch-progress",
                    BatchProgressEvent {
                        completed: done,
                        total,
                        current_file: orig_name.to_string(),
                    },
                );

                res
            })
            .collect();

        let mut processed = 0usize;
        let mut failed = 0usize;
        let mut bytes_before = 0u64;
        let mut bytes_after = 0u64;
        let mut errors = Vec::new();

        for item in results {
            match item {
                Ok((b_in, b_out)) => {
                    processed += 1;
                    bytes_before += b_in;
                    bytes_after += b_out;
                }
                Err(err) => {
                    failed += 1;
                    if errors.len() < 10 {
                        errors.push(err);
                    }
                }
            }
        }

        Ok(BatchSummary {
            processed,
            failed,
            bytes_before,
            bytes_after,
            elapsed_ms: start.elapsed().as_millis(),
            output_dir: out_dir.to_string_lossy().to_string(),
            errors,
        })
    })
    .await
    .map_err(|e| format!("Hintergrund-Task abgebrochen: {e}"))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            get_startup_file,
            load_folder_context,
            move_to_trash,
            reveal_in_explorer,
            inspect_metadata,
            copy_image_to_clipboard,
            save_processed_image,
            run_batch_convert
        ])
        .run(tauri::generate_context!())
        .expect("Fehler beim Starten von RawSight");
}