ObjC.import("Foundation");

const app = ObjC.unwrap($.NSString.stringWithContentsOfFileEncodingError("app.js", $.NSUTF8StringEncoding, null));

function loadAppFunction(name) {
  const pattern = new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, "m");
  const match = app.match(pattern);
  if (!match) throw new Error(`Could not find ${name} in app.js`);
  return new Function(`${match[0]}; return ${name};`)();
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertIncludes(value, fragment, message) {
  assert(String(value).includes(fragment), message);
}

const healthMessage = loadAppFunction("diagnosticHealthMessage");
const canStartPreview = loadAppFunction("canStartProgressiveHandwriting");
const fallbackNotice = loadAppFunction("diagnosticFallbackNotice");
const reviewNotice = loadAppFunction("diagnosticReviewNotice");

const missingWeights = {
  status: "degraded",
  capabilities: {
    handwriting_classifier: {
      classifier_weights_available: false,
      deployment_error: "classifier_missing",
      classifier_error: "weights unavailable",
      ready: false,
    },
    handwriting_arbiter: {
      configured: true,
      model: "Qwen",
    },
  },
};
assertIncludes(healthMessage(missingWeights), "degraded", "Missing classifier weights must mark handwriting processing as degraded.");
assert(!healthMessage(missingWeights).includes("VLM"), "Health notices must not expose internal implementation details.");
assertIncludes(healthMessage(missingWeights, true), "dégradé", "The degraded state must be localized.");
const noArbiterHealth = healthMessage({
  status: "degraded",
  capabilities: {
    handwriting_classifier: { classifier_weights_available: false, deployment_error: "classifier_missing" },
    handwriting_arbiter: { configured: false },
  },
});
assertIncludes(noArbiterHealth, "manual review", "When no automatic classifier fallback is configured, the health notice should set review expectations.");
assert(!noArbiterHealth.includes("ONNX") && !noArbiterHealth.includes("legacy"), "Health notices must not expose implementation details.");
assert(healthMessage({
  status: "ready",
  capabilities: { handwriting_classifier: { classifier_weights_available: true, ready: true } },
}) === "", "A ready classifier should not show a degraded health warning.");
assertIncludes(healthMessage({
  status: "degraded",
  capabilities: { handwriting_classifier: { classifier_weights_available: true, ready: false } },
}), "degraded", "A degraded analysis service must show a health warning.");

assert(canStartPreview({
  status: "awaiting_target",
  document: {
    scan_type: "handwritten",
    classification_route: "vlm_arbiter",
    uncertain_reason: "classifier_missing",
    needs_review: true,
  },
}), "Handwriting classified by VLM after classifier_missing should allow progressive preview with review.");
assert(!canStartPreview({
  status: "awaiting_target",
  document: { scan_type: "handwritten", classification_route: "legacy" },
}), "The legacy route must not start progressive preview.");
assert(!canStartPreview({
  status: "awaiting_target",
  document: { scan_type: "uncertain", classification_route: "vlm_arbiter" },
}), "An uncertain result must not start handwritten preview.");

const fallback = fallbackNotice({
  document: {
    scan_type: "uncertain",
    classification_source: "vlm_arbiter",
    classification_route: "vlm_arbiter",
    uncertain_reason: "error",
    needs_review: true,
  },
  fallback: {
    pipeline: "core_upload",
    source: "legacy_fallback",
    message: "Classification could not be completed; review the legacy result.",
  },
}, false);
assertIncludes(fallback.text, "review the result manually", "Fallback review requirement must be visible.");
assertIncludes(fallback.text, "Automatic classification could not be completed", "The user-facing fallback notice must explain the failure.");
assert(fallback.fallback.source === "legacy_fallback", "The fallback source must remain available for status/audit.");
assert(fallback.uncertainReason === "error", "The fallback reason must remain available for status/audit.");
assert(fallback.scanType === "uncertain", "The fallback renderer must read scan_type from the document when absent in fallback.");
assert(fallback.classificationSource === "vlm_arbiter", "The classification source must be preserved from the document.");

const classifierMissingFallback = fallbackNotice({
  document: {
    scan_type: "printed",
    classification_source: "vlm_arbiter",
    classification_route: "vlm_arbiter",
    uncertain_reason: "classifier_missing",
    needs_review: true,
  },
  fallback: {
    pipeline: "core_upload",
    source: "vlm_arbiter",
    uncertain_reason: "classifier_missing",
    needs_review: true,
    message: "Classifier weights are unavailable; review the VLM classification.",
  },
}, false);
assertIncludes(classifierMissingFallback.text, "needs manual review", "classifier_missing should ask for review.");
assert(!classifierMissingFallback.text.includes("weights"), "UI fallback notices must not reveal model implementation details.");
assert(classifierMissingFallback.classificationSource === "vlm_arbiter", "VLM provenance remains available in the status data.");

const vlmReview = reviewNotice({
  scan_type: "handwritten",
  classification_source: "vlm_arbiter",
  classification_route: "vlm_arbiter",
  uncertain_reason: "classifier_missing",
  needs_review: true,
}, false);
assertIncludes(vlmReview, "manual review", "VLM classification requiring review must be explicit.");
assert(!vlmReview.includes("ONNX") && !vlmReview.includes("VLM"), "Classification notices must not expose internal implementation details.");
assert(vlmReview === "The classification needs manual review.", "classifier_missing should have concise non-technical review copy.");

const lowConfidenceReview = reviewNotice({
  classification_source: "classifier",
  uncertain_reason: "low_confidence",
  needs_review: true,
}, false);
assertIncludes(lowConfidenceReview, "uncertain", "Low confidence must remain distinct from classifier_missing.");
assert(!lowConfidenceReview.includes("ONNX") && !lowConfidenceReview.includes("VLM"), "Low-confidence notices must not expose implementation details.");

async function testHealthRequestMocks() {
  const sourcePattern = new RegExp(`^(?:async )?function refreshDiagnosticHealth\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, "m");
  const sourceMatch = app.match(sourcePattern);
  if (!sourceMatch) throw new Error("Could not find refreshDiagnosticHealth in app.js");
  const createRefresh = new Function(
    "$",
    "document",
    "fetch",
    "console",
    "diagnosticApiBase",
    "diagnosticHealthMessage",
    `${sourceMatch[0]}; return refreshDiagnosticHealth;`
  );
  const makeRefresh = (health, responseStatus, lang = "en") => {
    const banner = { textContent: "Checking…", hidden: false };
    const mockFetch = async (url, options) => {
      assert(url === "https://api.example.test/health", "Health check must use the configured API /health endpoint.");
      assert(options.cache === "no-store", "Health check should not use a cached status.");
      return {
        ok: responseStatus < 400,
        status: responseStatus,
        json: async () => health,
      };
    };
    return {
      banner,
      refresh: createRefresh(
        (id) => id === "diagnostic-health" ? banner : null,
        { documentElement: { lang } },
        mockFetch,
        { warn: () => {} },
        () => "https://api.example.test",
        healthMessage
      ),
    };
  };

  const degraded = makeRefresh(missingWeights, 503);
  await degraded.refresh();
  assert(degraded.banner.hidden === false, "A degraded health response must keep the warning visible even when HTTP is 503.");
  assertIncludes(degraded.banner.textContent, "degraded", "The health warning must identify degraded processing.");
  assert(!degraded.banner.textContent.includes("VLM"), "The health UI must not expose internal implementation details.");

  const healthy = makeRefresh({
    status: "ready",
    capabilities: { handwriting_classifier: { classifier_weights_available: true, ready: true } },
  }, 200);
  await healthy.refresh();
  assert(healthy.banner.hidden === true, "A healthy service should hide the warning.");
}

testHealthRequestMocks().then(
  () => console.log("Diagnostic health and fallback mock tests passed."),
  (error) => { throw error; }
);
undefined;
