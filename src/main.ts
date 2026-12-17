import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";

interface ImageEntry {
  path: string;
  name: string;
  extension: string;
  size_bytes: number;
}

interface FolderContext {
  current_index: number;
  files: ImageEntry[];
}

interface MetadataEntry {
  key: string;
  value: string;
}

interface ImageMetadataReport {
  format: string;
  width: number;
  height: number;
  color_type: string;
  has_gps: boolean;
  exif_fields: MetadataEntry[];
  text_chunks: MetadataEntry[];
}

interface TransformSpec {
  rotate_deg: number;
  flip_h: boolean;
  flip_v: boolean;
  crop_x: number | null;
  crop_y: number | null;
  crop_w: number | null;
  crop_h: number | null;
}

interface BatchProgressEvent {
  completed: number;
  total: number;
  current_file: string;
}

interface BatchSummary {
  processed: number;
  failed: number;
  bytes_before: number;
  bytes_after: number;
  elapsed_ms: number;
  output_dir: string;
  errors: string[];
}

const SUPPORTED_FILTER = ["jpg", "jpeg", "png", "webp", "gif", "bmp", "ico", "tga"];

// Viewer State
let files: ImageEntry[] = [];
let currentIndex = -1;
let zoom = 1;
let panX = 0;
let panY = 0;
let rotation = 0;
let flipX = 1;
let flipY = 1;
let isPanning = false;
let dragStartX = 0;
let dragStartY = 0;

// Crop State
let isCropping = false;
let cropRect = { x: 0, y: 0, w: 0, h: 0 };
let imgStageBounds = { x: 0, y: 0, w: 0, h: 0 };
let cropDragMode: string | null = null;
let cropDragOrigin = { mouseX: 0, mouseY: 0, x: 0, y: 0, w: 0, h: 0 };

// Batch State
let batchSourceFiles: string[] = [];
let batchRunning = false;
let lastBatchOutputDir = "";

// DOM Elements
const stage = document.getElementById("stage") as HTMLDivElement;
const imgEl = document.getElementById("viewport-img") as HTMLImageElement;
const emptyState = document.getElementById("empty-state") as HTMLDivElement;
const dropOverlay = document.getElementById("drop-overlay") as HTMLDivElement;
const toastEl = document.getElementById("toast") as HTMLDivElement;

const cropLayer = document.getElementById("crop-layer") as HTMLDivElement;
const cropBox = document.getElementById("crop-box") as HTMLDivElement;
const cropBadge = document.getElementById("crop-badge") as HTMLDivElement;

const metaPanel = document.getElementById("meta-panel") as HTMLElement;
const metaContent = document.getElementById("meta-content") as HTMLDivElement;

// Batch DOM Elements
const batchBackdrop = document.getElementById("batch-backdrop") as HTMLDivElement;
const batchSourceInfo = document.getElementById("batch-source-info") as HTMLSpanElement;
const batchOutDirInput = document.getElementById("batch-out-dir") as HTMLInputElement;
const batchResizeMode = document.getElementById("batch-resize-mode") as HTMLSelectElement;
const batchResizeVal = document.getElementById("batch-resize-val") as HTMLInputElement;
const batchNoUpscale = document.getElementById("batch-no-upscale") as HTMLInputElement;
const batchFormat = document.getElementById("batch-format") as HTMLSelectElement;
const batchQualityWrap = document.getElementById("batch-quality-wrap") as HTMLDivElement;
const batchQuality = document.getElementById("batch-quality") as HTMLInputElement;
const batchQualityLabel = document.getElementById("batch-quality-label") as HTMLElement;
const batchPattern = document.getElementById("batch-pattern") as HTMLInputElement;
const batchPreviewName = document.getElementById("batch-preview-name") as HTMLDivElement;
const batchProgressBox = document.getElementById("batch-progress-box") as HTMLDivElement;
const batchProgressFill = document.getElementById("batch-progress-fill") as HTMLDivElement;
const batchProgressText = document.getElementById("batch-progress-text") as HTMLDivElement;
const batchResultBox = document.getElementById("batch-result-box") as HTMLDivElement;
const btnBatchStart = document.getElementById("btn-batch-start") as HTMLButtonElement;
const btnBatchOpenOut = document.getElementById("btn-batch-open-out") as HTMLButtonElement;

// Toolbar & Statusbar
const statusIndex = document.getElementById("status-index") as HTMLSpanElement;
const statusName = document.getElementById("status-name") as HTMLSpanElement;
const statusDims = document.getElementById("status-dims") as HTMLSpanElement;
const statusZoom = document.getElementById("status-zoom") as HTMLSpanElement;
const statusSize = document.getElementById("status-size") as HTMLSpanElement;

const btnPrev = document.getElementById("btn-prev") as HTMLButtonElement;
const btnNext = document.getElementById("btn-next") as HTMLButtonElement;
const btnFit = document.getElementById("btn-fit") as HTMLButtonElement;
const btn100 = document.getElementById("btn-100") as HTMLButtonElement;
const btnRotLeft = document.getElementById("btn-rot-left") as HTMLButtonElement;
const btnRotRight = document.getElementById("btn-rot-right") as HTMLButtonElement;
const btnFlipH = document.getElementById("btn-flip-h") as HTMLButtonElement;
const btnFlipV = document.getElementById("btn-flip-v") as HTMLButtonElement;
const btnCrop = document.getElementById("btn-crop") as HTMLButtonElement;
const btnBatch = document.getElementById("btn-batch") as HTMLButtonElement;
const btnCopy = document.getElementById("btn-copy") as HTMLButtonElement;
const btnSave = document.getElementById("btn-save") as HTMLButtonElement;
const btnInfo = document.getElementById("btn-info") as HTMLButtonElement;
const btnExplorer = document.getElementById("btn-explorer") as HTMLButtonElement;
const btnTrash = document.getElementById("btn-trash") as HTMLButtonElement;

let toastTimer: number | undefined;
function showToast(message: string): void {
  toastEl.textContent = message;
  toastEl.hidden = false;
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.hidden = true;
  }, 2500);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function updateToolbarState(): void {
  const hasImage = currentIndex >= 0 && currentIndex < files.length;
  btnPrev.disabled = !hasImage || files.length <= 1;
  btnNext.disabled = !hasImage || files.length <= 1;
  btnFit.disabled = !hasImage;
  btn100.disabled = !hasImage;
  btnRotLeft.disabled = !hasImage;
  btnRotRight.disabled = !hasImage;
  btnFlipH.disabled = !hasImage;
  btnFlipV.disabled = !hasImage;
  btnCrop.disabled = !hasImage;
  btnCopy.disabled = !hasImage;
  btnSave.disabled = !hasImage;
  btnInfo.disabled = !hasImage;
  btnExplorer.disabled = !hasImage;
  btnTrash.disabled = !hasImage;
}

function applyTransform(): void {
  imgEl.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom}) rotate(${rotation}deg) scaleX(${flipX}) scaleY(${flipY})`;
  imgEl.classList.toggle("pixelated", zoom >= 3);
  statusZoom.textContent = `${Math.round(zoom * 100)}%`;
}

function fitToWindow(allowUpscale = false): void {
  if (!imgEl.naturalWidth || !imgEl.naturalHeight) return;
  const rect = stage.getBoundingClientRect();
  const isRotated90 = Math.abs(rotation % 180) === 90;
  const effW = isRotated90 ? imgEl.naturalHeight : imgEl.naturalWidth;
  const effH = isRotated90 ? imgEl.naturalWidth : imgEl.naturalHeight;

  const padding = 28;
  const scaleX = (rect.width - padding) / effW;
  const scaleY = (rect.height - padding) / effH;
  const fitScale = Math.min(scaleX, scaleY);

  zoom = allowUpscale ? fitScale : Math.min(fitScale, 1);
  panX = 0;
  panY = 0;
  applyTransform();
}

function setActualSize(): void {
  if (isCropping) exitCropMode();
  zoom = 1;
  panX = 0;
  panY = 0;
  applyTransform();
}

// --- Crop Logik ---
function getEffectiveDimensions(): { w: number; h: number } {
  const isRotated90 = Math.abs(rotation % 180) === 90;
  return {
    w: isRotated90 ? imgEl.naturalHeight : imgEl.naturalWidth,
    h: isRotated90 ? imgEl.naturalWidth : imgEl.naturalHeight,
  };
}

function computePixelCrop(): { x: number; y: number; w: number; h: number } | null {
  if (!isCropping || imgStageBounds.w <= 0 || imgStageBounds.h <= 0) return null;
  const eff = getEffectiveDimensions();
  const scaleX = eff.w / imgStageBounds.w;
  const scaleY = eff.h / imgStageBounds.h;

  const x = Math.max(0, Math.round((cropRect.x - imgStageBounds.x) * scaleX));
  const y = Math.max(0, Math.round((cropRect.y - imgStageBounds.y) * scaleY));
  const w = Math.max(1, Math.round(cropRect.w * scaleX));
  const h = Math.max(1, Math.round(cropRect.h * scaleY));
  return { x, y, w, h };
}

function renderCropBox(): void {
  cropBox.style.left = `${cropRect.x}px`;
  cropBox.style.top = `${cropRect.y}px`;
  cropBox.style.width = `${cropRect.w}px`;
  cropBox.style.height = `${cropRect.h}px`;

  const px = computePixelCrop();
  if (px) {
    cropBadge.textContent = `${px.w} × ${px.h} px`;
  }
}

function enterCropMode(): void {
  if (currentIndex < 0 || !imgEl.naturalWidth) return;
  fitToWindow(false);
  isCropping = true;
  btnCrop.classList.add("active");

  const stageRect = stage.getBoundingClientRect();
  const imgRect = imgEl.getBoundingClientRect();

  imgStageBounds = {
    x: imgRect.left - stageRect.left,
    y: imgRect.top - stageRect.top,
    w: imgRect.width,
    h: imgRect.height,
  };

  const marginX = imgStageBounds.w * 0.15;
  const marginY = imgStageBounds.h * 0.15;
  cropRect = {
    x: imgStageBounds.x + marginX,
    y: imgStageBounds.y + marginY,
    w: imgStageBounds.w - marginX * 2,
    h: imgStageBounds.h - marginY * 2,
  };

  cropLayer.hidden = false;
  renderCropBox();
}

function exitCropMode(): void {
  isCropping = false;
  cropDragMode = null;
  cropLayer.hidden = true;
  btnCrop.classList.remove("active");
}

function buildTransformSpec(): TransformSpec {
  const crop = computePixelCrop();
  return {
    rotate_deg: rotation,
    flip_h: flipX === -1,
    flip_v: flipY === -1,
    crop_x: crop ? crop.x : null,
    crop_y: crop ? crop.y : null,
    crop_w: crop ? crop.w : null,
    crop_h: crop ? crop.h : null,
  };
}

// --- Batch-Studio Logik ---
function updateBatchPreview(): void {
  batchSourceInfo.textContent = `${batchSourceFiles.length} ${
    batchSourceFiles.length === 1 ? "Bild" : "Bilder"
  } ausgewählt`;

  const mode = batchResizeMode.value;
  batchResizeVal.disabled = mode === "none";
  batchNoUpscale.disabled = mode === "none";

  const fmt = batchFormat.value;
  batchQualityWrap.style.opacity = fmt === "png" ? "0.4" : "1";
  batchQuality.disabled = fmt === "png";

  let sampleStem = "beispielbild";
  if (batchSourceFiles.length > 0) {
    const first = batchSourceFiles[0];
    const slash = Math.max(first.lastIndexOf("\\"), first.lastIndexOf("/"));
    const fileName = slash >= 0 ? first.slice(slash + 1) : first;
    const dot = fileName.lastIndexOf(".");
    sampleStem = dot > 0 ? fileName.slice(0, dot) : fileName;
  }

  const previewDim =
    mode === "none"
      ? "Original"
      : mode === "percent"
      ? `${batchResizeVal.value}%`
      : `${batchResizeVal.value}px`;

  const pattern = batchPattern.value.trim() || "{name}";
  const rendered = pattern
    .replace(/\{name\}/g, sampleStem)
    .replace(/\{index\}/g, "001")
    .replace(/\{w\}x\{h\}/g, previewDim);

  batchPreviewName.textContent = `Vorschau: ${rendered}.${fmt}`;
}

function openBatchModal(): void {
  if (isCropping) exitCropMode();

  if (files.length > 0) {
    batchSourceFiles = files.map((f) => f.path);
    const firstPath = files[0].path;
    const slash = Math.max(firstPath.lastIndexOf("\\"), firstPath.lastIndexOf("/"));
    if (slash > 0 && !batchOutDirInput.value) {
      const parentDir = firstPath.slice(0, slash);
      batchOutDirInput.value = `${parentDir}\\RawSight_Batch`;
    }
  }

  batchResultBox.hidden = true;
  batchProgressBox.hidden = true;
  btnBatchOpenOut.hidden = true;
  updateBatchPreview();

  batchBackdrop.hidden = false;
  btnBatch.classList.add("active");
}

function closeBatchModal(): void {
  if (batchRunning) return;
  batchBackdrop.hidden = true;
  btnBatch.classList.remove("active");
}

async function startBatchConversion(): Promise<void> {
  if (batchRunning) return;
  if (batchSourceFiles.length === 0) {
    showToast("Bitte zuerst Bilder oder einen Ordner wählen");
    return;
  }
  const outputDir = batchOutDirInput.value.trim();
  if (!outputDir) {
    showToast("Bitte einen Zielordner angeben");
    return;
  }

  batchRunning = true;
  btnBatchStart.disabled = true;
  btnBatchOpenOut.hidden = true;
  batchResultBox.hidden = true;
  batchProgressBox.hidden = false;
  batchProgressFill.style.width = "0%";
  batchProgressText.textContent = "Starte Multi-Core-Verarbeitung…";

  try {
    const summary = await invoke<BatchSummary>("run_batch_convert", {
      spec: {
        files: batchSourceFiles,
        output_dir: outputDir,
        format: batchFormat.value,
        quality: Number(batchQuality.value),
        resize_mode: batchResizeMode.value,
        resize_value: Number(batchResizeVal.value) || 1920,
        prevent_upscale: batchNoUpscale.checked,
        name_pattern: batchPattern.value.trim() || "{name}",
      },
    });

    lastBatchOutputDir = summary.output_dir;
    batchProgressFill.style.width = "100%";
    batchProgressText.textContent = `Abgeschlossen in ${(summary.elapsed_ms / 1000).toFixed(2)} s`;

    const savedBytes = summary.bytes_before - summary.bytes_after;
    const savedPct =
      summary.bytes_before > 0
        ? ((savedBytes / summary.bytes_before) * 100).toFixed(1)
        : "0.0";
    const diffText =
      savedBytes >= 0
        ? `${formatBytes(savedBytes)} gespart (-${savedPct}%)`
        : `+${formatBytes(Math.abs(savedBytes))} größer`;

    const errLine =
      summary.failed > 0
        ? `<br><span style="color: #fca5a5;">Fehler bei ${summary.failed} Datei(en): ${escapeHtml(
            summary.errors[0] || ""
          )}</span>`
        : "";

    batchResultBox.innerHTML = `
      <strong>${summary.processed} von ${summary.processed + summary.failed} Bildern konvertiert</strong> (${(
      summary.elapsed_ms / 1000
    ).toFixed(2)} s)<br>
      Größe: ${formatBytes(summary.bytes_before)} → ${formatBytes(summary.bytes_after)} (${diffText})${errLine}
    `;
    batchResultBox.hidden = false;
    btnBatchOpenOut.hidden = false;
  } catch (err) {
    showToast(`Konverter-Fehler: ${err}`);
    batchProgressText.textContent = `Fehler: ${err}`;
  } finally {
    batchRunning = false;
    btnBatchStart.disabled = false;
  }
}

// --- Clipboard & Einzel-Export ---
async function copyCurrentToClipboard(): Promise<void> {
  if (currentIndex < 0) return;
  const entry = files[currentIndex];
  const spec = buildTransformSpec();
  try {
    const [w, h] = await invoke<[number, number]>("copy_image_to_clipboard", {
      filePath: entry.path,
      transform: spec,
    });
    if (isCropping) exitCropMode();
    showToast(`In Zwischenablage kopiert (${w} × ${h} px)`);
  } catch (err) {
    showToast(`Fehler: ${err}`);
  }
}

async function saveCurrentImage(stripSuffix = false): Promise<void> {
  if (currentIndex < 0) return;
  const entry = files[currentIndex];
  const dotIdx = entry.name.lastIndexOf(".");
  const baseName = dotIdx > 0 ? entry.name.slice(0, dotIdx) : entry.name;
  const defaultName = stripSuffix ? `${baseName}_clean.png` : `${baseName}_edit.png`;

  const destPath = await save({
    defaultPath: defaultName,
    filters: [
      { name: "PNG (Verlustfrei, ohne EXIF)", extensions: ["png"] },
      { name: "WebP", extensions: ["webp"] },
      { name: "JPEG", extensions: ["jpg", "jpeg"] },
    ],
  });

  if (!destPath) return;

  try {
    await invoke("save_processed_image", {
      sourcePath: entry.path,
      destPath,
      transform: buildTransformSpec(),
      quality: 92,
    });
    if (isCropping) exitCropMode();
    showToast("Bild gespeichert (ohne Metadaten)");
  } catch (err) {
    showToast(`Speicherfehler: ${err}`);
  }
}

// --- Metadaten-Inspektor ---
async function refreshMetadataPanel(): Promise<void> {
  if (metaPanel.hidden || currentIndex < 0) return;
  const entry = files[currentIndex];
  metaContent.innerHTML = `<p class="muted">Lese Metadaten…</p>`;

  try {
    const report = await invoke<ImageMetadataReport>("inspect_metadata", {
      filePath: entry.path,
    });

    const gpsBanner = report.has_gps
      ? `<div class="gps-pill warn">⚠ GPS-Standortdaten im Bild enthalten</div>`
      : `<div class="gps-pill safe">✓ Keine GPS-Daten gefunden</div>`;

    const exifRows =
      report.exif_fields.length > 0
        ? report.exif_fields
            .map(
              (f) =>
                `<tr><td>${escapeHtml(f.key)}</td><td>${escapeHtml(f.value)}</td></tr>`
            )
            .join("")
        : `<tr><td colspan="2" class="muted">Keine EXIF-Tags vorhanden</td></tr>`;

    const chunkSection =
      report.text_chunks.length > 0
        ? `<div>
            <div class="meta-section-title">Eingebettete Text-Chunks (PNG / KI)</div>
            <table class="meta-table">
              ${report.text_chunks
                .map(
                  (c) =>
                    `<tr><td>${escapeHtml(c.key)}</td><td>${escapeHtml(c.value)}</td></tr>`
                )
                .join("")}
            </table>
          </div>`
        : "";

    metaContent.innerHTML = `
      ${gpsBanner}
      <div>
        <div class="meta-section-title">Bilddaten</div>
        <table class="meta-table">
          <tr><td>Format</td><td>${escapeHtml(report.format)}</td></tr>
          <tr><td>Auflösung</td><td>${report.width} × ${report.height} px</td></tr>
          <tr><td>Farbmodell</td><td>${escapeHtml(report.color_type)}</td></tr>
          <tr><td>Dateigröße</td><td>${formatBytes(entry.size_bytes)}</td></tr>
        </table>
      </div>
      ${chunkSection}
      <div>
        <div class="meta-section-title">EXIF-Tags (${report.exif_fields.length})</div>
        <table class="meta-table">${exifRows}</table>
      </div>
    `;
  } catch (err) {
    metaContent.innerHTML = `<p style="color: var(--danger)">Fehler: ${escapeHtml(String(err))}</p>`;
  }
}

function toggleMetadataPanel(): void {
  if (currentIndex < 0) return;
  metaPanel.hidden = !metaPanel.hidden;
  btnInfo.classList.toggle("active", !metaPanel.hidden);
  if (!metaPanel.hidden) {
    refreshMetadataPanel();
  }
  window.setTimeout(() => fitToWindow(false), 20);
}

// --- Navigation & Bildanzeige ---
function preloadNeighbors(index: number): void {
  if (files.length <= 1) return;
  const nextIdx = (index + 1) % files.length;
  const prevIdx = (index - 1 + files.length) % files.length;

  [nextIdx, prevIdx].forEach((idx) => {
    const preloader = new Image();
    preloader.src = convertFileSrc(files[idx].path);
  });
}

async function showImage(index: number): Promise<void> {
  if (isCropping) exitCropMode();

  if (files.length === 0) {
    currentIndex = -1;
    imgEl.hidden = true;
    emptyState.hidden = false;
    statusIndex.textContent = "—";
    statusName.textContent = "Keine Bilder gefunden";
    statusDims.textContent = "—";
    statusZoom.textContent = "—";
    statusSize.textContent = "—";
    getCurrentWindow().setTitle("SYS://RAWSIGHT");
    updateToolbarState();
    return;
  }

  currentIndex = ((index % files.length) + files.length) % files.length;
  const entry = files[currentIndex];

  rotation = 0;
  flipX = 1;
  flipY = 1;

  emptyState.hidden = true;
  imgEl.hidden = false;

  statusIndex.textContent = `${currentIndex + 1} / ${files.length}`;
  statusName.textContent = entry.name;
  statusSize.textContent = formatBytes(entry.size_bytes);
  getCurrentWindow().setTitle(`${entry.name} — SYS://RAWSIGHT`);
  updateToolbarState();

  imgEl.onload = () => {
    statusDims.textContent = `${imgEl.naturalWidth} × ${imgEl.naturalHeight}`;
    fitToWindow(false);
    preloadNeighbors(currentIndex);
    refreshMetadataPanel();
  };

  imgEl.src = convertFileSrc(entry.path);
}

async function loadPath(targetPath: string): Promise<void> {
  try {
    const ctx = await invoke<FolderContext>("load_folder_context", { targetPath });
    files = ctx.files;
    batchOutDirInput.value = "";
    await showImage(ctx.current_index);
  } catch (err) {
    console.error("Fehler beim Laden:", err);
  }
}

async function openFileDialog(): Promise<void> {
  const selected = await open({
    multiple: false,
    filters: [{ name: "Bilder", extensions: SUPPORTED_FILTER }],
  });
  if (typeof selected === "string") {
    await loadPath(selected);
  }
}

async function deleteCurrentToTrash(): Promise<void> {
  if (currentIndex < 0 || currentIndex >= files.length) return;
  const target = files[currentIndex];
  try {
    await invoke("move_to_trash", { filePath: target.path });
    files.splice(currentIndex, 1);
    await showImage(currentIndex);
    showToast("In Papierkorb verschoben");
  } catch (err) {
    showToast(`Fehler: ${err}`);
  }
}

// --- Maus-Events (Zoom, Pan & Crop) ---
stage.addEventListener(
  "wheel",
  (e: WheelEvent) => {
    if (imgEl.hidden || isCropping || !batchBackdrop.hidden || !aboutBackdrop.hidden) return;
    e.preventDefault();

    const rect = stage.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;

    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    const newZoom = Math.min(Math.max(zoom * factor, 0.05), 32);

    const imgX = (mouseX - rect.width / 2 - panX) / zoom;
    const imgY = (mouseY - rect.height / 2 - panY) / zoom;

    panX = mouseX - rect.width / 2 - imgX * newZoom;
    panY = mouseY - rect.height / 2 - imgY * newZoom;
    zoom = newZoom;

    applyTransform();
  },
  { passive: false }
);

imgEl.addEventListener("mousedown", (e: MouseEvent) => {
  if (e.button !== 0 || isCropping || !batchBackdrop.hidden || !aboutBackdrop.hidden) return;
  isPanning = true;
  dragStartX = e.clientX - panX;
  dragStartY = e.clientY - panY;
  imgEl.classList.add("dragging");
});

cropBox.addEventListener("mousedown", (e: MouseEvent) => {
  if (e.button !== 0) return;
  e.stopPropagation();
  const target = e.target as HTMLElement;
  cropDragMode = target.dataset.dir || "move";
  cropDragOrigin = {
    mouseX: e.clientX,
    mouseY: e.clientY,
    x: cropRect.x,
    y: cropRect.y,
    w: cropRect.w,
    h: cropRect.h,
  };
});

window.addEventListener("mousemove", (e: MouseEvent) => {
  if (isPanning) {
    panX = e.clientX - dragStartX;
    panY = e.clientY - dragStartY;
    applyTransform();
    return;
  }

  if (isCropping && cropDragMode) {
    const dx = e.clientX - cropDragOrigin.mouseX;
    const dy = e.clientY - cropDragOrigin.mouseY;
    const minX = imgStageBounds.x;
    const minY = imgStageBounds.y;
    const maxX = imgStageBounds.x + imgStageBounds.w;
    const maxY = imgStageBounds.y + imgStageBounds.h;

    let { x, y, w, h } = cropDragOrigin;

    if (cropDragMode === "move") {
      x = Math.min(Math.max(x + dx, minX), maxX - w);
      y = Math.min(Math.max(y + dy, minY), maxY - h);
    } else {
      if (cropDragMode.includes("e")) {
        w = Math.min(Math.max(16, w + dx), maxX - x);
      }
      if (cropDragMode.includes("s")) {
        h = Math.min(Math.max(16, h + dy), maxY - y);
      }
      if (cropDragMode.includes("w")) {
        const newX = Math.min(Math.max(minX, x + dx), x + w - 16);
        w += x - newX;
        x = newX;
      }
      if (cropDragMode.includes("n")) {
        const newY = Math.min(Math.max(minY, y + dy), y + h - 16);
        h += y - newY;
        y = newY;
      }
    }

    cropRect = { x, y, w, h };
    renderCropBox();
  }
});

window.addEventListener("mouseup", () => {
  if (isPanning) {
    isPanning = false;
    imgEl.classList.remove("dragging");
  }
  cropDragMode = null;
});

imgEl.addEventListener("dblclick", () => {
  if (isCropping || !batchBackdrop.hidden || !aboutBackdrop.hidden) return;
  if (Math.abs(zoom - 1) < 0.02) {
    fitToWindow(false);
  } else {
    setActualSize();
  }
});

// --- Toolbar & Modal Events ---
document.getElementById("btn-open")?.addEventListener("click", openFileDialog);
document.getElementById("btn-open-hero")?.addEventListener("click", openFileDialog);
btnPrev.addEventListener("click", () => showImage(currentIndex - 1));
btnNext.addEventListener("click", () => showImage(currentIndex + 1));
btnFit.addEventListener("click", () => {
  if (isCropping) exitCropMode();
  fitToWindow(true);
});
btn100.addEventListener("click", setActualSize);
btnRotLeft.addEventListener("click", () => {
  if (isCropping) exitCropMode();
  rotation = (rotation - 90) % 360;
  fitToWindow(false);
});
btnRotRight.addEventListener("click", () => {
  if (isCropping) exitCropMode();
  rotation = (rotation + 90) % 360;
  fitToWindow(false);
});
btnFlipH.addEventListener("click", () => {
  if (isCropping) exitCropMode();
  flipX *= -1;
  applyTransform();
});
btnFlipV.addEventListener("click", () => {
  if (isCropping) exitCropMode();
  flipY *= -1;
  applyTransform();
});

btnCrop.addEventListener("click", () => {
  if (isCropping) exitCropMode();
  else enterCropMode();
});
document.getElementById("btn-crop-copy")?.addEventListener("click", copyCurrentToClipboard);
document.getElementById("btn-crop-save")?.addEventListener("click", () => saveCurrentImage(false));
document.getElementById("btn-crop-cancel")?.addEventListener("click", exitCropMode);

btnBatch.addEventListener("click", () => {
  if (batchBackdrop.hidden) openBatchModal();
  else closeBatchModal();
});
document.getElementById("btn-close-batch")?.addEventListener("click", closeBatchModal);
batchBackdrop.addEventListener("mousedown", (e) => {
  if (e.target === batchBackdrop) closeBatchModal();
});

document.getElementById("btn-batch-pick-folder")?.addEventListener("click", async () => {
  const dir = await open({ directory: true, multiple: false });
  if (typeof dir === "string") {
    const ctx = await invoke<FolderContext>("load_folder_context", { targetPath: dir });
    batchSourceFiles = ctx.files.map((f) => f.path);
    batchOutDirInput.value = `${dir}\\RawSight_Batch`;
    updateBatchPreview();
  }
});

document.getElementById("btn-batch-pick-files")?.addEventListener("click", async () => {
  const selected = await open({
    multiple: true,
    filters: [{ name: "Bilder", extensions: SUPPORTED_FILTER }],
  });
  if (Array.isArray(selected) && selected.length > 0) {
    batchSourceFiles = selected;
    const first = selected[0];
    const slash = Math.max(first.lastIndexOf("\\"), first.lastIndexOf("/"));
    if (slash > 0 && !batchOutDirInput.value) {
      batchOutDirInput.value = `${first.slice(0, slash)}\\RawSight_Batch`;
    }
    updateBatchPreview();
  }
});

document.getElementById("btn-batch-pick-out")?.addEventListener("click", async () => {
  const dir = await open({ directory: true, multiple: false });
  if (typeof dir === "string") {
    batchOutDirInput.value = dir;
  }
});

batchResizeMode.addEventListener("change", () => {
  if (batchResizeMode.value === "percent") batchResizeVal.value = "50";
  else if (batchResizeVal.value === "50") batchResizeVal.value = "1920";
  updateBatchPreview();
});
batchResizeVal.addEventListener("input", updateBatchPreview);
batchFormat.addEventListener("change", updateBatchPreview);
batchPattern.addEventListener("input", updateBatchPreview);
document.querySelectorAll<HTMLButtonElement>(".token-chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    const token = chip.dataset.token || "";
    const start = batchPattern.selectionStart ?? batchPattern.value.length;
    const end = batchPattern.selectionEnd ?? batchPattern.value.length;
    const current = batchPattern.value;
    batchPattern.value = current.slice(0, start) + token + current.slice(end);
    batchPattern.focus();
    const nextPos = start + token.length;
    batchPattern.setSelectionRange(nextPos, nextPos);
    updateBatchPreview();
  });
});
batchQuality.addEventListener("input", () => {
  batchQualityLabel.textContent = `${batchQuality.value}%`;
});

btnBatchStart.addEventListener("click", startBatchConversion);
btnBatchOpenOut.addEventListener("click", () => {
  if (lastBatchOutputDir) {
    invoke("reveal_in_explorer", { filePath: lastBatchOutputDir });
  }
});

btnCopy.addEventListener("click", copyCurrentToClipboard);
btnSave.addEventListener("click", () => saveCurrentImage(false));
btnInfo.addEventListener("click", toggleMetadataPanel);
document.getElementById("btn-close-meta")?.addEventListener("click", toggleMetadataPanel);
document.getElementById("btn-strip-save")?.addEventListener("click", () => saveCurrentImage(true));

btnExplorer.addEventListener("click", () => {
  if (currentIndex >= 0) {
    invoke("reveal_in_explorer", { filePath: files[currentIndex].path });
  }
});
btnTrash.addEventListener("click", deleteCurrentToTrash);

// --- Tastatursteuerung ---
window.addEventListener("keydown", async (e: KeyboardEvent) => {
  const activeTag = (document.activeElement as HTMLElement | null)?.tagName;
  const isTyping = activeTag === "INPUT" || activeTag === "SELECT" || activeTag === "TEXTAREA";

  if (!batchBackdrop.hidden) {
    if (e.key === "Escape") {
      e.preventDefault();
      closeBatchModal();
    }
    return;
  }

  if (!aboutBackdrop.hidden) {
    if (e.key === "Escape") {
      e.preventDefault();
      closeAboutModal();
    }
    return;
  }

  if (isTyping) return;

  if (e.ctrlKey && e.key.toLowerCase() === "o") {
    e.preventDefault();
    await openFileDialog();
    return;
  }

  if (e.key.toLowerCase() === "b" && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    openBatchModal();
    return;
  }

  if (currentIndex < 0) return;

  if (e.ctrlKey && e.key.toLowerCase() === "c") {
    e.preventDefault();
    await copyCurrentToClipboard();
    return;
  }

  if (e.ctrlKey && e.key.toLowerCase() === "s") {
    e.preventDefault();
    await saveCurrentImage(false);
    return;
  }

  if (e.ctrlKey && e.key.toLowerCase() === "e") {
    e.preventDefault();
    await invoke("reveal_in_explorer", { filePath: files[currentIndex].path });
    return;
  }

  if (isCropping) {
    if (e.key === "Escape") {
      e.preventDefault();
      exitCropMode();
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      await saveCurrentImage(false);
      return;
    }
  }

  switch (e.key) {
    case "ArrowRight":
    case " ":
      e.preventDefault();
      await showImage(currentIndex + 1);
      break;
    case "ArrowLeft":
      e.preventDefault();
      await showImage(currentIndex - 1);
      break;
    case "Home":
      e.preventDefault();
      await showImage(0);
      break;
    case "End":
      e.preventDefault();
      await showImage(files.length - 1);
      break;
    case "0":
      if (isCropping) exitCropMode();
      fitToWindow(true);
      break;
    case "1":
      setActualSize();
      break;
    case "c":
    case "C":
      if (isCropping) exitCropMode();
      else enterCropMode();
      break;
    case "i":
    case "I":
      toggleMetadataPanel();
      break;
    case "r":
    case "R":
      if (isCropping) exitCropMode();
      rotation = (rotation + (e.shiftKey ? -90 : 90)) % 360;
      fitToWindow(false);
      break;
    case "h":
    case "H":
      if (isCropping) exitCropMode();
      flipX *= -1;
      applyTransform();
      break;
    case "v":
    case "V":
      if (isCropping) exitCropMode();
      flipY *= -1;
      applyTransform();
      break;
    case "f":
    case "F": {
      const win = getCurrentWindow();
      const full = await win.isFullscreen();
      await win.setFullscreen(!full);
      break;
    }
    case "Delete":
      await deleteCurrentToTrash();
      break;
  }
});

// --- Tauri Native Drag & Drop & Batch Progress Listener ---
async function setupListeners(): Promise<void> {
  const win = getCurrentWindow();
  await win.onDragDropEvent(async (event) => {
    if (event.payload.type === "over") {
      dropOverlay.hidden = false;
    } else if (event.payload.type === "leave") {
      dropOverlay.hidden = true;
    } else if (event.payload.type === "drop") {
      dropOverlay.hidden = true;
      const paths = event.payload.paths;
      if (paths && paths.length > 0) {
        await loadPath(paths[0]);
      }
    }
  });

  await listen<BatchProgressEvent>("batch-progress", (event) => {
    const { completed, total, current_file } = event.payload;
    const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
    batchProgressFill.style.width = `${pct}%`;
    batchProgressText.textContent = `${completed} / ${total} (${pct}%) — ${current_file}`;
  });
}

// --- Credits-Links & About-Modal ---
const aboutBackdrop = document.getElementById("about-backdrop") as HTMLDivElement;

function openAboutModal(): void {
  if (isCropping) exitCropMode();
  aboutBackdrop.hidden = false;
}

function closeAboutModal(): void {
  aboutBackdrop.hidden = true;
}

document.getElementById("btn-about")?.addEventListener("click", openAboutModal);
document.getElementById("btn-close-about")?.addEventListener("click", closeAboutModal);
document.getElementById("btn-about-ok")?.addEventListener("click", closeAboutModal);
aboutBackdrop.addEventListener("mousedown", (e) => {
  if (e.target === aboutBackdrop) closeAboutModal();
});

document.querySelectorAll<HTMLButtonElement>("[data-url]").forEach((el) => {
  el.addEventListener("click", async () => {
    const url = el.dataset.url;
    if (url) {
      await openUrl(url);
    }
  });
});

// Init
(async () => {
  await setupListeners();
  const startupFile = await invoke<string | null>("get_startup_file");
  if (startupFile) {
    await loadPath(startupFile);
  }
})();