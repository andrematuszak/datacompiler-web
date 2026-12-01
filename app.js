const CONFIG = {
  API_BASE: "https://api.data-compiler.com",
  DIAGNOSTIC_API_BASE: "https://api.data-compiler.com",
  DEMO: false,
};
const RATE = { transcribe: 0.02, translate: 0.05 };
const DIFFICULTY = { fiscal: 1.0, legal: 1.3, handwriting: 1.6, other: 1.0 };
const LANGS = ["Chinese (Simplified)", "French", "English", "German", "Spanish", "Italian", "Polish", "Turkish", "Lithuanian"];
const LANGUAGE_CODES = { "Chinese (Simplified)": "zh", French: "fr", English: "en", German: "de", Spanish: "es", Italian: "it", Polish: "pl", Turkish: "tr", Lithuanian: "lt" };
const FORMATS = ["PDF", "DOCX", "TXT", "XLIFF"];   // "PDF" maps to the pdf_layer / pdf_text artifact chosen per document
const FIRST_PAGE_ONLY_THRESHOLD = 10 * 1024 * 1024;   // keep equal to the API constants
// Output formats and target languages that really work today. Everything else stays in the
// lists but invites users to contact us when selected. Edit these sets as features ship.
const AVAILABLE_FORMATS = new Set(FORMATS);
const AVAILABLE_TARGET_LANGUAGES = new Set(["English", "French", "Chinese (Simplified)"]);
const outputFormatNotice = (name) => `${name} isn't available as an output format yet. Contact us for pricing and delivery date.`;
const targetLanguageNotice = (name) => `${name} isn't available as a target language yet. Contact us for pricing and delivery date.`;
class NoticeError extends Error {}   // a message meant for the user, shown as is
const $ = (id) => document.getElementById(id);
const euros = (amount) => amount.toLocaleString("en-GB", { style: "currency", currency: "EUR" });
const diagnosticApiBase = () => (CONFIG.DIAGNOSTIC_API_BASE || CONFIG.API_BASE).trim().replace(/\/+$/, "");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let processingGeneration = 0;   // bumped per upload: stale async work checks it before touching the DOM
let processingController = null;   // aborts the fetches of the file being replaced
let progressRendered = false;
let coreDone = false;
let documentMode = null;     // "scan" or "native", known from the fast API
let progressRatio = "900 / 1273";
let renderedResult = null;
const POPULAR_TARGET_LANGUAGES = ["English", "French", "German", "Spanish", "Italian"];

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  const { dataset, ...attributes } = props;
  Object.assign(node, attributes);
  for (const [key, value] of Object.entries(dataset || {})) node.dataset[key] = value;
  children.flat().filter((child) => child !== null && child !== undefined).forEach((child) => node.append(child));
  return node;
}
async function apiNotice(response, fallback) {
  // 413 / 415 carry a user-facing sentence in `detail`; show it instead of "HTTP 415".
  if ([413, 415].includes(response.status)) {
    const body = await response.json().catch(() => null);
    if (typeof body?.detail === "string") return new NoticeError(body.detail);
  }
  return new Error(fallback);
}
function finitePercent(value) {
  if (value === null || value === undefined || value === "") return null;
  const percent = Number(value);
  return Number.isFinite(percent) ? percent : null;
}
let uploadedBytes = 0;   // size of the file the user dropped (set in process())
function fmtBytes(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${Math.round(n / 1e3)} KB`;
  return `${Math.round(n)} B`;
}
function sizeReductionMetric(percent, title) {
  if (percent === null) return null;
  let label = `${percent}%`;   // fallback when the uploaded size is unknown
  if (uploadedBytes > 0) {
    // The after-size is derived from the reduction percentage reported by the pipeline.
    label = percent === 0 ? fmtBytes(uploadedBytes) : `${fmtBytes(uploadedBytes)} → ${fmtBytes(Math.max(0, uploadedBytes * (1 - percent / 100)))}`;
  }
  return el("div", { className: `size-reduction${percent > 0 ? " reduced" : ""}`, title, "aria-label": `File size ${label}. ${title}` },
    el("strong", {}, label));
}
function price(words, kind, service) { return euros((words || 0) * RATE[service] * (DIFFICULTY[kind] || 1)); }
const REVIEW_STATUS = "Review needed!";
function statusText(state, noun) {
  if (state === "error") return `${noun} could not be completed`;
  return REVIEW_STATUS;   // ready, needs_review or still processing: same label for now
}
function deliveryDate(words) {
  // Planning estimate: a reviewer can handle about 2,500 words per working day.
  const days = Math.max(1, Math.ceil(Math.max(0, Number(words) || 0) / 2500));
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + 1);
  let remaining = days - 1;
  while (remaining > 0) {
    date.setDate(date.getDate() + 1);
    if (date.getDay() !== 0 && date.getDay() !== 6) remaining--;
  }
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];   // fixed 3-letter months ("Sept" in en-GB otherwise)
  return `${date.getDate()} ${months[date.getMonth()]} ${date.getFullYear()}`;
}
function fillSelect(select, options = [], selectedValue) {
  select.replaceChildren(...options.map((value) => el("option", { value, selected: value === selectedValue }, value)));
}
function absoluteArtifactUrls(result, api) {
  const resolve = (artifact) => {
    if (!artifact) return;
    const keys = ["url", "source_text_url", "target_text_url", "image_url", "zoom_preview_url", "zoom_original_preview_url", "zoom_text_preview_url"];
    if (artifact.generated === false) {
      keys.forEach((key) => delete artifact[key]);
      return;
    }
    for (const key of keys) {
      if (artifact[key]?.startsWith("/")) artifact[key] = api + artifact[key];
    }
  };
  resolve(result.document);
  resolve(result.document?.original_preview);
  Object.values(result.document?.output_formats || {}).forEach(resolve);
  resolve(result.transcription?.text);
  resolve(result.transcription?.document);
  resolve(result.transcription?.preview);
  resolve(result.translation);
  resolve(result.translation?.preview);
  resolve(result.translation?.document);
  (result.translations || []).forEach((translation) => {
    resolve(translation);
    resolve(translation.preview);
    resolve(translation.document);
  });
}
function showProcessing(message = "") {
  $("error").hidden = true;
  const drop = $("drop");
  drop.classList.add("processing-drop");
  drop.querySelector("strong").textContent = "Analyzing…";
  const note = drop.querySelector("span");
  note.textContent = message;
  note.hidden = !message;                 // only the large-file notice ever shows here
  drop.querySelector("small").hidden = true;
  $("analyze-bar").hidden = false;
}

function updateProcessingStage() { /* stage messages are no longer shown: the screen only says "Analyzing…" */ }

// ---- Document tools (Clean / Compress / Compile), shown in the preview toolbar ----
const activeTools = new Set();
const TOOL_LOADING_LABELS = {
  clean: "Cleaning…",
  compress: "Compressing…",
  compile: "Compiling…",
};
let pendingOperation = null;   // { label, previousTools, previousLanguage }
let restoreLanguageView = null;
function syncToolButtons() {
  document.querySelectorAll(".tool-button").forEach((button) => {
    const on = activeTools.has(button.dataset.tool);
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", String(on));
  });
}
function clearPendingState() {
  pendingOperation = null;
  for (const id of ["source-visual", "translation-visual"]) {
    const frame = $(id);
    if (!frame) continue;
    frame.classList.remove("is-pending");
    frame.querySelectorAll(".pending-overlay").forEach((node) => node.remove());
  }
}
function cancelPendingOperation() {
  if (!pendingOperation) return;
  const { previousTools, previousLanguage } = pendingOperation;
  activeTools.clear();
  previousTools.forEach((tool) => activeTools.add(tool));
  syncToolButtons();
  clearPendingState();
  if (previousLanguage && restoreLanguageView) restoreLanguageView(previousLanguage);
}
function showPendingState(label, previousTools, previousLanguage) {
  pendingOperation = { label, previousTools, previousLanguage };
  const frame = !$("source-panel").hidden ? $("source-visual") : $("translation-visual");
  for (const id of ["source-visual", "translation-visual"]) {
    const other = $(id);
    if (!other) continue;
    other.classList.remove("is-pending");
    other.querySelectorAll(".pending-overlay").forEach((node) => node.remove());
  }
  if (!frame) return;
  frame.classList.add("is-pending");
  frame.append(
    el("div", { className: "pending-overlay", role: "status", "aria-live": "polite" },
      el("p", { className: "pending-label" }, label),
      el("button", { type: "button", className: "pending-cancel", onclick: cancelPendingOperation }, "Cancel")
    )
  );
}
function resetForNewFile() {
  activeTools.clear();
  syncToolButtons();
  clearPendingState();
  restoreLanguageView = null;
  const work = $("work");
  work.classList.remove("single-document-preview", "is-reloading");
  work.hidden = true;
  $("source-panel").hidden = false;
  $("translation-panel").hidden = false;
  $("upload-panel").hidden = false;           // the drop zone shows "Analyzing…" while Core works
  $("error").hidden = true;
  for (const id of ["source-status", "translation-status", "stats", "translation-stats"]) {
    $(id).textContent = ""; $(id).replaceChildren(); $(id).hidden = true;
  }
  $("source-visual").replaceChildren();
  $("source-visual").classList.remove("diagnostic-flow-frame");
  $("source-visual").style.removeProperty("aspect-ratio");
  $("translation-visual").replaceChildren();
  $("translation-visual").className = "visual-frame";
}
function showPreview() {
  const originalLanguage = renderedResult?.document?.source_language || renderedResult?.language || "Unknown";
  const work = $("work");
  work.classList.add("single-document-preview");
  if (restoreLanguageView) {
    restoreLanguageView(originalLanguage);   // starts on the original document (transcription view)
  } else {
    const target = $("target-language");
    target.value = originalLanguage;
    if (!target.value) target.selectedIndex = 0;
  }
  $("upload-panel").hidden = true;
  work.hidden = false;
}

async function process(file) {
  const isPdf = file.name.toLowerCase().endsWith(".pdf");
  uploadedBytes = file.size;
  const firstPageOnlyConfirmed = isPdf && file.size > FIRST_PAGE_ONLY_THRESHOLD;
  const requestId = crypto.randomUUID().replace(/-/g, "");
  const generation = ++processingGeneration;
  processingController?.abort();          // a newer file replaces the one in progress
  const controller = new AbortController();
  processingController = controller;
  try {
    resetForNewFile();
    showProcessing();
    if (firstPageOnlyConfirmed) {
      showProcessing("File is too large and only a single page will be processed");
      await sleep(5000);
      if (generation !== processingGeneration || controller.signal.aborted) return;
      showProcessing();
    }
    if (CONFIG.DEMO) {
      const result = await demoResult();
      if (generation === processingGeneration && !controller.signal.aborted) render(result);
      return;
    }
    if (!CONFIG.API_BASE.trim()) throw new Error("The Core processing API is not configured.");
    progressRendered = false;
    coreDone = false;
    documentMode = null;
    const result = await callApi(file, controller.signal, generation, requestId);
    if (generation !== processingGeneration || controller.signal.aborted) return;
    coreDone = true;
    render(result);
  } catch (error) {
    if (generation !== processingGeneration || controller.signal.aborted) return;   // a newer file took over: stay silent
    console.error(error);
    $("error").textContent = error instanceof NoticeError
      ? error.message
      : `${error.message || "Processing failed."} Please try again, or write to contact@data-compiler.com.`;
    $("error").hidden = false;
    $("work").hidden = true;
    $("upload-panel").hidden = false;
    $("drop").classList.remove("processing-drop");
    $("drop").querySelector("strong").textContent = "Drop a file";
    $("drop").querySelector("span").textContent = "or click to upload";
    $("drop").querySelector("span").hidden = false;
    $("drop").querySelector("small").hidden = true;
    $("analyze-bar").hidden = true;
  } finally {
    if (processingController === controller) processingController = null;
    input.value = "";   // lets the user pick the same file again from the file dialog
  }
}

async function demoResult() {
  await new Promise((resolve) => setTimeout(resolve, 1200));
  return {
    document: { word_count: 53, source_language: "Polish", reduction_percent: null, kind: "handwriting", mode: "scan", original_preview: { url: null, width: 900, height: 1273 } },
    transcription: { status: "needs_review" },
    translation: { status: "needs_review", target_language: "English", preview: { mode: "scan_text_fade", source_text_url: null, target_text_url: null } },
    demo: true,
  };
}

async function callApi(file, signal, generation, requestId) {
  const api = CONFIG.API_BASE.trim().replace(/\/+$/, "");
  if (!api) throw new Error("The full-processing API is not configured.");
  const stale = () => signal.aborted || generation !== processingGeneration;
  const form = new FormData(); form.append("file", file); form.append("request_id", requestId); form.append("preview_only", "1");
  const uploaded = await fetch(`${api}/upload`, { method: "POST", body: form, signal });
  if (stale()) return null;
  if (!uploaded.ok) throw await apiNotice(uploaded, `Upload failed: HTTP ${uploaded.status}`);
  const { job_id: jobId } = await uploaded.json();
  if (!jobId) throw new Error("The upload response did not include a job id");
  if (stale()) return null;
  let progressShown = false;
  for (let attempt = 0; attempt < 2400; attempt++) {
    await sleep(250);
    if (stale()) return null;
    const statusResponse = await fetch(`${api}/status/${jobId}`, { signal });
    if (stale()) return null;
    if (!statusResponse.ok) throw new Error(`Status failed: HTTP ${statusResponse.status}`);
    const status = await statusResponse.json();
    if (stale()) return null;
    const { state } = status;
    if (state === "error") throw new Error("The processing service could not complete this document");
    if (!progressShown && status.preview?.original_preview?.url) {
      status.preview.original_preview.url = api + status.preview.original_preview.url;
      renderCoreProgress(status.preview.original_preview);
      progressShown = true;
    }
    if (status.preview?.word_boxes?.length) applyWordHighlights(status.preview);
    if (state === "done") {
      const response = await fetch(`${api}/result/${jobId}`, { signal });
      if (stale()) return null;
      if (!response.ok) throw new Error(`Result failed: HTTP ${response.status}`);
      const result = await response.json();
      if (stale()) return null;
      absoluteArtifactUrls(result, api);
      return result;
    }
  }
  throw new Error("Processing timed out");
}

function makeProgressFlow(ratio, mode) {
  // Empty page boxes with a spinner where the arrow will be: same layout as the final result.
  const ghost = (text) => {
    const page = el("div", { className: "flow-page ghost-page" }, el("span", { className: "missing-source" }, text));
    page.style.setProperty("--page-ratio", ratio);
    return page;
  };
  if (mode === "native") {   // a native PDF has no source box: only the translated page is awaited
    const page = el("div", { className: "flow-page ghost-page" },
      el("div", { className: "ghost-progress", role: "status" }, el("div", { className: "spinner" }), el("span", {}, "Translated document will appear here")));
    page.style.setProperty("--page-ratio", ratio);
    return el("div", { className: "flow-row translation-flow" }, page);
  }
  const spinner = el("div", { className: "flow-arrow flow-spinner", role: "status", "aria-label": "Translation in progress" },
    el("div", { className: "spinner" }));
  return el("div", { className: "flow-row translation-flow" }, ghost("Preparing source text…"), spinner, ghost("Preparing target languages…"));
}

function renderCoreProgress(preview, mode) {
  const ratio = `${preview.width || 900} / ${preview.height || 1273}`;
  progressRendered = true;
  progressRatio = ratio;
  if (mode) documentMode = mode;

  const source = $("source-visual");
  source.classList.remove("diagnostic-flow-frame");
  source.style.aspectRatio = ratio;
  source.replaceChildren(el("img", { className: "scan-base", src: preview.url, alt: "Original unblurred document" }));

  $("source-status").textContent = REVIEW_STATUS;
  $("source-status").className = "result-heading warn";
  $("source-status").hidden = false;

  const stats = [];
  if (uploadedBytes > 0) stats.push(sizeReductionMetric(0, "Uploaded file size."));
  $("stats").replaceChildren(...stats);
  $("stats").hidden = false;

  fillSelect($("transcribe-format"), FORMATS, "PDF");
  $("transcribe-format").parentElement.hidden = false;
  $("transcribe-format").onchange = () => {
    $("transcribe-action").href = `/pricing.html?service=transcription&format=${encodeURIComponent($("transcribe-format").value)}`;
  };

  const earlyLanguages = ["", ...LANGS];
  fillSelect($("target-language"), earlyLanguages, "");
  fillSelect($("source-view-language"), earlyLanguages, "");
  $("source-view-language").parentElement.hidden = false;
  $("target-language").parentElement.hidden = false;

  $("transcribe-action").textContent = "Download";
  $("transcribe-action").href = "/pricing.html?service=transcription&format=PDF";
  $("transcribe-action").hidden = false;
  $("transcription-delivery").textContent = "";
  $("transcription-delivery").hidden = true;

  let currentEarlyLanguage = "";
  restoreLanguageView = (lang) => {
    currentEarlyLanguage = lang;
    $("target-language").value = lang;
    $("source-view-language").value = lang;
    const isSource = lang === "";
    $("source-panel").hidden = !isSource;
    $("translation-panel").hidden = isSource;
  };
  const handleEarlyLanguageChange = (newLang) => {
    const prevTools = pendingOperation ? pendingOperation.previousTools : new Set(activeTools);
    const prevLanguage = pendingOperation ? pendingOperation.previousLanguage : currentEarlyLanguage;
    $("target-language").value = newLang;
    $("source-view-language").value = newLang;
    currentEarlyLanguage = newLang;
    if (newLang === "") {
      clearPendingState();
      $("source-panel").hidden = false;
      $("translation-panel").hidden = true;
      return;
    }
    $("source-panel").hidden = true;
    $("translation-panel").hidden = false;
    $("translation-status").textContent = REVIEW_STATUS;
    $("translation-status").className = "result-heading warn";
    $("translation-status").hidden = false;
    const translationStats = [];
    if (uploadedBytes > 0) translationStats.push(sizeReductionMetric(0, "Uploaded file size."));
    $("translation-stats").replaceChildren(...translationStats);
    $("translation-stats").hidden = false;
    fillSelect($("translation-format"), FORMATS, "PDF");
    $("translation-format").parentElement.hidden = false;
    $("translate-action").textContent = "Download";
    $("translate-action").href = `/pricing.html?language=${encodeURIComponent(LANGUAGE_CODES[newLang] || newLang)}&format=${encodeURIComponent($("translation-format").value)}`;
    $("translate-action").hidden = false;
    $("translation-delivery").hidden = true;
    showPendingState("Translating…", prevTools, prevLanguage);
  };
  $("source-view-language").onchange = () => handleEarlyLanguageChange($("source-view-language").value);
  $("target-language").onchange = () => handleEarlyLanguageChange($("target-language").value);

  const work = $("work");
  work.classList.add("single-document-preview");
  $("source-panel").hidden = false;
  $("translation-panel").hidden = true;
  $("upload-panel").hidden = true;
  work.hidden = false;
}

function applyWordHighlights(preview) {
  // Replace the sweeping bar by a green highlight on the words the pipeline found (page 1).
  const row = $("source-visual").querySelector(".source-flow");
  if (!row || row.dataset.fast === "1") return;   // scan documents keep the GIF row
  const pages = row.querySelectorAll(".flow-page");
  const target = pages[pages.length - 1];
  if (!target || target.dataset.highlighted) return;
  const boxes = ocrWordBoxes(preview);
  if (!boxes.length) return;
  target.querySelector(".scan-sweep")?.remove();
  target.append(makeOcrOverlay(boxes, ocrBoxGranularity(preview)));
  target.dataset.highlighted = "1";
}

function setProgressMode(mode) {
  if (!mode || mode === documentMode) return;
  documentMode = mode;
  const visual = $("translation-visual");
  if (visual?.classList.contains("translation-progress")) visual.replaceChildren(makeProgressFlow(progressRatio, mode));
}

async function callDiagnosticApi(file, firstPageOnlyConfirmed, requestId = crypto.randomUUID().replace(/-/g, "")) {
  const api = diagnosticApiBase();
  const form = new FormData();
  form.append("file", file);
  form.append("request_id", requestId);
  form.append("first_page_only_confirmed", String(firstPageOnlyConfirmed));
  let uploaded;
  try {
    uploaded = await fetch(`${api}/v1/diagnostics`, { method: "POST", body: form });
  } catch (error) {
    console.info("Diagnostic API is not routed yet; using the existing processing API.", error);
    return { fallbackToLegacy: true, fallbackReason: "Could not connect to the diagnostic API. Check the tunnel URL and port 8000 service." };
  }
  if ([404, 405, 501].includes(uploaded.status)) return { fallbackToLegacy: true, fallbackReason: `The API is reachable, but POST /v1/diagnostics returned HTTP ${uploaded.status}.` };
  if (uploaded.status === 409) {
    const detail = await uploaded.json().catch(() => ({}));
    if (detail.detail?.code === "first_page_confirmation_required") {
      const confirmed = window.confirm(detail.detail.message || "Only the first page will be treated. Continue?");
      if (!confirmed) throw new Error("First-page-only processing was cancelled.");
      return callDiagnosticApi(file, true, requestId);
    }
  }
  if (!uploaded.ok) throw await apiNotice(uploaded, `Diagnostic upload failed: HTTP ${uploaded.status}`);
  const uploadResult = await uploaded.json();
  const jobId = uploadResult.job_id;
  if (!jobId) return { fallbackToLegacy: true, fallbackReason: "The diagnostic API did not return a job id." };

  let lastPreviewState = "";
  for (let attempt = 0; attempt < 180; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 750));
    const response = await fetch(`${api}/v1/diagnostics/${encodeURIComponent(jobId)}`);
    if (!response.ok) throw new Error(`Diagnostic status failed: HTTP ${response.status}`);
    const diagnostic = await response.json();
    if (diagnostic.status === "error") return { fallbackToLegacy: true, fallbackReason: diagnostic.message || "The diagnostic API job failed. Check its server log." };
    if (diagnostic.status === "processing") updateProcessingStage(diagnostic.stage);
    if (diagnostic.document?.mode === "native" && diagnostic.status === "preview_ready") {
      return { fallbackToLegacy: true, fallbackReason: "This PDF contains native text; the fast API does not yet build a faithful translated PDF preview." };
    }
    if (diagnostic.document?.mode === "scan" && diagnostic.status === "preview_ready" && !ocrWordBoxes(diagnostic).length) {
      return { fallbackToLegacy: true, fallbackReason: "The OCR service returned no usable detection boxes. Check the Vision worker log." };
    }
    const previewState = `${diagnostic.status}:${diagnostic.translations?.length || 0}:${diagnostic.translation_status || ""}:${ocrWordBoxes(diagnostic).length}`;
    if (diagnostic.document?.mode === "scan" && diagnostic.status === "preview_ready" && previewState !== lastPreviewState) {
      renderDiagnostic(diagnostic, api);
      lastPreviewState = previewState;
    }
    if (diagnostic.status === "done") {
      if (diagnostic.document?.mode === "native") return { fallbackToLegacy: true, fallbackReason: "This PDF contains native text; the fast API does not yet build a faithful translated PDF preview." };
      if (diagnostic.document?.mode === "scan" &&
          (!ocrWordBoxes(diagnostic).length || diagnostic.translation_status !== "ready")) {
        return { fallbackToLegacy: true, fallbackReason: "OCR or translation returned no preview. Check the API log and its provider configuration." };
      }
      if (diagnostic.document?.mode === "scan") renderDiagnostic(diagnostic, api);
      return { ...diagnostic, renderedInProgress: diagnostic.document?.mode === "scan" };
    }
  }
  throw new Error("Diagnostic processing timed out");
}

function artifactUrl(api, path) {
  return path ? new URL(path, `${api}/`).href : "";
}

function renderDiagnostic(diagnostic, api) {
  const documentInfo = diagnostic.document || {};
  const preview = diagnostic.preview || {};
  const targets = diagnostic.translations || [];
  const firstTarget = targets[0] || {};
  const normalized = {
    fastDiagnostic: diagnostic,
    document: {
      ...documentInfo,
      kind: documentInfo.kind || (documentInfo.mode === "scan" ? "scan" : "other"),
      original_preview: {
        url: artifactUrl(api, preview.original_png_url),
        width: preview.width,
        height: preview.height,
      },
    },
    transcription: { status: "needs_review" },
    translation: {
      status: diagnostic.translation_status === "unavailable" ? "error" :
        diagnostic.status === "preview_ready" ? "processing" : "needs_review",
      target_language: firstTarget.language,
      estimated_word_count: firstTarget.estimated_word_count,
      reduction_percent: firstTarget.reduction_percent,
      preview: {
        source_text_url: artifactUrl(api, preview.source_text_png_url),
        target_text_url: artifactUrl(api, firstTarget.sample_png_url),
      },
    },
    targetPreviews: targets.map((target) => ({
      language: target.language,
      url: artifactUrl(api, target.sample_png_url),
    })),
    translations: targets.map((target) => ({
      target_language: target.language,
      estimated_word_count: target.estimated_word_count,
      reduction_percent: target.reduction_percent,
    })),
  };
  absoluteArtifactUrls(normalized, api);
  render(normalized);
}

const SVG_NS = "http://www.w3.org/2000/svg";
function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);   // SVG needs its own namespace, el() would not render
  Object.entries(attrs).forEach(([key, value]) => node.setAttribute(key, value));
  children.forEach((child) => node.append(child));
  return node;
}

let arrowCount = 0;
function makeFlowArrow(label) {
  // Chunky rounded arrow, like the one in a macOS "drag to Applications" installer window.
  const id = `flow-arrow-gradient-${arrowCount++}`;
  const gradient = svgEl("linearGradient", { id, x1: "0", y1: "0", x2: "0", y2: "1" },
    svgEl("stop", { offset: "0", "stop-color": "#D4DAE4" }),
    svgEl("stop", { offset: "1", "stop-color": "#A9B3C3" }));
  const arrow = svgEl("path", {
    d: "M10 17H43V9L59 22L43 35V27H10Z",
    fill: `url(#${id})`, stroke: `url(#${id})`, "stroke-width": "10", "stroke-linejoin": "round", "stroke-linecap": "round"
  });
  const svg = svgEl("svg", { viewBox: "0 0 72 44", "aria-hidden": "true", focusable: "false" }, svgEl("defs", {}, gradient), arrow);
  return el("div", { className: "flow-arrow", "aria-label": label }, svg, el("small", {}, label));
}

function makeOcrOverlay(boxes, granularity) {
  // Static fallback when the GIF is unavailable (or when reduced motion is requested).
  const overlay = svgEl("svg", {
    class: "ocr-box-overlay",
    viewBox: "0 0 1 1",
    preserveAspectRatio: "none",
    role: "img",
    "aria-label": `OCR detection boxes, ${granularity || "unknown"} level`,
  });
  const valid = (boxes || []).filter((box) =>
    [box.x, box.y, box.width, box.height].every(Number.isFinite) &&
    box.width > 0 && box.height > 0 && box.x >= 0 && box.y >= 0 &&
    box.x + box.width <= 1.01 && box.y + box.height <= 1.01);
  const step = Math.min(0.07, 3 / Math.max(valid.length, 1));   // the whole reveal lasts about 3 s
  valid.forEach((box, index) => {
    const rect = svgEl("rect", {
      class: "ocr-box", x: box.x, y: box.y, width: box.width, height: box.height, rx: 0.004, "aria-hidden": "true",
    });
    rect.style.setProperty("--box-delay", `${(index * step).toFixed(3)}s`);
    overlay.append(rect);
  });
  return overlay;
}

function ocrWordBoxes(result) {
  const previewBoxes = result?.preview?.word_boxes;
  if (Array.isArray(previewBoxes)) {
    return result.preview.box_granularity === "word" ? previewBoxes : [];
  }
  const directBoxes = result?.word_boxes;
  if (Array.isArray(directBoxes)) {
    return result.box_granularity === "word" ? directBoxes : [];
  }
  const documentBoxes = result?.document?.word_boxes;
  if (Array.isArray(documentBoxes)) {
    const granularity = result.document.box_granularity;
    return granularity === undefined || granularity === "word" ? documentBoxes : [];
  }
  return [];
}

function ocrBoxGranularity(result) {
  return result?.preview?.box_granularity ?? result?.box_granularity ?? result?.document?.box_granularity;
}

function diagnosticAnimState(result) {
  return { state: "unavailable", url: "", key: `${result.fastDiagnostic?.job_id || ""}:unavailable` };
}

function diagnosticFlowKey(result, anim) {
  const diagnostic = result.fastDiagnostic || {};
  const kind = diagnostic.document?.kind || result.document?.kind || "scan";
  return `${anim.key}:${kind}:${ocrWordBoxes(diagnostic).length}:${ocrBoxGranularity(diagnostic) || ""}`;
}

function addScanSweep(page) {
  page.append(el("span", { className: "scan-sweep", "aria-hidden": "true" }));
}

function makeDiagnosticSourceFlow(result, anim) {
  const info = result.document || {};
  const diagnostic = result.fastDiagnostic || {};
  const boxes = ocrWordBoxes(diagnostic);
  const pageRatio = `${info.original_preview.width || 900} / ${info.original_preview.height || 1273}`;
  const source = el("div", { className: "flow-page" },
    el("img", { src: info.original_preview.url, alt: "Original unblurred first page", dataset: { zoomKind: "source-plain" } }));
  const detected = el("div", { className: "flow-page ocr-page" });
  detected.append(el("img", { src: info.original_preview.url, alt: "First page", dataset: { zoomKind: "source" } }));
  if (boxes.length) {
    detected.append(makeOcrOverlay(boxes, ocrBoxGranularity(diagnostic)));
  }
  source.style.setProperty("--page-ratio", pageRatio);
  detected.style.setProperty("--page-ratio", pageRatio);
  const row = el("div", { className: "flow-row source-flow" }, source, makeFlowArrow("Transcribe"), detected);
  row.dataset.anim = diagnosticFlowKey(result, anim);
  return row;
}

function makeCoreSourceFlow(result) {
  const info = result.document || {};
  const preview = info.original_preview || {};
  const boxes = ocrWordBoxes(result);
  const ratio = `${preview.width || 900} / ${preview.height || 1273}`;
  const makePage = (detected) => {
    const page = el("div", { className: `flow-page${detected ? " ocr-page" : ""}` },
      el("img", { src: preview.url, alt: detected ? "Original page with OCR detections" : "Original unblurred first page", dataset: { zoomKind: detected ? "source" : "source-plain" } }));
    page.style.setProperty("--page-ratio", ratio);
    if (detected && boxes.length) page.append(makeOcrOverlay(boxes, ocrBoxGranularity(result)));
    return page;
  };
  return el("div", { className: "flow-row source-flow" }, makePage(false), makeFlowArrow("Transcribe"), makePage(true));
}

function makeDiagnosticTranslationFlow(result) {
  const info = result.document || {};
  const preview = result.fastDiagnostic?.preview || {};
  const targets = result.targetPreviews || [];
  const pageRatio = `${info.original_preview.width || 900} / ${info.original_preview.height || 1273}`;
  const source = el("div", { className: "flow-page text-preview" },
    preview.source_text_png_url
      ? el("img", { src: artifactUrl(diagnosticApiBase(), preview.source_text_png_url), alt: `${info.source_language || "Source"} transcription preview`, dataset: { zoomKind: "source-plain" } })
      : el("span", { className: "missing-source" }, "Preparing source text preview…"));
  const targetPage = el("div", { className: "flow-page target-preview" });
  source.style.setProperty("--page-ratio", pageRatio);
  targetPage.style.setProperty("--page-ratio", pageRatio);
  if (targets.length) {
    targets.forEach((target, index) => {
      const image = el("img", { src: target.url, alt: `${target.language} translation preview`, className: `target-sample target-sample-${index}`, dataset: { zoomKind: `target-${target.language_code || "en"}` } });
      image.style.setProperty("--sample-delay", `${index * 3}s`);
      targetPage.append(image);
    });
    if (targets.length === 1) targetPage.classList.add("single-target");
  } else {
    const message = result.translation?.status === "error"
      ? "Translation preview is unavailable."
      : "Translation preview is processing…";
    targetPage.append(el("span", { className: "missing-preview" }, message));
  }
  return el("div", { className: "flow-row translation-flow" }, source, makeFlowArrow("Translate"), targetPage);
}

function makeVisualFrame(result) {
  const documentInfo = result.document || {};
  const translation = result.translation || {};
  const preview = translation.preview || {};
  const frame = el("div", { id: "translation-visual", className: "visual-frame" });
  const original = documentInfo.original_preview || {};
  const width = original.width || 900, height = original.height || 1273;
  frame.style.aspectRatio = `${width} / ${height}`;

  if (result.fastDiagnostic) {
    frame.append(makeDiagnosticTranslationFlow(result));
    return frame;
  }

  const previews = (result.translations || []).filter((item) => item.preview).map((item) => ({ item, preview: item.preview }));
  if (documentInfo.mode === "scan" || preview.mode === "scan_text_fade") {
    const selectedPreview = previews[0]?.preview || preview;
    const sourceUrl = selectedPreview.source_text_url || result.transcription?.preview?.source_text_url;
    const targetUrl = selectedPreview.target_text_url;
    frame.classList.add("diagnostic-flow-frame");
    const pageRatio = `${width} / ${height}`;
    const sourcePage = el("div", { className: "flow-page text-preview" },
      sourceUrl ? el("img", { src: sourceUrl, alt: `${documentInfo.source_language || "Source"} transcription text`, dataset: { zoomKind: "source-plain" } }) : el("span", { className: "missing-preview" }, "Transcription preview unavailable."));
    const targetPage = el("div", { className: "flow-page text-preview" },
      targetUrl ? el("img", { src: targetUrl, alt: `${translation.target_language || "Translated"} text`, dataset: { zoomKind: `target-${translation.target_language_code || "en"}` } }) : el("span", { className: "missing-preview" }, "Translation preview unavailable."));
    sourcePage.style.setProperty("--page-ratio", pageRatio);
    targetPage.style.setProperty("--page-ratio", pageRatio);
    frame.append(el("div", { className: "flow-row translation-flow" }, sourcePage, makeFlowArrow("Translate"), targetPage));
  } else {
    const targets = previews.filter(({ preview: targetPreview }) => targetPreview.url);
    if (!targets.length && preview.url) targets.push({ item: translation, preview });
    if (!original.url && !targets.length) {
      frame.classList.add("missing-preview");
      frame.append(el("span", {}, translation.message || "Translation preview is unavailable."));
      return frame;
    }
    frame.classList.add("native-preview");
    if (targets.length > 1) frame.classList.add("multi-native-preview");
    const pageRatio = `${width} / ${height}`;
    const makeNativeBox = (...children) => {
      const box = el("div", { className: "native-page-box" });
      box.style.setProperty("--page-ratio", pageRatio);
      box.append(...children.flat());
      return box;
    };
    const sourceTextUrl = targets[0]?.preview.source_text_url;
    const sourceBox = (sourceTextUrl || original.url)
      ? makeNativeBox(el("img", { className: `native-page native-source${documentInfo.document_type === "spreadsheet" ? " spreadsheet-source" : ""}`, src: sourceTextUrl || original.url, alt: `${documentInfo.source_language || "Source"} document`, dataset: { zoomKind: sourceTextUrl ? "source-text" : "source-plain" } }))
      : null;
    let targetBox;
    if (targets.length > 1) {
      targetBox = makeNativeBox(targets.map(({ item, preview: targetPreview }, index) => {
        const image = el("img", { className: `native-page native-target-${index}`, src: targetPreview.url, alt: `${item.target_language || "Translated"} rebuilt document`, dataset: { zoomKind: `target-${item.target_language_code || "en"}` } });
        image.style.setProperty("--sample-delay", `${index * 3}s`);
        return image;
      }));
    } else if (targets.length === 1) {
      targetBox = makeNativeBox(el("img", { className: "native-page", src: targets[0].preview.url, alt: `${targets[0].item.target_language || "Translated"} rebuilt document`, dataset: { zoomKind: `target-${targets[0].item.target_language_code || "en"}` } }));
    } else {
      targetBox = makeNativeBox(el("span", { className: "missing-preview" }, translation.message || "Translation preview is unavailable."));
    }
    frame.append(...(sourceBox ? [sourceBox, makeFlowArrow("Translate"), targetBox] : [targetBox]));
  }
  return frame;
}

function render(result) {
  renderedResult = result;
  const documentInfo = result.document || {};
  const transcription = result.transcription || {};
  const translation = result.translation || {};
  const words = documentInfo.word_count ?? result.words ?? 0;
  const language = documentInfo.source_language || result.language || "Unknown";
  const kind = documentInfo.kind || result.kind || "other";
  const isScannedDocument = documentInfo.mode === "scan" ||
    ["printed_scan", "handwriting", "scan"].includes(kind);
  // One "PDF" entry in the UI; the artifact behind it is the server default, else layer for scans, text otherwise.
  const pdfKey = ["pdf_layer", "pdf_text"].includes(documentInfo.default_output_format)
    ? documentInfo.default_output_format
    : (isScannedDocument ? "pdf_layer" : "pdf_text");
  const pdfKeyFor = (format) => (format === "PDF" ? pdfKey : null);

  const noTranscriptionNeeded = documentInfo.transcription_needed === false;
  $("source-status").textContent = noTranscriptionNeeded
    ? REVIEW_STATUS
    : statusText(transcription.status, documentInfo.processing_label || "Transcription");
  $("source-status").hidden = false;
  $("source-status").className = "result-heading warn";
  $("translation-status").textContent = statusText(translation.status, "Translation");
  $("translation-status").hidden = false;
  $("translation-status").className = "result-heading warn";
  const metrics = [
    el("div", { title: "words" }, el("strong", {}, `${words}w`)),
    el("div", {}, el("strong", {}, language), el("span", {}, "language"))];
  const updateTranscriptionReduction = () => {
    const stats = [metrics[0]];
    if (documentInfo.page_count !== null && documentInfo.page_count !== undefined) {
      stats.push(el("div", {}, el("strong", {}, String(documentInfo.page_count)), el("span", {}, "pages")));
    }
    stats.push(metrics[1]);
    if (uploadedBytes > 0) {
      stats.push(sizeReductionMetric(0, "Uploaded file size."));
    }
    $("stats").replaceChildren(...stats);
    $("stats").hidden = false;
  };

  const source = $("source-visual");
  const keepEarlySource = progressRendered && Boolean(source.querySelector("img"));
  if (!keepEarlySource) {
    source.style.aspectRatio = `${documentInfo.original_preview?.width || 900} / ${documentInfo.original_preview?.height || 1273}`;
    if (result.fastDiagnostic) {
      source.classList.add("diagnostic-flow-frame");
      const anim = diagnosticAnimState(result);
      const currentRow = source.querySelector(".source-flow");
      if (!currentRow || currentRow.dataset.anim !== diagnosticFlowKey(result, anim)) {   // same key = leave the GIF playing
        source.replaceChildren(makeDiagnosticSourceFlow(result, anim));
      }
    } else if (noTranscriptionNeeded && documentInfo.original_preview?.url) {
      // Nothing was transcribed: show the untouched source page in the same page box as the translation.
      const box = el("div", { className: "native-page-box" },
        el("img", { className: "native-page native-source", src: documentInfo.original_preview.url, alt: "Original document, no transcription needed" }));
      box.style.setProperty("--page-ratio", `${documentInfo.original_preview.width || 900} / ${documentInfo.original_preview.height || 1273}`);
      source.classList.remove("diagnostic-flow-frame");
      source.classList.add("native-preview");
      source.replaceChildren(box);
    } else {
      const hasFastFlow = source.querySelector('.source-flow[data-fast="1"]');
      if (hasFastFlow && kind !== "handwriting" && documentInfo.original_preview?.url) {
        source.classList.add("diagnostic-flow-frame");
        source.replaceChildren(makeCoreSourceFlow(result));
      } else if (hasFastFlow) {
        source.classList.add("diagnostic-flow-frame");   // keep the GIF row built from the fast API
      } else if (source.querySelector('.source-flow .flow-page[data-highlighted="1"]')) {
        source.classList.add("diagnostic-flow-frame");   // keep the highlight already shown while Core was translating
      } else if (documentInfo.document_type === "mixed_native_and_glyphs" &&
          source.querySelector(".source-flow") && documentInfo.original_preview?.url) {
        // Keep the two-page scan frame for mixed native/glyph PDFs after Core
        // finishes, even when it has no OCR overlay boxes to add.
        source.classList.add("diagnostic-flow-frame");
        source.replaceChildren(makeCoreSourceFlow(result));
      } else if (documentInfo.original_preview?.url && (documentInfo.mode === "scan" || ocrWordBoxes(result).length)) {
        source.classList.add("diagnostic-flow-frame");
        source.replaceChildren(makeCoreSourceFlow(result));
      } else {
        source.classList.remove("diagnostic-flow-frame");
        source.replaceChildren(documentInfo.original_preview?.url
          ? el("img", { className: "scan-base", src: documentInfo.original_preview.url, alt: "Original unblurred document" })
          : el("span", { className: "missing-source" }, "Original scan unavailable."));
      }
    }
  }

  const chosenTranscribeFormat = progressRendered && $("transcribe-format").value ? $("transcribe-format").value : "PDF";
  fillSelect($("transcribe-format"), FORMATS, chosenTranscribeFormat);
  $("transcribe-format").parentElement.hidden = false;
  const transcriptionAction = $("transcribe-action");
  const transcriptionDelivery = $("transcription-delivery");
  const formatLabel = $("transcribe-format").parentElement.querySelector("span");
  formatLabel.textContent = noTranscriptionNeeded ? "Download as" : "Transcribe to";
  transcriptionAction.hidden = false;
  transcriptionDelivery.hidden = noTranscriptionNeeded;
  const sourceStatus = $("source-status");
  const sourceStatusText = sourceStatus.textContent, sourceStatusClass = sourceStatus.className;
  const updateTranscriptionOffer = () => {
    const format = $("transcribe-format").value;
    updateTranscriptionReduction();
    sourceStatus.textContent = sourceStatusText;
    sourceStatus.className = sourceStatusClass;
    if (noTranscriptionNeeded) {
      const formatKey = pdfKeyFor(format);
      const output = formatKey ? documentInfo.output_formats?.[formatKey] : null;
      if (output?.generated === true && output.url) {
        transcriptionAction.textContent = "Download";
        transcriptionAction.href = output.url;
        transcriptionAction.removeAttribute("download");
        transcriptionAction.hidden = false;
        return;
      }
    }
    transcriptionAction.textContent = `Download for ${price(words, kind, "transcribe")}`;
    transcriptionAction.href = `/pricing.html?service=transcription&format=${encodeURIComponent(format)}`;
    transcriptionAction.hidden = false;
  };
  $("transcribe-format").onchange = updateTranscriptionOffer;
  updateTranscriptionOffer();
  $("transcription-delivery").textContent = `Delivery: ${deliveryDate(words)}`;
  const rawSourceCode = documentInfo.source_language_code || Object.entries(LANGUAGE_CODES).find(([name]) => name.toLowerCase() === language.toLowerCase())?.[1] || language;
  const sourceCode = ({ french: "fr", english: "en", chinese: "zh", "chinese (simplified)": "zh" })[String(rawSourceCode).toLowerCase()] || String(rawSourceCode).split("-")[0].toLowerCase();
  const defaultTarget = sourceCode === "en" ? "French" : "English";
  const availableLanguages = LANGS.filter((item) => LANGUAGE_CODES[item] !== sourceCode && item.toLowerCase() !== language.toLowerCase());
  const rankLanguage = (item) => { const k = POPULAR_TARGET_LANGUAGES.indexOf(item); return k === -1 ? POPULAR_TARGET_LANGUAGES.length : k; };
  // Original language first (back to plain transcription), then the targets, most popular first.
  const viewLanguages = [language, ...availableLanguages.slice().sort((x, y) => rankLanguage(x) - rankLanguage(y))];
  const earlySelectedLanguage = progressRendered ? $("source-view-language").value : "";
  const hasEarlyTargetSelection = Boolean(earlySelectedLanguage) && earlySelectedLanguage !== language;
  if (pendingOperation && pendingOperation.previousLanguage === "") {
    pendingOperation.previousLanguage = language;
  }
  fillSelect($("target-language"), viewLanguages, hasEarlyTargetSelection ? earlySelectedLanguage : defaultTarget);
  fillSelect($("source-view-language"), viewLanguages, hasEarlyTargetSelection ? earlySelectedLanguage : language);
  $("source-view-language").parentElement.hidden = false;
  $("target-language").parentElement.hidden = false;
  const chosenTranslationFormat = progressRendered && $("translation-format").value ? $("translation-format").value : "PDF";
  fillSelect($("translation-format"), FORMATS, chosenTranslationFormat);
  $("translation-format").parentElement.hidden = false;
  const translationStatus = $("translation-status");
  const translationStatusText = translationStatus.textContent, translationStatusClass = translationStatus.className;
  const updateTranslationOffer = (event) => {
    const selected = $("target-language").value;
    $("source-view-language").value = selected;
    if ($("work").classList.contains("single-document-preview")) {
      const original = selected === language;
      $("source-panel").hidden = !original;        // original language = the transcription view
      $("translation-panel").hidden = original;
      if (original) return;
    }
    const languageNotice = AVAILABLE_TARGET_LANGUAGES.has(selected) ? null : targetLanguageNotice(selected);
    const formatName = $("translation-format").value;
    const formatNotice = AVAILABLE_FORMATS.has(formatName) ? null : outputFormatNotice(formatName);
    // Show the message of the control that was just changed, else the other pending one.
    const notice = event?.target?.id === "translation-format"
      ? (formatNotice || languageNotice) : (languageNotice || formatNotice);
    const translationAction = $("translate-action");
    const translationDelivery = $("translation-delivery");
    const pricingUrl = `/pricing.html?language=${encodeURIComponent(LANGUAGE_CODES[selected] || selected)}&format=${encodeURIComponent(formatName)}`;
    const setPaidOffer = () => {
      translationAction.textContent = `Download for ${price(words, kind, "translate")}`;
      translationAction.href = pricingUrl;
      translationDelivery.hidden = false;
    };
    if (notice) {
      translationStatus.textContent = notice;
      translationStatus.className = "result-heading warn";
      setPaidOffer();
      const fallbackMetrics = [el("div", { title: "words" }, el("strong", {}, `${words}w`))];
      if (uploadedBytes > 0) fallbackMetrics.push(sizeReductionMetric(0, "Uploaded file size."));
      $("translation-stats").replaceChildren(...fallbackMetrics);
      $("translation-stats").hidden = false;
      translationDelivery.textContent = `Delivery: ${deliveryDate(words)}`;
      return;
    }
    translationStatus.textContent = translationStatusText;
    translationStatus.className = translationStatusClass;
    const selectedTranslation = (result.translations || []).find((item) => item.target_language === selected) ||
      (translation.target_language === selected ? translation : null);
    const freeDownloadUrl = selectedTranslation?.status === "ready"
      && selectedTranslation.preview_has_blurred_words === false
      && formatName === "PDF"
      ? selectedTranslation.document?.url
      : null;
    if (freeDownloadUrl) {
      translationAction.textContent = "Download";
      translationAction.href = freeDownloadUrl;
      translationDelivery.hidden = true;
    } else {
      setPaidOffer();
    }
    const countValue = selectedTranslation?.estimated_word_count ??
      (translation.target_language === selected ? translation.estimated_word_count : null);
    const count = Number(countValue) || null;
    const translationReductionValue = selectedTranslation?.reduction_percent !== undefined
      ? selectedTranslation.reduction_percent
      : translation.target_language === selected ? translation.reduction_percent : null;
    const translationReduction = finitePercent(translationReductionValue);
    const translationMetrics = [
      el("div", { title: count ? "estimated words" : "words" }, el("strong", {}, count ? `~${count}w` : `${words}w`)),
    ];
    if (uploadedBytes > 0) {
      translationMetrics.push(sizeReductionMetric(translationReduction ?? 0, "File size."));
    }
    $("translation-stats").replaceChildren(...translationMetrics);
    $("translation-stats").hidden = false;
    translationDelivery.textContent = `Delivery: ${deliveryDate(count || words)}`;
  };
  let currentLanguage = hasEarlyTargetSelection ? earlySelectedLanguage : language;
  restoreLanguageView = (lang) => {
    currentLanguage = lang;
    $("target-language").value = lang;
    $("source-view-language").value = lang;
    updateTranslationOffer();
  };
  const handleLanguageChange = (newLang) => {
    const prevTools = pendingOperation ? pendingOperation.previousTools : new Set(activeTools);
    const prevLanguage = pendingOperation ? pendingOperation.previousLanguage : currentLanguage;
    $("target-language").value = newLang;
    $("source-view-language").value = newLang;
    currentLanguage = newLang;
    if (newLang === language) {
      clearPendingState();
      updateTranslationOffer();
      return;
    }
    updateTranslationOffer();
    showPendingState("Translating…", prevTools, prevLanguage);
  };
  $("source-view-language").onchange = () => handleLanguageChange($("source-view-language").value);
  $("target-language").onchange = () => handleLanguageChange($("target-language").value);
  $("translation-format").onchange = updateTranslationOffer;
  $("translate-action").hidden = false;
  $("translation-delivery").hidden = false;
  updateTranslationOffer();

  if (!pendingOperation) {
    $("translation-visual").replaceWith(makeVisualFrame(result));
  }
  $("upload-panel").hidden = true;
  if (!hasEarlyTargetSelection) showPreview();
}

const drop = $("drop"), input = $("file");
document.querySelectorAll(".tool-button").forEach((button) => {
  button.onclick = () => {
    const tool = button.dataset.tool;
    const prevTools = pendingOperation ? pendingOperation.previousTools : new Set(activeTools);
    const prevLanguage = pendingOperation ? pendingOperation.previousLanguage : $("target-language").value;
    activeTools.has(tool) ? activeTools.delete(tool) : activeTools.add(tool);
    syncToolButtons();
    showPendingState(TOOL_LOADING_LABELS[tool] || "Processing…", prevTools, prevLanguage);
  };
});
drop.onclick = () => { if (!drop.classList.contains("processing-drop")) input.click(); };
drop.onkeydown = (event) => { if ((event.key === "Enter" || event.key === " ") && !drop.classList.contains("processing-drop")) { event.preventDefault(); input.click(); } };
input.onchange = () => input.files[0] && process(input.files[0]);
const zoomDialog = $("image-zoom");
const zoomContent = $("zoom-content");
const zoomPrev = $("zoom-prev");
const zoomNext = $("zoom-next");
const zoomPageCount = $("zoom-page-count");
let zoomState = null;

function showZoomPage(pageNumber) {
  if (!zoomState) return;
  zoomState.page = pageNumber;
  zoomContent.replaceChildren();
  if (pageNumber === 1) {
    const frame = el("div", { className: "zoomed-preview-page" });
    const originalFrame = zoomState.image.closest(".flow-page, .native-page-box");
    const ratio = originalFrame?.style.getPropertyValue("--page-ratio");
    if (ratio) frame.style.setProperty("--page-ratio", ratio);
    if (zoomState.image.naturalWidth && zoomState.image.naturalHeight) {
      frame.style.aspectRatio = `${zoomState.image.naturalWidth} / ${zoomState.image.naturalHeight}`;
    }
    frame.append(zoomState.image.cloneNode(true));
    const overlay = originalFrame?.querySelector(".ocr-box-overlay");
    if (overlay) frame.append(overlay.cloneNode(true));
    zoomContent.append(frame);
  } else {
    const image = el("img", {
      src: `${zoomState.url.replace(/\/$/, "")}/${pageNumber}`,
      alt: `${zoomState.image.alt || "Document"}, page ${pageNumber}`,
    });
    zoomContent.append(image);
  }
  zoomPrev.disabled = pageNumber <= 1;
  zoomNext.disabled = pageNumber >= zoomState.pageCount;
  const canNavigate = Boolean(zoomState.url) && zoomState.pageCount > 1;
  zoomPrev.hidden = !canNavigate;
  zoomNext.hidden = !canNavigate;
  zoomPageCount.hidden = !canNavigate;
  zoomPageCount.textContent = `${pageNumber} / ${zoomState.pageCount}`;
}

const ZOOM_ENABLED = false;   // enlarged preview switched off for now
$("work").addEventListener("click", (event) => {
  if (!ZOOM_ENABLED) return;
  const image = event.target.closest(".visual-frame img");
  if (!image || !zoomDialog) return;
  const documentInfo = renderedResult?.document || {};
  const kind = image.dataset.zoomKind || (image.closest("#source-visual") ? "source" : `target-${renderedResult?.translation?.target_language_code || "en"}`);
  const isSource = kind.startsWith("source");
  const targetCode = kind.startsWith("target-") ? kind.slice("target-".length) : "";
  const target = (renderedResult?.translations || []).find((item) => item.target_language_code === targetCode)
    || renderedResult?.translation || {};
  const pageCount = Math.max(1, Number(isSource ? documentInfo.page_count : target.zoom_page_count) || 1);
  const url = isSource
    ? kind === "source-text" ? documentInfo.zoom_text_preview_url : kind === "source-plain" ? documentInfo.zoom_original_preview_url : documentInfo.zoom_preview_url
    : target.zoom_preview_url;
  zoomState = { image, page: 1, pageCount, url };
  showZoomPage(1);
  zoomDialog.showModal();
});
zoomPrev.onclick = () => zoomState && showZoomPage(Math.max(1, zoomState.page - 1));
zoomNext.onclick = () => zoomState && showZoomPage(Math.min(zoomState.pageCount, zoomState.page + 1));
$("zoom-close").onclick = () => zoomDialog.close();
zoomDialog.addEventListener("click", (event) => {
  if (event.target === zoomDialog) zoomDialog.close();
});
zoomDialog.addEventListener("keydown", (event) => {
  if (event.key === "ArrowLeft" && zoomState) zoomPrev.click();
  if (event.key === "ArrowRight" && zoomState) zoomNext.click();
});
zoomDialog.addEventListener("close", () => {
  zoomContent.replaceChildren();
  zoomPageCount.textContent = "";
  zoomPrev.hidden = true;
  zoomNext.hidden = true;
  zoomPageCount.hidden = true;
  zoomState = null;
});
let activeFileDrags = 0;
const hasDraggedFiles = (event) => Array.from(event.dataTransfer?.types || []).includes("Files");
const setDragging = (on) => {
  // Accept dropped files without adding a visual drag highlight.
};
document.addEventListener("dragenter", (event) => {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();
  activeFileDrags++;
  setDragging(true);
});
document.addEventListener("dragover", (event) => {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();   // required, otherwise the browser refuses the drop
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
});
document.addEventListener("dragleave", (event) => {
  if (!hasDraggedFiles(event)) return;
  activeFileDrags = Math.max(0, activeFileDrags - 1);
  if (!activeFileDrags) setDragging(false);
});
document.addEventListener("drop", (event) => {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();
  activeFileDrags = 0;
  setDragging(false);
  const file = event.dataTransfer.files[0];
  if (file) process(file);
});
