const CONFIG = {
  API_BASE: "https://api.data-compiler.com",
  DIAGNOSTIC_API_BASE: "https://api.data-compiler.com",
  DEMO: false,
};
document.addEventListener("dragover", (event) => event.preventDefault());
document.addEventListener("drop", (event) => event.preventDefault());

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / (1024 ** idx);
  const rounded = idx === 0 || (idx === 1 && val >= 1) ? Math.round(val) : Number(val.toFixed(1));
  return `${rounded} ${units[idx]}`;
}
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
let TOP_30_LANGUAGES = [];
const outputFormatNotice = (name) => `${name} isn't available as an output format yet. Contact us for pricing and delivery date.`;
const targetLanguageNotice = (name) => `${name} isn't available as a target language yet. Contact us for pricing and delivery date.`;
class NoticeError extends Error {}   // a message meant for the user, shown as is
const $ = (id) => document.getElementById(id);
const euros = (amount) => amount.toLocaleString("en-GB", { style: "currency", currency: "EUR" });
const diagnosticApiBase = () => (CONFIG.DIAGNOSTIC_API_BASE || CONFIG.API_BASE).trim().replace(/\/+$/, "");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let processingGeneration = 0;   // bumped per upload: stale async work checks it before touching the DOM
let processingController = null;   // aborts the fetches of the file being replaced
let diagnosticTranslationController = null;
let progressRendered = false;
let coreDone = false;
let documentMode = null;     // "scan" or "native", known from the fast API
let progressRatio = "900 / 1273";
let renderedResult = null;
let comparisonResult = null;
let comparisonView = "original";
let comparisonViewChosen = false;
let activeDiagnosticTarget = "";
let progressiveTargetJobId = "";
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
  if ($("drop-paste-hint")) $("drop-paste-hint").hidden = true;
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
let pendingTimer = null;
let restoreLanguageView = null;
function syncToolButtons() {
  document.querySelectorAll(".tool-button").forEach((button) => {
    const on = activeTools.has(button.dataset.tool);
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", String(on));
  });
}
function clearPendingState() {
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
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
  diagnosticTranslationController?.abort();
  diagnosticTranslationController = null;
  if ($("target-language")) $("target-language").disabled = false;
  const { previousTools, previousLanguage } = pendingOperation;
  activeTools.clear();
  previousTools.forEach((tool) => activeTools.add(tool));
  syncToolButtons();
  clearPendingState();
  if (previousLanguage && restoreLanguageView) restoreLanguageView(previousLanguage);
}
function showPendingState(label, previousTools, previousLanguage, persistent = false) {
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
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
  if (!persistent) {
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      clearPendingState();
    }, 1200);
  }
}
function resetForNewFile() {
  diagnosticTranslationController?.abort();
  diagnosticTranslationController = null;
  activeTools.clear();
  syncToolButtons();
  clearPendingState();
  restoreLanguageView = null;
  window.changeDiagnosticTarget = null;
  const work = $("work");
  work.classList.remove("single-document-preview", "is-reloading", "handwriting-preview");
  work.hidden = true;
  window.__dcInitialJobId = "";
  window.__dcInitialDetectedCode = "";
  window.__dcInitialDiagnostic = null;
  window.__dcSelectedSourceLang = "auto";
  $("source-panel").hidden = false;
  $("translation-panel").hidden = false;
  $("upload-panel").hidden = false;           // the drop zone shows "Analyzing…" while Core works
  $("error").hidden = true;
  for (const id of ["source-status", "translation-status", "stats", "translation-stats", "transcription-warning"]) {
    if ($(id)) {
      $(id).textContent = ""; $(id).replaceChildren(); $(id).hidden = true;
    }
  }
  $("preview-compare").hidden = true;
  comparisonResult = null;
  comparisonView = "original";
  comparisonViewChosen = false;
  setTranslationProgress(false);
  progressiveTargetJobId = "";
  $("target-language").disabled = false;
  $("target-language").onchange = null;
  $("translate-action").setAttribute("aria-disabled", "false");
  if ($("source-view-language")) $("source-view-language").parentElement.hidden = false;
  if ($("transcribe-format")) $("transcribe-format").parentElement.hidden = false;
  if ($("transcription-delivery")) $("transcription-delivery").hidden = true;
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
  diagnosticTranslationController?.abort();
  diagnosticTranslationController = null;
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
    comparisonResult = null;
    comparisonView = "original";
    comparisonViewChosen = false;
    let result = await callDiagnosticApi(file, firstPageOnlyConfirmed, requestId, controller.signal, generation);
    if (generation !== processingGeneration || controller.signal.aborted) return;
    if (result?.fallbackToLegacy) {
      const diagnosticFallback = result.diagnosticFallback;
      if (diagnosticFallback) {
        renderDiagnosticFallback(diagnosticFallback, diagnosticApiBase(), generation);
      }
      result = await callApi(file, controller.signal, generation, requestId);
      if (result && diagnosticFallback) {
        const quickDocument = diagnosticFallback.document || {};
        result.document ||= {};
        if (!result.document.source_language && quickDocument.source_language) {
          result.document.source_language = quickDocument.source_language;
        }
        if (!result.document.source_language_code && quickDocument.source_language_code) {
          result.document.source_language_code = quickDocument.source_language_code;
        }
        result.webDiagnosticFallback = diagnosticFallback;
      }
    }
    if (generation !== processingGeneration || controller.signal.aborted) return;
    coreDone = true;
    render(result);
  } catch (error) {
    if (generation !== processingGeneration || controller.signal.aborted) return;   // a newer file took over: stay silent
    console.error(error);
    if (progressRendered && $("source-visual").querySelector("img")) {
      $("source-status").textContent = error.message || "Document analysis failed.";
      $("source-status").className = "result-heading warn";
      $("source-status").hidden = false;
      $("transcription-warning").hidden = !$("transcription-warning").textContent;
      $("error").hidden = true;
      $("upload-panel").hidden = true;
      $("work").hidden = false;
      return;
    }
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
  // Keep "Analyzing…" until state === "done" so word count, language, price and date are ready together.
  setProgressMode(mode);
  return;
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

function languageLabel(value) {
  const language = typeof value === "string" ? value.trim() : "";
  const code = language.toLowerCase().split("-")[0];
  return Object.entries(LANGUAGE_CODES).find(([name, languageCode]) =>
    languageCode === code || name.toLowerCase() === language.toLowerCase())?.[0] ||
    (typeof TOP_30_LANGUAGES !== "undefined"
      ? TOP_30_LANGUAGES.find(([languageCode, name]) => languageCode.toLowerCase() === language.toLowerCase() || name.toLowerCase() === language.toLowerCase())?.[1]
      : null) || language;
}
function languageCode(value) {
  const language = typeof value === "string" ? value.trim() : "";
  const code = language.toLowerCase();
  const known = Object.entries(LANGUAGE_CODES).find(([name, languageCode]) =>
    name.toLowerCase() === code || languageCode.toLowerCase() === code);
  if (known) return known[1];
  if (typeof TOP_30_LANGUAGES !== "undefined") {
    const top = TOP_30_LANGUAGES.find(([languageCode, name]) => languageCode.toLowerCase() === code || name.toLowerCase() === code);
    if (top) return top[0];
  }
  return code;
}

function progressiveScanType(documentInfo) {
  return documentInfo?.scan_type || "";
}

function diagnosticHealthMessage(health, isFrench = false) {
  const capabilities = health?.capabilities || {};
  const classifier = capabilities.handwriting_classifier;
  const arbiter = capabilities.handwriting_arbiter;
  const classifierMissing = classifier?.deployment_error === "classifier_missing" ||
    classifier?.classifier_weights_available === false ||
    classifier?.classifier_available === false ||
    classifier?.classifier_runtime_available === false;
  if (classifierMissing && arbiter?.configured === true) {
    return isFrench
      ? "Le traitement des manuscrits est dégradé; une vérification manuelle peut être nécessaire."
      : "Handwriting processing is degraded; manual review may be required.";
  }
  if (classifierMissing) {
    return isFrench
      ? "Le traitement des manuscrits est dégradé; une vérification manuelle sera nécessaire pour certains documents."
      : "Handwriting processing is degraded; some documents will require manual review.";
  }
  if (health?.status === "degraded" || classifier?.ready === false || arbiter?.configured === false) {
    return isFrench
      ? "Le service d’analyse est dégradé; certains résultats peuvent nécessiter une vérification manuelle."
      : "Document analysis is degraded; some results may require manual review.";
  }
  return "";
}

async function refreshDiagnosticHealth() {
  const banner = $("diagnostic-health");
  if (!banner) return;
  const isFrench = document.documentElement.lang?.toLowerCase().startsWith("fr");
  try {
    const response = await fetch(`${diagnosticApiBase()}/health`, { cache: "no-store" });
    const health = await response.json().catch(() => null);
    if (!health || typeof health !== "object") {
      throw new Error(`Health endpoint returned no status (HTTP ${response.status}).`);
    }
    const message = diagnosticHealthMessage(health, isFrench);
    if (message) {
      banner.textContent = message;
      banner.hidden = false;
      return;
    }
    if (!response.ok) throw new Error(`Health endpoint returned HTTP ${response.status}.`);
    banner.textContent = "";
    banner.hidden = true;
  } catch (error) {
    console.warn("Could not verify diagnostic service health.", error);
    banner.textContent = isFrench
      ? "La disponibilité de l’aperçu manuscrit n’a pas pu être vérifiée."
      : "Handwriting preview availability could not be verified.";
    banner.hidden = false;
  }
}

function diagnosticErrorMessage(diagnostic, isFrench = false) {
  const errorMessage = diagnostic?.error?.message || diagnostic?.message;
  return errorMessage || "Document analysis failed. Please contact support if the issue persists.";
}

function canStartProgressiveHandwriting(diagnostic) {
  return diagnostic?.status === "awaiting_target" &&
    diagnostic.document?.scan_type === "handwritten" &&
    diagnostic.document?.classification_route !== "legacy";
}

function diagnosticReviewNotice(documentInfo, isFrench = false) {
  const reason = documentInfo?.uncertain_reason;
  if (documentInfo?.needs_review !== true && !reason) return "";
  const details = [];
  if (reason === "classifier_missing") {
    details.push(isFrench
      ? "La classification nécessite une vérification manuelle."
      : "The classification needs manual review.");
  } else if (reason === "low_confidence") {
    details.push(isFrench
      ? "La classification est incertaine et nécessite une vérification manuelle."
      : "The classification is uncertain and needs manual review.");
  } else if (reason === "error") {
    details.push(isFrench
      ? "La classification automatique n’a pas abouti; vérifiez le résultat manuellement."
      : "Automatic classification could not be completed; please review the result manually.");
  }
  if (!details.length && documentInfo?.needs_review === true) {
    details.push(isFrench ? "Vérification manuelle requise." : "Manual review required.");
  }
  return details.join(" ");
}

function diagnosticFallbackNotice(diagnostic, isFrench) {
  const fallback = diagnostic?.fallback || diagnostic || {};
  const documentInfo = diagnostic?.document || {};
  const needsReview = fallback.needs_review === true || documentInfo.needs_review === true;
  const uncertainReason = fallback.uncertain_reason || documentInfo.uncertain_reason;
  const details = [
    uncertainReason === "classifier_missing"
      ? (isFrench ? "La classification nécessite une vérification manuelle." : "The classification needs manual review.")
      : uncertainReason === "low_confidence"
        ? (isFrench ? "La classification est incertaine et nécessite une vérification manuelle." : "The classification is uncertain and needs manual review.")
        : uncertainReason === "error"
          ? (isFrench ? "La classification automatique n’a pas abouti; vérifiez le résultat manuellement." : "Automatic classification could not be completed; please review the result manually.")
          : "",
    !uncertainReason && needsReview ? (isFrench ? "Vérification manuelle requise." : "Manual review required.") : "",
    !uncertainReason && !needsReview ? fallback.message || "" : "",
  ].filter(Boolean);
  return {
    fallback,
    text: details.join(" "),
    needsReview,
    uncertainReason,
    scanType: fallback.scan_type || documentInfo.scan_type || "",
    sourceLanguage: documentInfo.source_language || fallback.source_language || "",
    classificationSource: documentInfo.classification_source || fallback.classification_source || "",
    classificationRoute: documentInfo.classification_route || fallback.classification_route || "",
  };
}

function configureProgressiveTargetSelect(jobId, sourceLanguage, sourceLanguageCode) {
  if (progressiveTargetJobId === jobId) return;
  progressiveTargetJobId = jobId;
  const isFrench = document.documentElement.lang?.toLowerCase().startsWith("fr");
  const sourceCode = String(sourceLanguageCode ||
    Object.entries(LANGUAGE_CODES).find(([name]) => name.toLowerCase() === String(sourceLanguage || "").toLowerCase())?.[1] ||
    sourceLanguage || "").toLowerCase().split("-")[0];
  const languages = TOP_30_LANGUAGES.filter(([code]) => code !== sourceCode);
  const select = $("target-language");
  select.replaceChildren(
    el("option", { value: "" }, isFrench ? "Choisir une langue" : "Choose a language"),
    ...languages.map(([code, name]) => el("option", { value: code }, name))
  );
  select.value = "";
  select.disabled = false;
  select.parentElement.hidden = false;
  // Keep the visible language picker and the awaited first target in sync.
  // This listener is installed before waitForTargetLanguage() starts polling.
  select.onchange = () => {
    const selected = select.value;
    const option = [...select.options].find((item) => item.value === selected);
    if (selected && typeof window.setupGtLanguagePickers === "function") {
      window.setupGtLanguagePickers(sourceCode, selected);
    }
  };
}

function normalizeDiagnostic(diagnostic, api, targetLanguage) {
  const documentInfo = diagnostic.document || {};
  const preview = diagnostic.preview || {};
  const targetCode = String(targetLanguage || documentInfo.target_language_code || "").toLowerCase();
  const apiTranslations = Array.isArray(diagnostic.translations) ? diagnostic.translations : [];
  const selectedApiTranslation = targetCode
    ? apiTranslations.find((item) => String(item.language_code || "").toLowerCase() === targetCode)
    : null;
  const translatedPath = selectedApiTranslation?.sample_png_url ||
    (targetCode && !apiTranslations.length ? preview.translated_image_url : null);
  const translatedUrl = artifactUrl(api, translatedPath);
  const fastDiagnostic = {
    ...diagnostic,
    preview: { ...preview, translated_image_url: translatedPath || null },
  };
  const language = languageLabel(targetLanguage || documentInfo.target_language || "en");
  const rawEstimatedWords = documentInfo.estimated_word_count;
  const estimatedWords = rawEstimatedWords !== null && rawEstimatedWords !== undefined && rawEstimatedWords !== "" &&
    Number.isFinite(Number(rawEstimatedWords))
    ? Number(rawEstimatedWords)
    : null;
  const normalized = {
    fastDiagnostic,
    document: {
      ...documentInfo,
      kind: "handwriting",
      mode: "scan",
      word_count: estimatedWords ?? documentInfo.word_count,
      word_count_is_estimated: Boolean(documentInfo.word_count_is_estimated || documentInfo.estimated_word_count_is_estimate),
      original_preview: {
        url: artifactUrl(api, preview.enhanced_png_url || preview.original_png_url),
        width: preview.width,
        height: preview.height,
      },
    },
    transcription: {
      status: "needs_review",
    },
    translation: {
      status: selectedApiTranslation ? "ready" : "needs_review",
      target_language: targetCode || language,
      target_language_name: language,
      estimated_word_count: selectedApiTranslation?.estimated_word_count ?? estimatedWords,
      word_count_unit: selectedApiTranslation?.word_count_unit || "words",
      word_count_is_estimated: Boolean(selectedApiTranslation?.word_count_is_estimated || documentInfo.word_count_is_estimated),
      preview: {
        mode: "scan_text_fade",
        target_text_url: translatedUrl,
      },
    },
    targetPreviews: apiTranslations.map((item) => ({
      language: item.language || languageLabel(item.language_code),
      language_code: item.language_code,
      url: artifactUrl(api, item.sample_png_url),
    })),
    translations: apiTranslations.map((item) => ({
      target_language: item.language_code,
      target_language_code: item.language_code,
      target_language_name: item.language || languageLabel(item.language_code),
      status: "ready",
      estimated_word_count: item.estimated_word_count,
      word_count_unit: item.word_count_unit || "words",
      word_count_is_estimated: Boolean(item.word_count_is_estimated),
      layout: item.layout,
      preview: { mode: "scan_text_fade", target_text_url: artifactUrl(api, item.sample_png_url) },
    })),
  };
  absoluteArtifactUrls(normalized, api);
  return normalized;
}

function renderProgressivePreview(diagnostic, api, generation, targetLanguage, jobId) {
  if (generation !== processingGeneration) return;
  const result = normalizeDiagnostic(diagnostic, api, targetLanguage);
  comparisonResult = result;
  progressRendered = true;
  documentMode = "scan";
  $("work").classList.add("handwriting-preview");

  const documentInfo = result.document;
  const isFrench = document.documentElement.lang?.toLowerCase().startsWith("fr");
  const classification = progressiveScanType(documentInfo);
  const classificationLabel = classification === "handwritten"
    ? (isFrench ? "Écriture manuscrite détectée automatiquement" : "Handwriting detected automatically")
    : (classification === "printed"
      ? (isFrench ? "Document imprimé détecté" : "Printed document detected")
      : (isFrench ? "Type de document incertain" : "Document type uncertain"));
  const sourceLanguage = languageLabel(documentInfo.source_language) || (isFrench ? "Langue inconnue" : "Language pending");
  if ($("source-status")) $("source-status").textContent = `${sourceLanguage || "Detected"}`;
  $("source-status").hidden = false;
  $("source-status").className = "result-heading warn";
  const reviewNotice = diagnosticReviewNotice(documentInfo, isFrench);
  const transcriptionNotice = isFrench
    ? "Transcription automatique, à vérifier."
    : "Automatic transcription — please verify.";
  $("transcription-warning").textContent = [reviewNotice, transcriptionNotice].filter(Boolean).join(" ");
  $("transcription-warning").hidden = true;
  if ($("source-view-language")) $("source-view-language").parentElement.hidden = true;
  if ($("transcribe-format")) $("transcribe-format").parentElement.hidden = true;
  const compiledArtifact = documentInfo.compiled_artifact || "compiled.pdf";
  const downloadHref = `${CONFIG.DIAGNOSTIC_API_BASE}/v1/diagnostics/${encodeURIComponent(jobId)}/${encodeURIComponent(compiledArtifact)}`;
  if ($("transcribe-action")) {
    $("transcribe-action").textContent = isFrench ? "Télécharger" : "Download";
    $("transcribe-action").href = downloadHref;
    $("transcribe-action").setAttribute("download", compiledArtifact);
    $("transcribe-action").hidden = false;
  }
  if ($("gt-download")) {
    $("gt-download").href = downloadHref;
    $("gt-download").setAttribute("download", compiledArtifact);
  }
  if ($("transcription-delivery")) $("transcription-delivery").hidden = true;
  const translatedCount = targetLanguage && result.translation?.preview?.target_text_url
    ? result.translation.estimated_word_count : null;
  const wordCount = Number.isFinite(translatedCount) ? translatedCount : documentInfo.word_count;
  const countUnit = Number.isFinite(translatedCount) ? result.translation.word_count_unit || "words" : "words";
  const compiledBytes = documentInfo.compiled_size_bytes || uploadedBytes;
  const effectiveJobId = jobId || diagnostic.job_id || "";
  if (effectiveJobId && window.__dcInitialJobId !== effectiveJobId) {
    window.__dcInitialJobId = effectiveJobId;
    window.__dcInitialDiagnostic = null;
    window.__dcInitialDetectedCode = "";
  }
  if (effectiveJobId && !window.__dcInitialDetectedCode && diagnostic.document_info?.source_language_code && (!window.__dcSelectedSourceLang || window.__dcSelectedSourceLang === "auto")) {
    window.__dcInitialDetectedCode = diagnostic.document_info.source_language_code.toLowerCase();
    window.__dcInitialDiagnostic = diagnostic;
  }
  window.__dcCurrentJobId = jobId;
  window.__dcCurrentApi = api;
  window.__dcParsedText = documentInfo.parsed_text || "";
  window.__dcWordBoxes = Array.isArray(documentInfo.word_boxes)
    ? documentInfo.word_boxes
    : Array.isArray(diagnostic.preview?.word_boxes)
      ? diagnostic.preview.word_boxes
      : (Array.isArray(diagnostic.preview?.boxes) ? diagnostic.preview.boxes : []);
  window.__dcUncertainPassages = Array.isArray(documentInfo.uncertain_passages) ? documentInfo.uncertain_passages : [];
  window.__dcDiagnosticJobId = diagnostic.job_id || "";
  window.__dcDiagnosticApi = api;
  window.__dcOriginalUrl = artifactUrl(api, diagnostic.preview?.original_png_url) || "";
  window.__dcCompiledUrl = artifactUrl(api, diagnostic.preview?.enhanced_png_url) || window.__dcOriginalUrl;

  const showOrigLabel = $("gt-show-original-label");
  if (showOrigLabel) {
    showOrigLabel.textContent = "Show original";
  }

  const summaryEl = $("gt-summary");
  if (summaryEl) {
    const summaryParts = [];
    const hasSignificantReduction =
      uploadedBytes > 0 && compiledBytes > 0 && (uploadedBytes - compiledBytes) / uploadedBytes > 0.2;
    if (hasSignificantReduction) {
      summaryParts.push(`${formatBytes(uploadedBytes)} → ${formatBytes(compiledBytes)}`);
    }
    if (wordCount > 0) {
      summaryParts.push(`${wordCount} ${countUnit}`);
    }
    if (documentInfo.cleaned) {
      summaryParts.push("Cleaned");
    }
    if (documentInfo.straightened) {
      summaryParts.push("Straightened");
    }
    const uncertainCount = Number.isFinite(documentInfo.uncertain_count)
      ? documentInfo.uncertain_count
      : window.__dcUncertainPassages.length;
    summaryEl.textContent = summaryParts.join(" · ");
    if (uncertainCount > 0 && !targetLanguage && (!window.__dcSelectedSourceLang || window.__dcSelectedSourceLang === "auto")) {
      summaryEl.append(el("span", { className: "gt-uncertain-count" },
        `${summaryParts.length ? " · " : ""}${uncertainCount} uncertain passage${uncertainCount > 1 ? "s" : ""}`));
    }
  }
  setTimeout(() => {
    if (typeof window.renderUncertainReticles === "function") window.renderUncertainReticles();
  }, 50);

  const detectedCode = (documentInfo.source_language_code || "").toLowerCase();
  if (typeof window.setupGtLanguagePickers === "function") {
    window.setupGtLanguagePickers(
      window.__dcInitialDetectedCode || detectedCode,
      targetLanguage,
      window.__dcSelectedSourceLang || "auto"
    );
  }

  if ($("stats")) {
    $("stats").hidden = true;
  }
  if ($("source-panel")) $("source-panel").hidden = false;
  if ($("gt-empty-bar")) $("gt-empty-bar").hidden = true;
  if ($("source-visual")) $("source-visual").hidden = false;
  $("work").classList.add("single-document-preview");
  if ($("translation-panel")) $("translation-panel").hidden = true;
  configureProgressiveTargetSelect(jobId, documentInfo.source_language, documentInfo.source_language_code);

  const original = documentInfo.original_preview;
  if (original.url) {
    const sourceVisual = $("source-visual");
    sourceVisual.classList.add("diagnostic-flow-frame");
    sourceVisual.style.aspectRatio = `${original.width || 900} / ${original.height || 1273}`;
  }

  const selectedTranslation = (diagnostic.translations || []).find((item) =>
    String(item.language_code || "").toLowerCase() === String(targetLanguage || "").toLowerCase());
  const translatedUrl = result.translation?.preview?.target_text_url
    || (selectedTranslation?.sample_png_url ? artifactUrl(api, selectedTranslation.sample_png_url) : "");
  const showTranslated = Boolean(targetLanguage && translatedUrl);
  comparisonView = showTranslated ? "translated" : "original";
  window.__dcDisplayedText = showTranslated ? (selectedTranslation?.translated_text ?? "") : window.__dcParsedText;
  window.__dcDisplayedTarget = showTranslated ? targetLanguage : "";
  const download = $("gt-download");
  if (download) {
    const targetQuery = showTranslated ? `?target_language=${encodeURIComponent(targetLanguage)}` : "";
    download.href = `${api}/v1/diagnostics/${encodeURIComponent(jobId)}/download${targetQuery}`;
    const filename = documentInfo.original_filename || "document.png";
    const dot = filename.lastIndexOf(".");
    const stem = dot > 0 ? filename.slice(0, dot) : filename;
    const extension = dot > 0 ? filename.slice(dot) : ".png";
    download.download = `${stem}-compiled${showTranslated ? `-${targetLanguage}` : ""}${extension}`;
  }
  const sourceVisual = $("source-visual");
  const displayUrl = showTranslated ? translatedUrl : window.__dcCompiledUrl;
  showHandwritingImage(displayUrl, showTranslated ? `Document translated to ${languageLabel(targetLanguage)}` : "Re-inked source document");
  $("preview-compare").hidden = true;
  $("translation-panel").hidden = true;
  $("transcription-warning").hidden = true;
  $("source-status").hidden = true;
  setTranslationProgress(Boolean(targetLanguage && !showTranslated));
  $("work").classList.add("single-document-preview");
  $("source-panel").hidden = false;
  $("upload-panel").hidden = true;
  $("work").hidden = false;
}

function setTranslationProgress(visible, message = "") {
  const status = $("translation-progress");
  if (!status) return;
  const isFrench = document.documentElement.lang?.toLowerCase().startsWith("fr");
  status.textContent = message || (isFrench ? "Traduction en cours…" : "Translation in progress…");
  status.hidden = !visible;
}

function showHandwritingImage(url, alt) {
  const visual = $("source-visual");
  if (!visual || !url) return;
  const compare = Boolean($("gt-show-original")?.checked && window.__dcOriginalUrl);
  const existing = visual.querySelector(".scan-base");
  if (existing?.getAttribute("src") === url && visual.classList.contains("gt-compare-grid") === compare) return;
  visual.querySelectorAll(".gt-reticle").forEach((item) => item.remove());
  const image = el("img", { className: "scan-base", src: url, alt });
  image.onload = () => window.renderUncertainReticles?.();
  if (compare) {
    visual.classList.add("gt-compare-grid");
    const original = el("div", { className: "gt-compare-pane" },
      el("img", { src: window.__dcOriginalUrl, alt: "Original document" }));
    const current = el("div", { className: "gt-compare-pane" }, image);
    visual.replaceChildren(original, current);
  } else {
    visual.classList.remove("gt-compare-grid");
    visual.replaceChildren(image);
  }
  if (image.complete) window.renderUncertainReticles?.();
}

function renderDiagnosticAnalysis(diagnostic, api, generation) {
  if (generation !== processingGeneration) return;
  const originalUrl = artifactUrl(api, diagnostic.preview?.original_png_url);
  if (!originalUrl) return;
  progressRendered = true;
  documentMode = "scan";
  const isFrench = document.documentElement.lang?.toLowerCase().startsWith("fr");
  const sourceVisual = $("source-visual");
  sourceVisual.classList.add("diagnostic-flow-frame");
  sourceVisual.style.aspectRatio = `${diagnostic.preview?.width || 900} / ${diagnostic.preview?.height || 1273}`;
  if (sourceVisual.querySelector(".scan-base")?.getAttribute("src") !== originalUrl) {
    sourceVisual.replaceChildren(el("img", {
      className: "scan-base",
      src: originalUrl,
      alt: isFrench ? "Image originale du document" : "Original document image",
    }));
  }
  $("source-status").textContent = isFrench ? "Analyse en cours…" : "Analysis in progress…";
  $("source-status").className = "result-heading progress-heading";
  $("source-status").hidden = false;
  $("transcription-warning").hidden = true;
  if ($("source-view-language")) $("source-view-language").parentElement.hidden = true;
  if ($("transcribe-format")) $("transcribe-format").parentElement.hidden = true;
  if ($("transcribe-action")) {
    $("transcribe-action").textContent = isFrench ? "Télécharger" : "Download";
    $("transcribe-action").href = "#";
    $("transcribe-action").hidden = false;
  }
  if ($("transcription-delivery")) $("transcription-delivery").hidden = true;
  if ($("stats")) {
    $("stats").replaceChildren(...(uploadedBytes > 0
      ? [sizeReductionMetric(0, isFrench ? "Taille du fichier envoyé." : "Uploaded file size.")]
      : []));
    $("stats").hidden = false;
  }
  $("translation-status").textContent = isFrench ? "Analyse du document en cours…" : "Analyzing document…";
  $("translation-status").className = "result-heading progress-heading";
  $("translation-status").hidden = false;
  $("translation-stats").replaceChildren();
  $("translation-stats").hidden = true;
  if ($("translation-delivery")) {
    $("translation-delivery").textContent = "";
    $("translation-delivery").hidden = true;
  }
  $("translate-action").textContent = isFrench ? "Télécharger" : "Download";
  $("translate-action").href = "/pricing.html";
  $("translate-action").setAttribute("aria-disabled", "false");
  $("preview-compare").hidden = true;
  $("target-language").parentElement.hidden = true;
  if ($("translation-format")) $("translation-format").parentElement.hidden = true;
  $("work").classList.add("single-document-preview");
  $("source-panel").hidden = false;
  $("translation-panel").hidden = true;
  $("upload-panel").hidden = true;
  $("work").hidden = false;
}

function renderDiagnosticFallback(diagnostic, api, generation) {
  if (generation !== processingGeneration) return;
  if (diagnostic.preview?.original_png_url) renderDiagnosticAnalysis(diagnostic, api, generation);
  const isFrench = document.documentElement.lang?.toLowerCase().startsWith("fr");
  const notice = diagnosticFallbackNotice(diagnostic, isFrench);
  const typeLabel = notice.scanType === "uncertain"
    ? (isFrench ? "Classification incertaine" : "Classification uncertain")
    : notice.scanType === "printed"
      ? (isFrench ? "Document imprimé" : "Printed document")
      : (isFrench ? "Analyse en repli" : "Fallback analysis");
  const sourceLanguage = languageLabel(notice.sourceLanguage);
  $("source-status").textContent = `${typeLabel}${sourceLanguage ? ` · ${sourceLanguage}` : ""}`;
  $("source-status").className = "result-heading warn";
  $("transcription-warning").textContent = notice.text;
  $("transcription-warning").hidden = !notice.text;
  $("translation-status").textContent = isFrench
    ? "Utilisation du flux de vérification existant…"
    : "Using the existing review workflow…";
  $("translation-status").className = "result-heading progress-heading";
}

function showComparisonView(view, chosen = true) {
  comparisonView = view === "translated" ? "translated" : "original";
  if (chosen) comparisonViewChosen = true;
  if (typeof window.renderUncertainReticles === "function") window.renderUncertainReticles();
  document.querySelectorAll("[data-preview-view]").forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.previewView === comparisonView));
  });
  if (!comparisonResult) return;
  const currentFrame = $("translation-visual");
  if (comparisonView === "original") {
    const info = comparisonResult.document || {};
    const original = info.original_preview || {};
    if (currentFrame.querySelector(".scan-base")?.getAttribute("src") === original.url) return;
    const frame = el("div", { id: "translation-visual", className: "visual-frame" },
      el("img", {
        className: "scan-base",
        src: original.url || "",
        alt: document.documentElement.lang?.toLowerCase().startsWith("fr") ? "Image originale du document" : "Original document image",
      }));
    frame.style.aspectRatio = `${original.width || 900} / ${original.height || 1273}`;
    $("translation-visual").replaceWith(frame);
    return;
  }
  const translatedUrl = comparisonResult.translation?.preview?.target_text_url;
  if (translatedUrl && currentFrame.querySelector("img")?.getAttribute("src") === translatedUrl) return;
  currentFrame.replaceWith(makeVisualFrame(comparisonResult));
}

function waitForTargetLanguage(signal, generation) {
  const select = $("target-language");
  return new Promise((resolve) => {
    const finish = (value) => {
      select.removeEventListener("change", onChange);
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onChange = () => {
      if (select.value) finish(select.value);
    };
    const onAbort = () => finish("");
    if (signal.aborted || generation !== processingGeneration) {
      finish("");
      return;
    }
    select.addEventListener("change", onChange);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function translateExistingDiagnostic(jobId, api, targetLanguage, signal, generation) {
  const form = new FormData();
  form.append("target_language", targetLanguage);
  const started = await fetch(`${api}/v1/diagnostics/${encodeURIComponent(jobId)}/translate`, {
    method: "POST", body: form, signal,
  });
  if (!started.ok) throw await apiNotice(started, `Could not start translation: HTTP ${started.status}`);
  for (let attempt = 0; attempt < 180; attempt++) {
    if (signal.aborted || generation !== processingGeneration) throw new DOMException("Translation cancelled", "AbortError");
    if (attempt) await sleep(750);
    const response = await fetch(`${api}/v1/diagnostics/${encodeURIComponent(jobId)}`, { signal });
    if (!response.ok) throw new Error(`Translation status failed: HTTP ${response.status}`);
    const diagnostic = await response.json();
    if (signal.aborted || generation !== processingGeneration) throw new DOMException("Translation cancelled", "AbortError");
    const translation = (diagnostic.translations || []).find((item) => String(item.language_code || "").toLowerCase() === targetLanguage);
    if (translation) return diagnostic;
    if (diagnostic.status === "error") throw new Error(diagnostic.message || "Translation failed.");
    if (diagnostic.status === "done" && diagnostic.translation_status === "unavailable") {
      throw new Error("Translation is unavailable for this language or the DeepL service is not configured.");
    }
  }
  throw new Error("Translation timed out.");
}

async function callDiagnosticApi(file, firstPageOnlyConfirmed, requestId, signal, generation) {
  const api = diagnosticApiBase();
  const stale = () => signal.aborted || generation !== processingGeneration;
  const form = new FormData();
  form.append("file", file);
  form.append("request_id", requestId);
  form.append("first_page_only_confirmed", String(firstPageOnlyConfirmed));
  let uploaded;
  try {
    uploaded = await fetch(`${api}/v1/diagnostics`, { method: "POST", body: form, signal });
  } catch (error) {
    if (stale()) return null;
    console.info("Diagnostic API is not routed yet; using the existing processing API.", error);
    return { fallbackToLegacy: true, fallbackReason: "Could not connect to the diagnostic API. Check the tunnel URL and port 8000 service." };
  }
  if (stale()) return null;
  if ([404, 405, 501].includes(uploaded.status)) return { fallbackToLegacy: true, fallbackReason: `The API is reachable, but POST /v1/diagnostics returned HTTP ${uploaded.status}.` };
  if (uploaded.status === 409) {
    const detail = await uploaded.json().catch(() => ({}));
    if (detail.detail?.code === "first_page_confirmation_required") {
      const confirmed = window.confirm(detail.detail.message || "Only the first page will be treated. Continue?");
      if (!confirmed) throw new Error("First-page-only processing was cancelled.");
      return callDiagnosticApi(file, true, requestId, signal, generation);
    }
  }
  if (!uploaded.ok) throw await apiNotice(uploaded, `Diagnostic upload failed: HTTP ${uploaded.status}`);
  const uploadResult = await uploaded.json();
  const jobId = uploadResult.job_id;
  if (!jobId) return { fallbackToLegacy: true, fallbackReason: "The diagnostic API did not return a job id." };

  let targetLanguage = "";
  for (let attempt = 0; attempt < 180; attempt++) {
    if (stale()) return null;
    if (attempt) await sleep(750);
    if (stale()) return null;
    const response = await fetch(`${api}/v1/diagnostics/${encodeURIComponent(jobId)}`, { signal });
    if (stale()) return null;
    if (!response.ok) throw new Error(`Diagnostic status failed: HTTP ${response.status}`);
    const diagnostic = await response.json();
    if (stale()) return null;
    const scanType = progressiveScanType(diagnostic.document);
    const analyzing = diagnostic.status === "preview_ready" && diagnostic.progress?.stage === "analyzing";
    if (diagnostic.preview?.original_png_url &&
        (analyzing || (diagnostic.status === "error" && !scanType))) {
      renderDiagnosticAnalysis(diagnostic, api, generation);
    }
    if (diagnostic.status === "error") {
      throw new Error(diagnosticErrorMessage(
        diagnostic,
        document.documentElement.lang?.toLowerCase().startsWith("fr")
      ));
    }
    if (diagnostic.status === "cancelled") {
      throw new Error(diagnostic.message || "Document analysis was cancelled.");
    }
    if (diagnostic.status === "fallback_required") {
      return {
        fallbackToLegacy: true,
        fallbackReason: diagnostic.message || "Using the existing processing flow.",
        diagnosticFallback: diagnostic,
      };
    }
    if (analyzing) continue;
    if ((canStartProgressiveHandwriting(diagnostic) || diagnostic.document?.mode === "native") && !targetLanguage) {
      renderProgressivePreview(diagnostic, api, generation, "", jobId);
      const selectedLanguage = await waitForTargetLanguage(signal, generation);
      if (stale() || !selectedLanguage) return null;
      targetLanguage = languageCode(selectedLanguage);
      $("target-language").disabled = true;
      renderProgressivePreview({ ...diagnostic, status: "preview_ready", stage: "translating" }, api, generation, targetLanguage, jobId);
      const translateForm = new FormData();
      translateForm.append("target_language", targetLanguage);
      const translateResponse = await fetch(`${api}/v1/diagnostics/${encodeURIComponent(jobId)}/translate`, {
        method: "POST",
        body: translateForm,
        signal,
      });
      if (stale()) return null;
      if (!translateResponse.ok) throw await apiNotice(translateResponse, `Could not start translation: HTTP ${translateResponse.status}`);
      continue;
    }
    if (diagnostic.status === "awaiting_target" && !canStartProgressiveHandwriting(diagnostic) && diagnostic.document?.mode !== "native") {
      throw new Error("The API returned an unsupported target-selection classification.");
    }
    if (diagnostic.status === "preview_ready" && (scanType === "handwritten" || diagnostic.document?.mode === "native")) {
      renderProgressivePreview(diagnostic, api, generation, targetLanguage, jobId);
    }
    if (diagnostic.status === "done") {
      if (scanType !== "handwritten" && diagnostic.document?.mode !== "native") throw new Error("The API completed without a handwritten classification.");
      return normalizeDiagnostic(diagnostic, api, targetLanguage);
    }
  }
  throw new Error("Diagnostic processing timed out");
}

function artifactUrl(api, path) {
  return path ? new URL(path, `${api}/`).href : "";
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
  const targets = result.targetPreviews || [];
  const pageRatio = `${info.original_preview.width || 900} / ${info.original_preview.height || 1273}`;
  const source = el("div", { className: "flow-page text-preview" },
    info.original_preview.url
      ? el("img", { src: info.original_preview.url, alt: "Original document image", dataset: { zoomKind: "source-plain" } })
      : el("span", { className: "missing-source" }, "Original document preview unavailable."));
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

function renderHandwritingResult(result) {
  const diagnostic = result.fastDiagnostic;
  const api = diagnosticApiBase();
  const sourceCode = languageCode(diagnostic.document?.source_language_code || result.document?.source_language || "");
  activeDiagnosticTarget = languageCode(result.translation?.target_language || "");
  comparisonResult = result;
  renderProgressivePreview(diagnostic, api, processingGeneration, activeDiagnosticTarget, diagnostic.job_id);
  window.changeDiagnosticTarget = (code, name) => {
    diagnosticTranslationController?.abort();
    diagnosticTranslationController = null;
    if (code === sourceCode) {
      activeDiagnosticTarget = "";
      renderProgressivePreview(comparisonResult.fastDiagnostic, api, processingGeneration, "", diagnostic.job_id);
      window.setupGtLanguagePickers(sourceCode, sourceCode);
      return;
    }
    const controller = new AbortController();
    diagnosticTranslationController = controller;
    const generation = processingGeneration;
    const uncertainty = $("gt-summary")?.querySelector(".gt-uncertain-count");
    if (uncertainty) uncertainty.hidden = true;
    setTranslationProgress(true);
    void (async () => {
      try {
        const current = comparisonResult.fastDiagnostic;
        const cached = (current.translations || []).some((item) =>
          String(item.language_code || "").toLowerCase() === code);
        const updated = cached ? current : await translateExistingDiagnostic(diagnostic.job_id, api, code, controller.signal, generation);
        if (controller.signal.aborted || generation !== processingGeneration) return;
        const normalized = normalizeDiagnostic(updated, api, code);
        comparisonResult = normalized;
        renderedResult = normalized;
        activeDiagnosticTarget = code;
        renderProgressivePreview(updated, api, generation, code, diagnostic.job_id);
      } catch (error) {
        if (controller.signal.aborted || generation !== processingGeneration) return;
        setTranslationProgress(false);
        if (uncertainty) uncertainty.hidden = false;
        $("source-status").textContent = error.message || "Translation failed.";
        $("source-status").className = "result-heading warn";
        $("source-status").hidden = false;
        window.setupGtLanguagePickers(sourceCode, activeDiagnosticTarget || sourceCode);
      } finally {
        if (diagnosticTranslationController === controller) diagnosticTranslationController = null;
      }
    })();
  };
}

function render(result) {
  renderedResult = result;
  const documentInfo = result.document || {};
  const transcription = result.transcription || {};
  const translation = result.translation || {};
  const isHandwritingDiagnostic = progressiveScanType(result.fastDiagnostic?.document) === "handwritten";
  if (isHandwritingDiagnostic) {
    renderHandwritingResult(result);
    return;
  }
  const diagnosticFallback = result.webDiagnosticFallback;
  const hasDiagnosticFallback = Boolean(diagnosticFallback);
  const isFrench = document.documentElement.lang?.toLowerCase().startsWith("fr");
  const fallbackNotice = hasDiagnosticFallback ? diagnosticFallbackNotice(diagnosticFallback, isFrench) : null;
  if (isHandwritingDiagnostic) comparisonResult = result;
  $("transcription-warning").hidden = !isHandwritingDiagnostic && !fallbackNotice?.text;
  if (isHandwritingDiagnostic) {
    const reviewNotice = diagnosticReviewNotice(result.fastDiagnostic?.document || documentInfo, isFrench);
    const transcriptionNotice = isFrench
      ? "Transcription automatique, à vérifier."
      : "Automatic transcription — please verify.";
    $("transcription-warning").textContent = [reviewNotice, transcriptionNotice].filter(Boolean).join(" ");
  } else if (hasDiagnosticFallback) {
    $("transcription-warning").textContent = fallbackNotice.text;
  }
  $("preview-compare").hidden = !isHandwritingDiagnostic;
  document.querySelectorAll("[data-preview-view]").forEach((button) => {
    button.disabled = button.dataset.previewView === "translated" &&
      (!isHandwritingDiagnostic || !result.fastDiagnostic?.preview?.translated_image_url);
  });
  const words = isHandwritingDiagnostic
    ? documentInfo.estimated_word_count ?? documentInfo.word_count ?? result.words ?? 0
    : documentInfo.word_count ?? result.words ?? 0;
  const language = documentInfo.source_language || result.language || fallbackNotice?.sourceLanguage || "Unknown";
  const kind = documentInfo.kind || result.kind || "other";
  const isScannedDocument = documentInfo.mode === "scan" ||
    ["printed_scan", "handwriting", "scan"].includes(kind);
  // One "PDF" entry in the UI; the artifact behind it is the server default, else layer for scans, text otherwise.
  const pdfKey = ["pdf_layer", "pdf_text"].includes(documentInfo.default_output_format)
    ? documentInfo.default_output_format
    : (isScannedDocument ? "pdf_layer" : "pdf_text");
  const pdfKeyFor = (format) => (format === "PDF" ? pdfKey : null);

  const noTranscriptionNeeded = documentInfo.transcription_needed === false;
  const fallbackTypeLabel = fallbackNotice?.scanType === "uncertain"
    ? (isFrench ? "Classification incertaine" : "Classification uncertain")
    : fallbackNotice?.scanType === "printed"
      ? (isFrench ? "Document imprimé détecté" : "Printed document detected")
      : fallbackNotice?.scanType === "handwritten"
        ? (isFrench ? "Écriture manuscrite détectée automatiquement" : "Handwriting detected automatically")
        : "";
  $("source-status").textContent = hasDiagnosticFallback && fallbackTypeLabel
    ? `${fallbackTypeLabel}${fallbackNotice.sourceLanguage || language !== "Unknown" ? ` · ${languageLabel(fallbackNotice.sourceLanguage || language)}` : ""}`
    : isHandwritingDiagnostic
    ? `${document.documentElement.lang?.toLowerCase().startsWith("fr") ? "Écriture manuscrite détectée automatiquement" : "Handwriting detected automatically"} · ${languageLabel(language)}`
    : noTranscriptionNeeded
      ? REVIEW_STATUS
      : statusText(transcription.status, documentInfo.processing_label || "Transcription");
  $("source-status").hidden = false;
  $("source-status").className = "result-heading warn";
  $("translation-status").textContent = statusText(translation.status, "Translation");
  $("translation-status").hidden = false;
  $("translation-status").className = "result-heading warn";
  const metrics = [
    el("div", { title: documentInfo.word_count_is_estimated ? "Estimated total word count." : "words" },
      el("strong", {}, `${words}w`),
      ...(documentInfo.word_count_is_estimated ? [el("span", {}, "estimated total")] : [])),
    el("div", {}, el("strong", {}, language), el("span", {}, "language"))];
  const updateTranscriptionReduction = () => {
    const stats = isHandwritingDiagnostic ? [] : [metrics[0]];
    if (!isHandwritingDiagnostic && documentInfo.page_count !== null && documentInfo.page_count !== undefined) {
      stats.push(el("div", {}, el("strong", {}, String(documentInfo.page_count)), el("span", {}, "pages")));
    }
    if (!isHandwritingDiagnostic) stats.push(metrics[1]);
    if (uploadedBytes > 0) {
      stats.push(sizeReductionMetric(0, "Uploaded file size."));
    }
    if ($("stats")) {
      $("stats").replaceChildren(...stats);
      $("stats").hidden = false;
    }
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

  const chosenTranscribeFormat = (progressRendered && $("transcribe-format")?.value) || "PDF";
  if ($("transcribe-format")) {
    fillSelect($("transcribe-format"), FORMATS, chosenTranscribeFormat);
    $("transcribe-format").parentElement.hidden = false;
  }
  const transcriptionAction = $("transcribe-action");
  const transcriptionDelivery = $("transcription-delivery");
  const formatLabel = $("transcribe-format") ? $("transcribe-format").parentElement.querySelector("span") : null;
  if (formatLabel) formatLabel.textContent = noTranscriptionNeeded ? "Download as" : "Transcribe to";
  if (transcriptionAction) transcriptionAction.hidden = false;
  if (transcriptionDelivery) transcriptionDelivery.hidden = noTranscriptionNeeded;
  if (isHandwritingDiagnostic) {
    if ($("source-view-language")) $("source-view-language").parentElement.hidden = true;
    if ($("transcribe-format")) $("transcribe-format").parentElement.hidden = true;
    if (transcriptionDelivery) transcriptionDelivery.hidden = true;
  }
  const sourceStatus = $("source-status");
  const sourceStatusText = sourceStatus.textContent, sourceStatusClass = sourceStatus.className;
  const updateTranscriptionOffer = () => {
    const format = $("transcribe-format")?.value || chosenTranscribeFormat;
    updateTranscriptionReduction();
    sourceStatus.textContent = sourceStatusText;
    sourceStatus.className = sourceStatusClass;
    if (!transcriptionAction) return;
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
    transcriptionAction.textContent = isHandwritingDiagnostic
      ? (document.documentElement.lang?.toLowerCase().startsWith("fr") ? "Télécharger" : "Download")
      : `Download for ${price(words, kind, "transcribe")}`;
    transcriptionAction.href = isHandwritingDiagnostic
      ? "/pricing.html"
      : `/pricing.html?service=transcription&format=${encodeURIComponent(format)}`;
    transcriptionAction.hidden = false;
  };
  if ($("transcribe-format")) $("transcribe-format").onchange = updateTranscriptionOffer;
  updateTranscriptionOffer();
  if ($("transcription-delivery")) $("transcription-delivery").textContent = `Delivery: ${deliveryDate(words)}`;
  const rawSourceCode = documentInfo.source_language_code || Object.entries(LANGUAGE_CODES).find(([name]) => name.toLowerCase() === language.toLowerCase())?.[1] || language;
  const sourceCode = ({ french: "fr", english: "en", chinese: "zh", "chinese (simplified)": "zh" })[String(rawSourceCode).toLowerCase()] || String(rawSourceCode).split("-")[0].toLowerCase();
  const defaultTarget = sourceCode === "en" ? "French" : "English";
  const availableLanguages = TOP_30_LANGUAGES
    .filter(([code, name]) => code !== sourceCode && name.toLowerCase() !== language.toLowerCase())
    .map(([, name]) => name);
  const rankLanguage = (item) => { const k = POPULAR_TARGET_LANGUAGES.indexOf(item); return k === -1 ? POPULAR_TARGET_LANGUAGES.length : k; };
  // Original language first (back to plain transcription), then the targets, most popular first.
  const viewLanguages = [language, ...availableLanguages.slice().sort((x, y) => rankLanguage(x) - rankLanguage(y))];
  const earlySelectedLanguage = progressRendered ? ($("source-view-language")?.value || "") : "";
  const targetLanguage = isHandwritingDiagnostic
    ? translation.target_language_name || languageLabel(translation.target_language)
    : "";
  const hasEarlyTargetSelection = isHandwritingDiagnostic
    ? Boolean(targetLanguage)
    : Boolean(earlySelectedLanguage) && earlySelectedLanguage !== language;
  if (pendingOperation && pendingOperation.previousLanguage === "") {
    pendingOperation.previousLanguage = language;
  }
  fillSelect($("target-language"), viewLanguages, isHandwritingDiagnostic
    ? targetLanguage
    : hasEarlyTargetSelection ? earlySelectedLanguage : defaultTarget);
  $("target-language").disabled = false;
  if ($("source-view-language")) fillSelect($("source-view-language"), viewLanguages, isHandwritingDiagnostic
    ? targetLanguage
    : hasEarlyTargetSelection ? earlySelectedLanguage : language);
  if ($("source-view-language")) $("source-view-language").parentElement.hidden = false;
  $("target-language").parentElement.hidden = false;
  const chosenTranslationFormat = (progressRendered && $("translation-format")?.value) || "PDF";
  if ($("translation-format")) fillSelect($("translation-format"), FORMATS, chosenTranslationFormat);
  if ($("translation-format")) $("translation-format").parentElement.hidden = false;
  const translationStatus = $("translation-status");
  const translationStatusText = translationStatus.textContent, translationStatusClass = translationStatus.className;
  const updateTranslationOffer = (event) => {
    const selected = $("target-language").value;
    const selectedCode = languageCode(selected);
    if ($("source-view-language")) $("source-view-language").value = selected;
    if ($("work").classList.contains("single-document-preview")) {
      const original = selected === language;
      $("source-panel").hidden = !original;        // original language = the transcription view
      $("translation-panel").hidden = original;
      if (original) return;
    }
    const languageNotice = AVAILABLE_TARGET_LANGUAGES.has(selected) ? null : targetLanguageNotice(selected);
    const formatName = $("translation-format")?.value || chosenTranslationFormat;
    const formatNotice = AVAILABLE_FORMATS.has(formatName) ? null : outputFormatNotice(formatName);
    // Show the message of the control that was just changed, else the other pending one.
    const notice = event?.target?.id === "translation-format"
      ? (formatNotice || languageNotice) : (languageNotice || formatNotice);
    const translationAction = $("translate-action");
    const translationDelivery = $("translation-delivery");
    const pricingUrl = `/pricing.html?language=${encodeURIComponent(LANGUAGE_CODES[selected] || selected)}&format=${encodeURIComponent(formatName)}`;
    const setPaidOffer = () => {
      translationAction.textContent = isHandwritingDiagnostic
        ? `${document.documentElement.lang?.toLowerCase().startsWith("fr") ? "Télécharger pour" : "Download for"} ${selected} · ${price(words, kind, "translate")}`
        : `Download for ${price(words, kind, "translate")}`;
      translationAction.href = pricingUrl;
      if (translationDelivery) translationDelivery.hidden = false;
    };
    if (notice) {
      translationStatus.textContent = notice;
      translationStatus.className = "result-heading warn";
      setPaidOffer();
      const fallbackMetrics = [el("div", { title: "words" }, el("strong", {}, `${words}w`))];
      if (uploadedBytes > 0) fallbackMetrics.push(sizeReductionMetric(0, "Uploaded file size."));
      $("translation-stats").replaceChildren(...fallbackMetrics);
      $("translation-stats").hidden = false;
      if (translationDelivery) translationDelivery.textContent = `${isHandwritingDiagnostic ? "Ready" : "Delivery"}: ${deliveryDate(words)}`;
      return;
    }
    translationStatus.textContent = translationStatusText;
    translationStatus.className = translationStatusClass;
    const matchesSelectedLanguage = (item) =>
      item && (item.target_language === selected || item.target_language_code === selectedCode || item.target_language_name === selected);
    const selectedTranslation = (result.translations || []).find(matchesSelectedLanguage) ||
      (matchesSelectedLanguage(translation) ? translation : null);
    const freeDownloadUrl = selectedTranslation?.status === "ready"
      && selectedTranslation.preview_has_blurred_words === false
      && formatName === "PDF"
      ? selectedTranslation.document?.url
      : null;
    if (freeDownloadUrl) {
      translationAction.textContent = "Download";
      translationAction.href = freeDownloadUrl;
      if (translationDelivery) translationDelivery.hidden = true;
    } else {
      setPaidOffer();
    }
    const countValue = selectedTranslation?.estimated_word_count ??
      (matchesSelectedLanguage(translation) ? translation.estimated_word_count : null);
    const count = countValue !== null && countValue !== undefined && countValue !== "" &&
      Number.isFinite(Number(countValue))
      ? Number(countValue)
      : null;
    const countUnit = selectedTranslation?.word_count_unit || "words";
    const translationReductionValue = selectedTranslation?.reduction_percent !== undefined
      ? selectedTranslation.reduction_percent
      : matchesSelectedLanguage(translation) ? translation.reduction_percent : null;
    const translationReduction = finitePercent(translationReductionValue);
    const translationMetrics = [
      el("div", { title: count !== null ? `estimated translated ${countUnit}` : "source words" },
        el("strong", {}, count !== null ? `~${count}${countUnit === "characters" ? " chars" : "w"}` : `${words}w`),
        el("span", {}, count !== null ? `translated ${countUnit}` : "source words")),
    ];
    if (uploadedBytes > 0) {
      translationMetrics.push(sizeReductionMetric(translationReduction ?? 0, "File size."));
    }
    $("translation-stats").replaceChildren(...translationMetrics);
    $("translation-stats").hidden = false;
    if (translationDelivery) translationDelivery.textContent = `${isHandwritingDiagnostic
      ? document.documentElement.lang?.toLowerCase().startsWith("fr") ? "Prêt" : "Ready"
      : "Delivery"}: ${deliveryDate(words)}`;
  };
  let currentLanguage = hasEarlyTargetSelection ? earlySelectedLanguage : language;
  restoreLanguageView = (lang) => {
    currentLanguage = lang;
    $("target-language").value = lang;
    if ($("source-view-language")) $("source-view-language").value = lang;
    updateTranslationOffer();
  };
  const handleLanguageChange = (newLang, selectedCodeOverride = "") => {
    const prevTools = pendingOperation ? pendingOperation.previousTools : new Set(activeTools);
    const prevLanguage = pendingOperation ? pendingOperation.previousLanguage : currentLanguage;
    $("target-language").value = newLang;
    if ($("source-view-language")) $("source-view-language").value = newLang;
    currentLanguage = newLang;
    const targetCode = selectedCodeOverride || languageCode(newLang);
    const sourceCodeForSelection = languageCode(language);
    if (targetCode === sourceCodeForSelection) {
      diagnosticTranslationController?.abort();
      diagnosticTranslationController = null;
      clearPendingState();
      $("target-language").disabled = false;
      comparisonView = "original";
      comparisonViewChosen = true;
      if ($("source-panel")) $("source-panel").hidden = false;
      if ($("translation-panel")) $("translation-panel").hidden = true;
      if ($("source-status")) {
        $("source-status").textContent = `${languageLabel(language)} · ${document.documentElement.lang?.toLowerCase().startsWith("fr") ? "document source" : "source document"}`;
        $("source-status").hidden = false;
      }
      showComparisonView("original", false);
      return;
    }
    updateTranslationOffer();
    if (!isHandwritingDiagnostic || !result.fastDiagnostic?.job_id || !AVAILABLE_TARGET_LANGUAGES.has(languageLabel(newLang))) return;

    diagnosticTranslationController?.abort();
    const controller = new AbortController();
    diagnosticTranslationController = controller;
    const generation = processingGeneration;
    $("target-language").disabled = true;
    if (isHandwritingDiagnostic) {
      $("source-panel").hidden = false;
      $("translation-panel").hidden = false;
    }
    showPendingState(`Translating to ${languageLabel(newLang)}…`, prevTools, prevLanguage, true);
    void (async () => {
      try {
        const cached = (result.fastDiagnostic.translations || []).some((item) =>
          String(item.language_code || "").toLowerCase() === targetCode);
        const diagnostic = cached
          ? result.fastDiagnostic
          : await translateExistingDiagnostic(result.fastDiagnostic.job_id, diagnosticApiBase(), targetCode, controller.signal, generation);
        if (controller.signal.aborted || generation !== processingGeneration) return;
        const normalized = normalizeDiagnostic(diagnostic, diagnosticApiBase(), targetCode);
        comparisonResult = normalized;
        comparisonView = "translated";
        comparisonViewChosen = true;
        clearPendingState();
        diagnosticTranslationController = null;
        $("target-language").disabled = false;
        render(normalized);
      } catch (error) {
        if (controller.signal.aborted || error?.name === "AbortError" || generation !== processingGeneration) return;
        clearPendingState();
        diagnosticTranslationController = null;
        $("target-language").disabled = false;
        $("translation-status").textContent = error.message || "Translation failed.";
        $("translation-status").className = "result-heading warn";
        $("translation-status").hidden = false;
      }
    })();
  };
  window.changeDiagnosticTarget = (code, name) => handleLanguageChange(name || languageLabel(code), code);
  if ($("source-view-language")) $("source-view-language").onchange = () => handleLanguageChange($("source-view-language").value);
  $("target-language").onchange = () => handleLanguageChange($("target-language").value);
  if ($("translation-format")) $("translation-format").onchange = updateTranslationOffer;
  $("translate-action").hidden = false;
  $("translate-action").setAttribute("aria-disabled", "false");
  if ($("translation-delivery")) $("translation-delivery").hidden = false;
  updateTranslationOffer();

  if (!pendingOperation) {
    $("translation-visual").replaceWith(makeVisualFrame(result));
  }
  $("upload-panel").hidden = true;
  if (isHandwritingDiagnostic) {
    $("work").classList.remove("single-document-preview");
    $("source-panel").hidden = false;
    $("translation-panel").hidden = false;
    showComparisonView(comparisonView, false);
  } else if (!hasEarlyTargetSelection) {
    showPreview();
  }
}

const drop = $("drop"), input = $("file");
void refreshDiagnosticHealth();
document.querySelectorAll("[data-preview-view]").forEach((button) => {
  button.onclick = () => showComparisonView(button.dataset.previewView);
});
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
$("preview-compare")?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-preview-view]");
  if (button && !button.disabled) showComparisonView(button.dataset.previewView);
});
$("translate-action")?.addEventListener("click", (event) => {
  if ($("translate-action").getAttribute("aria-disabled") === "true") event.preventDefault();
});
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
if (zoomDialog && zoomContent && zoomPrev && zoomNext && zoomPageCount) {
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
}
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

document.querySelectorAll('[data-tool="compile"]').forEach((btn) => {
  btn.addEventListener("click", async () => {
    const statusEl = $("source-status");
    const visualEl = $("source-visual");
    if (!statusEl) return;
    btn.disabled = true;
    btn.setAttribute("aria-pressed", "true");
    const prevText = statusEl.textContent;
    const stages = ["Cleaning...", "Compiling...", "Compressing..."];
    for (const stage of stages) {
      statusEl.textContent = stage;
      await new Promise((r) => setTimeout(r, 450));
    }
    statusEl.textContent = prevText;
    if (visualEl) visualEl.hidden = false;
    const gtBar = $("gt-bar");
    if (gtBar) {
      gtBar.hidden = false;
      const gtDownload = $("gt-download");
      const transcribeAction = $("transcribe-action");
      if (gtDownload && transcribeAction) {
        gtDownload.href = transcribeAction.href;
        gtDownload.setAttribute("download", transcribeAction.getAttribute("download") || "compiled.pdf");
      }
    }
    const compiledStatsEl = $("gt-compiled-stats");
    if (compiledStatsEl && compiledStatsEl.dataset.pendingText) {
      compiledStatsEl.textContent = compiledStatsEl.dataset.pendingText;
      compiledStatsEl.hidden = false;
    }
    btn.disabled = true;
    btn.setAttribute("aria-pressed", "true");
  });
});

const gtShowOriginal = $("gt-show-original");
if (gtShowOriginal) {
  gtShowOriginal.addEventListener("change", () => {
    const label = gtShowOriginal.closest("label");
    const active = gtShowOriginal.checked;
    if (label) label.classList.toggle("is-active", active);
    if ($("translation-panel")) $("translation-panel").hidden = true;
    const sourceVisual = $("source-visual");
    if (!sourceVisual) return;
    if ($("work").classList.contains("handwriting-preview")) {
      const translated = comparisonView === "translated" && comparisonResult?.translation?.preview?.target_text_url;
      showHandwritingImage(translated || window.__dcCompiledUrl, translated ? "Translated document" : "Re-inked source document");
      return;
    }
    if (active) {
      if (!sourceVisual.dataset.singleHtml) {
        sourceVisual.dataset.singleHtml = sourceVisual.innerHTML;
      }
      sourceVisual.classList.add("gt-compare-grid");
      const origUrl = window.__dcOriginalUrl || (sourceVisual.querySelector("img") && sourceVisual.querySelector("img").src) || "";
      const rightHtml = sourceVisual.dataset.singleHtml;
      sourceVisual.innerHTML = "";
      const leftPane = document.createElement("div");
      leftPane.className = "gt-compare-pane";
      if (origUrl) {
        const img = document.createElement("img");
        img.src = origUrl;
        img.alt = "Original document";
        leftPane.appendChild(img);
      }
      const rightPane = document.createElement("div");
      rightPane.className = "gt-compare-pane";
      rightPane.innerHTML = rightHtml;
      sourceVisual.append(leftPane, rightPane);
    } else {
      sourceVisual.classList.remove("gt-compare-grid");
      if (sourceVisual.dataset.singleHtml) {
        sourceVisual.innerHTML = sourceVisual.dataset.singleHtml;
      }
    }
    if (typeof window.renderUncertainReticles === "function") window.renderUncertainReticles();
  });
}

const gtCopy = $("gt-copy");
if (gtCopy) {
  gtCopy.addEventListener("click", async () => {
    const text = window.__dcDisplayedText || "";
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch (error) {
      const field = document.createElement("textarea");
      field.value = text;
      field.style.position = "fixed";
      field.style.opacity = "0";
      document.body.append(field);
      field.select();
      const copied = document.execCommand("copy");
      field.remove();
      if (!copied) console.error("Could not copy the displayed text", error);
    }
  });
}

const gtDownload = $("gt-download");
if (gtDownload) {
  gtDownload.addEventListener("click", async (event) => {
    event.preventDefault();
    const href = gtDownload.href;
    const filename = gtDownload.download;
    try {
      const response = await fetch(href);
      if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (error) {
      $("source-status").textContent = error.message || "Download failed.";
      $("source-status").hidden = false;
    }
  });
}

const gtClose = $("gt-close");
if (gtClose) {
  gtClose.addEventListener("click", () => {
    processingGeneration += 1;
    window.__dcInitialJobId = "";
    window.__dcInitialDetectedCode = "";
    window.__dcInitialDiagnostic = null;
    window.__dcSelectedSourceLang = "auto";
    if ($("work")) $("work").hidden = true;
    if ($("upload-panel")) $("upload-panel").hidden = false;
    const drop = $("drop");
    if (drop) {
      drop.classList.remove("processing-drop");
      const strong = drop.querySelector("strong");
      if (strong) strong.textContent = "Drop a file";
      const span = drop.querySelector("span");
      if (span) {
        span.textContent = "or click to upload";
        span.hidden = false;
      }
    }
    if ($("drop-paste-hint")) $("drop-paste-hint").hidden = false;
    if ($("analyze-bar")) $("analyze-bar").hidden = true;
    if ($("gt-show-original")) {
      $("gt-show-original").checked = false;
      const lbl = $("gt-show-original").closest("label");
      if (lbl) lbl.classList.remove("is-active");
    }
    const sv = $("source-visual");
    if (sv) {
      sv.classList.remove("gt-compare-grid");
      delete sv.dataset.singleHtml;
    }
    if ($("file")) $("file").value = "";
  });
}

document.addEventListener("paste", (event) => {
  const uploadPanel = $("upload-panel");
  if (!uploadPanel || uploadPanel.hidden) return;
  const dt = event.clipboardData;
  if (!dt) return;
  let file = dt.files && dt.files[0];
  if (!file && dt.items) {
    for (const item of dt.items) {
      if (item.kind === "file") {
        file = item.getAsFile();
        if (file) break;
      }
    }
  }
  if (file) {
    event.preventDefault();
    process(file);
  }
});

window.renderUncertainReticles = function renderUncertainReticles() {
  const visual = $("source-visual");
  if (!visual) return;
  visual.querySelectorAll(".gt-reticle").forEach((el) => el.remove());
  if (comparisonView === "translated") return;
  const passages = window.__dcUncertainPassages;
  if (!Array.isArray(passages) || passages.length === 0) return;
  const images = visual.querySelectorAll("img");
  // In Show original mode the original is the first pane and the re-inked
  // target is the second. Uncertainty is attached to the recognised/re-inked
  // text, never to the untouched source raster.
  const img = visual.classList.contains("gt-compare-grid")
    ? images[images.length - 1]
    : images[0];
  if (!img) return;
  const place = () => {
    visual.querySelectorAll(".gt-reticle").forEach((el) => el.remove());
    const imgRect = img.getBoundingClientRect();
    const visRect = visual.getBoundingClientRect();
    if (imgRect.width <= 0 || imgRect.height <= 0) return;
    for (const p of passages) {
      const r = document.createElement("div");
      const wordIndex = (window.__dcWordBoxes || []).findIndex((box) =>
        ["x", "y", "width", "height"].every((key) => Number(box[key]) === Number(p[key])));
      r.className = "gt-reticle";
      r.tabIndex = 0;
      r.setAttribute("role", "button");
      r.setAttribute("aria-label", `Review recognized word ${p.text || ""}`);
      r.style.left = `${imgRect.left - visRect.left + p.x * imgRect.width}px`;
      r.style.top = `${imgRect.top - visRect.top + p.y * imgRect.height}px`;
      r.style.width = `${Math.max(10, p.width * imgRect.width)}px`;
      r.style.height = `${Math.max(10, p.height * imgRect.height)}px`;
      const noteText = p.reason ? `${p.text ? `"${p.text}" — ` : ""}${p.reason}` : (p.text || "Uncertain passage");
      r.innerHTML = `
        <span class="gt-reticle-corner gt-reticle-tl"></span>
        <span class="gt-reticle-corner gt-reticle-tr"></span>
        <span class="gt-reticle-corner gt-reticle-bl"></span>
        <span class="gt-reticle-corner gt-reticle-br"></span>
        <div class="gt-sticky-note"></div>
      `;
      const note = r.querySelector(".gt-sticky-note");
      note.textContent = noteText;
      const openCorrection = (event) => {
        event.stopPropagation();
        visual.querySelectorAll(".gt-correction-popover").forEach((item) => item.remove());
        const popover = document.createElement("div");
        popover.className = "gt-correction-popover";
        popover.addEventListener("click", (inner) => inner.stopPropagation());
        const suggestions = Array.isArray(p.suggestions) ? p.suggestions : [];
        if (suggestions.length) {
          const label = document.createElement("div");
          label.className = "gt-correction-label";
          label.textContent = document.documentElement.lang?.startsWith("fr") ? "Suggestions" : "Suggestions";
          popover.append(label);
          for (const suggestion of suggestions) {
            const option = document.createElement("button");
            option.type = "button";
            option.className = "gt-correction-option";
            option.textContent = suggestion;
            option.addEventListener("click", () => submitWordCorrection(wordIndex, suggestion, popover));
            popover.append(option);
          }
        }
        const form = document.createElement("form");
        form.className = "gt-correction-form";
        const input = document.createElement("input");
        input.type = "text";
        input.value = p.text || "";
        input.setAttribute("aria-label", document.documentElement.lang?.startsWith("fr") ? "Correction du mot" : "Correct the word");
        input.autocomplete = "off";
        const submit = document.createElement("button");
        submit.type = "submit";
        submit.textContent = document.documentElement.lang?.startsWith("fr") ? "Corriger" : "Apply";
        form.append(input, submit);
        form.addEventListener("submit", (submitEvent) => {
          submitEvent.preventDefault();
          submitWordCorrection(wordIndex, input.value, popover);
        });
        popover.addEventListener("keydown", (event) => {
          if (event.key !== "Escape") event.stopPropagation();
        });
        popover.addEventListener("click", (event) => event.stopPropagation());
        popover.append(form);
        r.classList.add("is-editing");
        r.append(popover);
        input.focus();
        input.select();
      };
      r.addEventListener("click", openCorrection);
      r.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openCorrection(event); }
      });
      if (window.__dcEditedWordIndexes && window.__dcEditedWordIndexes.has(wordIndex)) {
        r.classList.add("was-edited");
      }
      visual.appendChild(r);
    }
    const uncertainIndexes = new Set((window.__dcUncertainPassages || []).map((p) =>
      (window.__dcWordBoxes || []).findIndex((box) =>
        ["x", "y", "width", "height"].every((key) => Number(box[key]) === Number(p[key])))));
    (window.__dcWordBoxes || []).forEach((word, wordIndex) => {
      if (uncertainIndexes.has(wordIndex)) return;
      const target = document.createElement("div");
      target.className = "gt-word-edit-target";
      target.style.left = `${imgRect.left - visRect.left + word.x * imgRect.width}px`;
      target.style.top = `${imgRect.top - visRect.top + word.y * imgRect.height}px`;
      target.style.width = `${Math.max(10, word.width * imgRect.width)}px`;
      target.style.height = `${Math.max(10, word.height * imgRect.height)}px`;
      target.setAttribute("aria-label", `Click to edit ${word.text || "word"}`);
      target.tabIndex = 0;
      target.setAttribute("role", "button");
      let stickerTimer;
      target.addEventListener("mouseenter", () => {
        stickerTimer = setTimeout(() => target.classList.add("show-edit-sticker"), 1000);
      });
      target.addEventListener("mouseleave", () => {
        clearTimeout(stickerTimer);
        target.classList.remove("show-edit-sticker");
      });
      target.addEventListener("click", (event) => {
        event.stopPropagation();
        openWordCorrectionEditor(wordIndex, word, target, visual);
      });
      target.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          openWordCorrectionEditor(wordIndex, word, target, visual);
        }
      });
      visual.appendChild(target);
    });
  };
  if (img.complete) {
    place();
  } else {
    img.addEventListener("load", place, { once: true });
  }
};
function openWordCorrectionEditor(wordIndex, word, anchor, visual) {
  visual.querySelectorAll(".gt-correction-popover").forEach((item) => item.remove());
  const popover = document.createElement("div");
  popover.className = "gt-correction-popover";
  popover.addEventListener("click", (event) => event.stopPropagation());
  const form = document.createElement("form");
  form.className = "gt-correction-form";
  const input = document.createElement("input");
  input.type = "text";
  input.value = word.text || "";
  input.setAttribute("aria-label", "Correct the word");
  input.autocomplete = "off";
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submitWordCorrection(wordIndex, input.value, popover);
    }
  });
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.textContent = "Apply";
  form.append(input, submit);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submitWordCorrection(wordIndex, input.value, popover);
  });
  popover.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") event.stopPropagation();
  });
  popover.addEventListener("click", (event) => event.stopPropagation());
  popover.append(form);
  anchor.classList.add("is-editing");
  anchor.append(popover);
  input.focus();
  input.select();
}
async function submitWordCorrection(wordIndex, replacement, popover) {
  const isFrench = document.documentElement.lang?.startsWith("fr");
  if (!Number.isInteger(wordIndex) || wordIndex < 0 || !replacement.trim()) return;
  const anchor = popover.parentElement;
  if (anchor) {
    anchor.classList.remove("is-editing");
    anchor.classList.add("just-edited");
    if (anchor.classList.contains("gt-reticle")) {
      anchor.classList.add("was-edited");
      window.__dcEditedWordIndexes = window.__dcEditedWordIndexes || new Set();
      window.__dcEditedWordIndexes.add(wordIndex);
    } else {
      setTimeout(() => anchor.classList.remove("just-edited"), 1200);
    }
  }
  const form = new FormData();
  form.append("word_index", String(wordIndex));
  form.append("text", replacement.trim());
  const buttons = popover.querySelectorAll("button");
  buttons.forEach((button) => { button.disabled = true; });
  try {
    const response = await fetch(`${window.__dcDiagnosticApi}/v1/diagnostics/${encodeURIComponent(window.__dcDiagnosticJobId)}/correct-word`, { method: "POST", body: form });
    if (!response.ok) throw new Error("Correction failed");
    const result = await response.json();
    popover.remove();
    if (typeof result.parsed_text === "string") window.__dcParsedText = result.parsed_text;
    if (!window.__dcDisplayedTarget) window.__dcDisplayedText = window.__dcParsedText;
    window.__dcCompiledUrl = artifactUrl(window.__dcDiagnosticApi, result.preview_png_url) || window.__dcCompiledUrl;
    if (comparisonResult?.fastDiagnostic) {
      const diagnostic = comparisonResult.fastDiagnostic;
      diagnostic.preview = { ...diagnostic.preview, enhanced_png_url: result.preview_png_url };
      diagnostic.translations = [];
      if (diagnostic.document) diagnostic.document.parsed_text = result.parsed_text;
    }
    const boxes = window.__dcWordBoxes || [];
    const oldText = boxes[wordIndex]?.text;
    boxes[wordIndex] = { ...boxes[wordIndex], text: result.text };
    window.__dcUncertainPassages = (window.__dcUncertainPassages || []).map((passage) =>
      ["x", "y", "width", "height"].every((key) => Number(passage[key]) === Number(boxes[wordIndex][key]))
        ? { ...passage, text: result.text, corrected: true }
        : passage);
    const visual = $("source-visual");
    const images = visual?.querySelectorAll("img") || [];
    const image = visual?.classList.contains("gt-compare-grid") ? images[images.length - 1] : images[0];
    if (image) {
      image.src = artifactUrl(window.__dcDiagnosticApi, result.preview_png_url);
      image.alt = isFrench ? "Document corrigé" : "Corrected document";
      image.onload = () => window.renderUncertainReticles?.();
    }
    if ($("gt-summary")) {
      const count = Number(($("gt-summary").textContent.match(/(\d+) uncertain passage/) || [])[1]);
      if (count) $("gt-summary").textContent = $("gt-summary").textContent.replace(`${count} uncertain passage${count > 1 ? "s" : ""}`, `${count} uncertain passage${count > 1 ? "s" : ""}`);
    }
    window.dispatchEvent(new CustomEvent("dc-word-corrected", { detail: { wordIndex, oldText, text: result.text } }));
  } catch (error) {
    const message = document.createElement("div");
    message.className = "gt-correction-error";
    message.textContent = isFrench ? "Correction impossible. Réessayez." : "Could not apply correction. Please try again.";
    popover.append(message);
    buttons.forEach((button) => { button.disabled = false; });
  }
}
document.addEventListener("click", (event) => {
  if (event.target.closest?.(".gt-correction-popover, .gt-reticle")) return;
  document.querySelectorAll(".gt-correction-popover").forEach((panel) => panel.remove());
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  document.querySelectorAll(".gt-correction-popover").forEach((panel) => panel.remove());
});
window.addEventListener("resize", () => {
  if (typeof window.renderUncertainReticles === "function") window.renderUncertainReticles();
});

TOP_30_LANGUAGES = [
  ["ar", "Arabic"],
  ["bn", "Bengali"],
  ["zh", "Chinese (Simplified)"],
  ["zh-tw", "Chinese (Traditional)"],
  ["cs", "Czech"],
  ["da", "Danish"],
  ["nl", "Dutch"],
  ["en", "English"],
  ["fi", "Finnish"],
  ["fr", "French"],
  ["de", "German"],
  ["el", "Greek"],
  ["he", "Hebrew"],
  ["hi", "Hindi"],
  ["hu", "Hungarian"],
  ["id", "Indonesian"],
  ["it", "Italian"],
  ["ja", "Japanese"],
  ["ko", "Korean"],
  ["ms", "Malay"],
  ["no", "Norwegian"],
  ["pl", "Polish"],
  ["pt", "Portuguese"],
  ["ro", "Romanian"],
  ["ru", "Russian"],
  ["es", "Spanish"],
  ["sv", "Swedish"],
  ["th", "Thai"],
  ["tr", "Turkish"],
  ["uk", "Ukrainian"],
];
TOP_30_LANGUAGES.forEach(([, name]) => AVAILABLE_TARGET_LANGUAGES.add(name));

function bindLanguagePicker(pickerId, items, initialCode, onSelect) {
  const picker = $(pickerId);
  if (!picker) return;
  const btn = picker.querySelector(".gt-lang-btn");
  const btnText = picker.querySelector(".gt-lang-btn-text");
  const menu = picker.querySelector(".gt-lang-menu");
  const search = picker.querySelector(".gt-lang-search");
  const list = picker.querySelector(".gt-lang-list");
  if (!btn || !btnText || !menu || !search || !list) return;

  let selectedCode = initialCode || items[0]?.[0] || "";
  const initialItem = items.find(([c]) => c === selectedCode) || items[0];
  if (initialItem) btnText.textContent = initialItem[1];

  function renderList(filter) {
    const q = (filter || "").trim().toLowerCase();
    const filtered = q ? items.filter(([, name]) => name.toLowerCase().includes(q)) : items;
    list.replaceChildren(
      ...filtered.map(([code, name]) => {
        const li = document.createElement("li");
        li.className = "gt-lang-option";
        li.role = "option";
        li.textContent = name;
        li.dataset.code = code;
        li.setAttribute("aria-selected", String(code === selectedCode));
        li.addEventListener("click", () => {
          selectedCode = code;
          btnText.textContent = name;
          menu.hidden = true;
          btn.setAttribute("aria-expanded", "false");
          onSelect?.(code, name);
        });
        return li;
      })
    );
  }

  btn.onclick = (e) => {
    e.stopPropagation();
    const opening = menu.hidden;
    document.querySelectorAll(".gt-lang-menu").forEach((m) => { m.hidden = true; });
    document.querySelectorAll(".gt-lang-btn").forEach((b) => b.setAttribute("aria-expanded", "false"));
    if (opening) {
      search.value = "";
      renderList("");
      menu.hidden = false;
      btn.setAttribute("aria-expanded", "true");
      search.focus();
    }
  };
  search.oninput = () => renderList(search.value);
  search.onclick = (e) => e.stopPropagation();
}

window.setupGtLanguagePickers = function setupGtLanguagePickers(detectedCode, selectedTargetCode = "", selectedSourceCode = "auto") {
  const code = (detectedCode || "").toLowerCase();
  const primaryCode = window.__dcInitialDetectedCode || code;
  const primaryItem = TOP_30_LANGUAGES.find(([c]) => c === primaryCode);
  const autoLabel = primaryItem ? `Detected Language (${primaryItem[1]})` : "Detected Language";
  const srcSelected = selectedSourceCode || "auto";
  window.__dcSelectedSourceLang = srcSelected;
  const sourceItems = [
    ["auto", autoLabel],
    ...TOP_30_LANGUAGES.filter(([c]) => c !== primaryCode),
  ];
  bindLanguagePicker("gt-source-picker", sourceItems, srcSelected, (newCode) => {
    window.__dcSelectedSourceLang = newCode;
    const jobId = window.__dcCurrentJobId;
    const api = window.__dcCurrentApi;
    if (!jobId || !api) return;
    if (newCode === "auto" && window.__dcInitialJobId === jobId && window.__dcInitialDiagnostic) {
      const initial = window.__dcInitialDiagnostic;
      const pCode = window.__dcInitialDetectedCode || initial.document_info?.source_language_code || code;
      renderProgressivePreview(initial, api, processingGeneration, "", jobId);
      window.setupGtLanguagePickers(pCode, pCode, "auto");
      return;
    }
    window.__dcUncertainPassages = [];
    const sv = $("source-visual");
    if (sv) sv.querySelectorAll(".gt-reticle").forEach((el) => el.remove());
    const uncertainEl = document.querySelector("#gt-summary .gt-uncertain-count");
    if (uncertainEl) uncertainEl.remove();
  });
  const targets = TOP_30_LANGUAGES;
  const initialTarget = targets.some(([targetCode]) => targetCode === selectedTargetCode)
    ? selectedTargetCode
    : targets.some(([targetCode]) => targetCode === code) ? code : "pl";
  bindLanguagePicker("gt-target-picker", targets, initialTarget, (targetCode, name) => {
    if (typeof window.changeDiagnosticTarget === "function") {
      window.changeDiagnosticTarget(targetCode, name);
      return;
    }
    if (targetCode === code) return; // the preview already shows the source while awaiting its first target
    // The top picker is also used while the first diagnostic is rendering. If the
    // result already exists, changing the hidden select alone won't start a job;
    // render() installs this callback to translate the existing diagnostic.
    const select = $("target-language");
    if (!select) return;
    let option = [...select.options].find((item) => item.value === targetCode || item.textContent === name);
    if (!option) {
      option = el("option", { value: targetCode }, name);
      select.append(option);
    }
    select.value = option.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

document.addEventListener("click", () => {
  document.querySelectorAll(".gt-lang-menu").forEach((m) => { m.hidden = true; });
  document.querySelectorAll(".gt-lang-btn").forEach((b) => b.setAttribute("aria-expanded", "false"));
});

window.setupGtLanguagePickers("");

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    document.querySelectorAll(".gt-correction-popover").forEach((pop) => {
      const anchor = pop.parentElement;
      if (anchor) anchor.classList.remove("is-editing");
      pop.remove();
    });
  }
});
