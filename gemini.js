/*
 * TacticLab AI — Google Gemini video analysis module.
 * ----------------------------------------------------
 * Flow: private Supabase Storage object -> resumable upload to the Gemini
 * Files API -> wait until ACTIVE -> generateContent with a strict JSON
 * responseSchema -> normalized report. The uploaded Gemini file is DELETED
 * after use (best effort) so no copies accumulate in the AI account.
 *
 * All network/storage access is injectable (deps.fetchImpl, deps.supabase,
 * deps.sleepImpl) so the whole flow is unit-testable without a real key:
 * see test/gemini.test.js (npm test).
 *
 * Env (host settings ONLY — never frontend code, never chat):
 *   GEMINI_API_KEY            required (Google AI Studio)
 *   GEMINI_MODEL              optional, default gemini-2.5-flash
 *   GEMINI_MAX_VIDEO_MB       optional guardrail, default 512
 *   GEMINI_PROCESS_TIMEOUT_MS optional, default 600000 (10 min)
 */
"use strict";

const GEMINI_API = "https://generativelanguage.googleapis.com";
const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const DEFAULT_PROCESS_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_POLL_MS = 5000;

function geminiError(message, code) {
  const err = new Error(message);
  err.code = code || "gemini_failed";
  return err;
}
function sleepDefault(ms) { return new Promise(r => setTimeout(r, ms)); }
function resolveSleep(deps) { return (deps && deps.sleepImpl) || sleepDefault; }
function resolveFetch(deps) { return (deps && deps.fetchImpl) || fetch; }
function geminiKey(deps) {
  const key = (deps && deps.apiKey) || process.env.GEMINI_API_KEY;
  if (!key) throw geminiError("GEMINI_API_KEY is not configured on the server", "ai_not_configured");
  return key;
}
async function fetchWithTimeout(url, options, timeoutMs, deps) {
  const fetchImpl = resolveFetch(deps);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetchImpl(url, { ...(options || {}), signal: controller.signal }); }
  finally { clearTimeout(timer); }
}
function guessMimeFromPath(path) {
  const ext = String(path || "").split(".").pop().toLowerCase();
  return { mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska", m4v: "video/mp4", avi: "video/x-msvideo" }[ext] || "video/mp4";
}
function retryAfterMs(res, capMs) {
  const cap = capMs || 30000;
  try {
    const raw = res && res.headers && typeof res.headers.get === "function" ? res.headers.get("retry-after") : null;
    if (!raw) return null;
    const secs = parseInt(raw, 10);
    if (!Number.isNaN(secs)) return Math.min(cap, Math.max(0, secs * 1000));
    const date = Date.parse(raw);
    if (!Number.isNaN(date)) return Math.min(cap, Math.max(0, date - Date.now()));
  } catch (e) { /* fall through to default backoff */ }
  return null;
}

async function downloadVideoFromSupabase(videoPath, deps) {
  deps = deps || {};
  if (!deps.supabase) throw geminiError("Supabase storage client is not available", "storage_unavailable");
  const maxMb = deps.maxVideoMb != null ? deps.maxVideoMb : (parseInt(process.env.GEMINI_MAX_VIDEO_MB || "512", 10) || 512);
  const maxBytes = maxMb * 1024 * 1024;
  const { data, error } = await deps.supabase.storage.from("videos").download(videoPath);
  if (error || !data) throw geminiError("Could not download the uploaded video from storage", "storage_download_failed");
  if (data.size === 0) throw geminiError("The uploaded video file is empty", "empty_video");
  if (data.size > maxBytes) throw geminiError(`Video is larger than the ${maxMb} MB analysis limit — please upload a trimmed clip`, "video_too_large");
  const buffer = Buffer.from(await data.arrayBuffer());
  return { buffer, mimeType: data.type || guessMimeFromPath(videoPath), displayName: String(videoPath).split("/").pop() || "match-video" };
}

async function geminiUploadFile(buffer, mimeType, displayName, deps) {
  deps = deps || {};
  const key = geminiKey(deps);
  const startRes = await fetchWithTimeout(`${GEMINI_API}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      "x-goog-api-key": key,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(buffer.length),
      "X-Goog-Upload-Header-Content-Type": mimeType,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: displayName } }),
  }, 60000, deps);
  if (!startRes.ok) throw geminiError(`Gemini upload start failed (${startRes.status}): ${(await startRes.text()).slice(0, 300)}`, "gemini_upload_failed");
  const uploadUrl = startRes.headers.get("x-goog-upload-url");
  if (!uploadUrl) throw geminiError("Gemini upload start returned no upload URL", "gemini_upload_failed");

  const uploadTimeout = Math.min(600000, Math.max(120000, buffer.length / (1024 * 1024) * 4000));
  const upRes = await fetchWithTimeout(uploadUrl, {
    method: "PUT",
    headers: {
      "x-goog-api-key": key,
      "Content-Length": String(buffer.length),
      "Content-Type": mimeType,
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
    },
    body: buffer,
  }, uploadTimeout, deps);
  if (!upRes.ok) throw geminiError(`Gemini file upload failed (${upRes.status}): ${(await upRes.text()).slice(0, 300)}`, "gemini_upload_failed");
  const json = await upRes.json();
  if (!json.file || !json.file.name) throw geminiError("Gemini upload response contained no file", "gemini_upload_failed");
  return json.file;
}

async function geminiWaitActive(fileName, deps) {
  deps = deps || {};
  const key = geminiKey(deps);
  const sleep = resolveSleep(deps);
  const timeoutMs = deps.processTimeoutMs != null ? deps.processTimeoutMs : (parseInt(process.env.GEMINI_PROCESS_TIMEOUT_MS || "", 10) || DEFAULT_PROCESS_TIMEOUT_MS);
  const pollMs = deps.pollMs != null ? deps.pollMs : DEFAULT_POLL_MS;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await fetchWithTimeout(`${GEMINI_API}/v1beta/${fileName}`, {
      headers: { "x-goog-api-key": key },
    }, 30000, deps);
    if (!res.ok) throw geminiError(`Gemini file status check failed (${res.status})`, "gemini_status_failed");
    const file = await res.json();
    if (file.state === "ACTIVE") return file;
    if (file.state === "FAILED") throw geminiError("Gemini could not process this video file (unsupported format or corrupt upload?)", "gemini_file_failed");
    if (Date.now() > deadline) throw geminiError("Timed out waiting for the video to be processed", "gemini_timeout");
    await sleep(pollMs);
  }
}

async function geminiDeleteFile(fileName, deps) {
  try {
    await fetchWithTimeout(`${GEMINI_API}/v1beta/${fileName}`, {
      method: "DELETE",
      headers: { "x-goog-api-key": geminiKey(deps) },
    }, 30000, deps);
  } catch (e) {
    if (deps && deps.logger && deps.logger.warn) deps.logger.warn("gemini file cleanup failed", { fileName, error: e.message });
  }
}

const GEMINI_REPORT_SCHEMA = {
  type: "OBJECT",
  properties: {
    summary: { type: "STRING" },
    chapters: { type: "ARRAY", items: { type: "OBJECT", properties: { t: { type: "STRING" }, note: { type: "STRING" } }, required: ["t", "note"] } },
    gaps: { type: "ARRAY", items: { type: "OBJECT", properties: { theme: { type: "STRING" }, gap: { type: "STRING" }, fix: { type: "STRING" } }, required: ["theme", "gap", "fix"] } },
    answers: { type: "ARRAY", items: { type: "OBJECT", properties: { q: { type: "STRING" }, a: { type: "STRING" } }, required: ["q", "a"] } },
    drills: { type: "ARRAY", items: { type: "OBJECT", properties: { title: { type: "STRING" }, why: { type: "STRING" }, mins: { type: "STRING" }, setup: { type: "STRING" }, steps: { type: "ARRAY", items: { type: "STRING" } }, cue: { type: "STRING" }, metric: { type: "STRING" } }, required: ["title", "why", "mins", "setup", "steps", "cue", "metric"] } },
    weeks: { type: "ARRAY", items: { type: "OBJECT", properties: { week: { type: "STRING" }, focus: { type: "STRING" } }, required: ["week", "focus"] } },
    kpis: { type: "ARRAY", items: { type: "STRING" } },
  },
  required: ["summary", "chapters", "gaps", "answers", "drills", "weeks", "kpis"],
};

function buildGeminiPrompt({ sport, tactic, questions, level, hasVideo }) {
  const qs = (questions || []).map((q, i) => `${i + 1}. ${q}`).join("\n") || "(none asked)";
  return [
    "You are TacticLab's elite coaching analyst. " + (hasVideo
      ? "Watch the ENTIRE video carefully from start to finish before writing anything. Base every observation on what actually happens in the footage, spread across the full length (early, middle and late periods)."
      : "No video was provided, so base the report on the coach's brief only and say so in the summary."),
    `Sport: ${sport || "unknown"}. Level: ${level || "not stated"}.`,
    `The coach's DESIRED tactic (judge the footage against this): ${tactic}`,
    `The coach's questions — answer EVERY one, in this exact order:\n${qs}`,
    "Return JSON only, matching the schema, with:",
    "- summary: 2-4 sentences: what the footage shows vs the desired tactic, overall verdict.",
    "- chapters: at least 6 timestamped chapters spread across the full video length, t formatted m:ss, each note specific to that passage (what happened, what it reveals).",
    "- gaps: the most important gaps between current footage and desired tactic (theme, gap, fix), most important first.",
    "- answers: one per coach question, same order, practical and specific, referencing footage moments where relevant.",
    "- drills: at least 6 ready-to-run drills matched to the gaps, each with why, mins, setup, numbered steps, a coach cue, and a measurable success test (metric).",
    "- weeks: a 4-week plan, one entry per week with focus and how to run it.",
    "- kpis: measurable KPIs the coach can film/count to prove the tactic is working.",
    "Use the correct terminology for this sport. Be direct, specific and honest — no generic filler, no invented player names.",
  ].join("\n");
}

async function geminiGenerate(parts, deps) {
  deps = deps || {};
  const key = geminiKey(deps);
  const sleep = resolveSleep(deps);
  const model = deps.model || DEFAULT_MODEL;
  const maxAttempts = deps.maxAttempts || 3;
  let lastError = "";
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const res = await fetchWithTimeout(`${GEMINI_API}/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: { temperature: 0.4, responseMimeType: "application/json", responseSchema: GEMINI_REPORT_SCHEMA },
      }),
    }, 300000, deps);
    if (res.ok) return res.json();
    lastError = `Gemini generate failed (${res.status}): ${(await res.text()).slice(0, 300)}`;
    if (![429, 500, 503, 504].includes(res.status) || attempt === maxAttempts - 1) {
      throw geminiError(lastError, res.status === 429 ? "gemini_rate_limited" : "gemini_generate_failed");
    }
    const wait = retryAfterMs(res) != null ? retryAfterMs(res) : 2000 * Math.pow(3, attempt);
    await sleep(wait);
  }
  throw geminiError(lastError || "Gemini generate failed", "gemini_generate_failed");
}

function parseGeminiText(textOut) {
  const cleaned = String(textOut || "").replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = cleaned.indexOf("{"), end = cleaned.lastIndexOf("}");
  if (start < 0 || end < 0) throw geminiError("The AI report was not valid JSON", "gemini_bad_output");
  try { return JSON.parse(cleaned.slice(start, end + 1)); }
  catch (e) { throw geminiError("The AI report could not be parsed — please try again", "gemini_bad_output"); }
}

function normalizeGeminiReport(raw, questions) {
  const parsed = (raw && typeof raw === "object") ? raw : {};
  const str = v => (v == null ? "" : String(v));
  const arr = v => (Array.isArray(v) ? v : []);
  const qs = Array.isArray(questions) ? questions : [];
  const answers = qs.length
    ? qs.map((q, i) => ({ q: str(q), a: str(arr(parsed.answers)[i]?.a || arr(parsed.answers)[i]?.answer) || "Covered in the summary and drills above — re-ask in follow-up chat for a timestamped breakdown." }))
    : arr(parsed.answers).map(a => ({ q: str(a.q), a: str(a.a || a.answer) }));
  return {
    summary: str(parsed.summary),
    chapters: arr(parsed.chapters).map(c => ({ t: str(c.t), note: str(c.note) })).filter(c => c.t || c.note),
    gaps: arr(parsed.gaps).map(g => ({ theme: str(g.theme), gap: str(g.gap), fix: str(g.fix) })).filter(g => g.gap || g.fix),
    answers,
    drills: arr(parsed.drills).map(d => ({
      title: str(d.title), why: str(d.why), mins: str(d.mins), setup: str(d.setup),
      steps: arr(d.steps).map(str).filter(Boolean), cue: str(d.cue), metric: str(d.metric),
    })).filter(d => d.title),
    weeks: arr(parsed.weeks).map(w => ({ week: str(w.week), focus: str(w.focus) })).filter(w => w.focus),
    kpis: arr(parsed.kpis).map(str).filter(Boolean),
  };
}

/**
 * Analyze a coach's video (or brief-only request) and return the normalized report.
 * deps: { supabase, fetchImpl, sleepImpl, apiKey, model, maxVideoMb,
 *         processTimeoutMs, pollMs, maxAttempts, logger }
 */
async function analyzeVideoWithAI({ videoPath, sport, tactic, questions, level }, deps) {
  deps = deps || {};
  geminiKey(deps); // fail fast before any storage/network work downstream
  let uploadedName = null;
  try {
    let parts;
    if (videoPath) {
      const { buffer, mimeType, displayName } = await downloadVideoFromSupabase(videoPath, deps);
      const uploaded = await geminiUploadFile(buffer, mimeType, displayName, deps);
      uploadedName = uploaded.name;
      const file = await geminiWaitActive(uploaded.name, deps);
      parts = [
        { fileData: { mimeType: file.mimeType || mimeType, fileUri: file.uri } },
        { text: buildGeminiPrompt({ sport, tactic, questions, level, hasVideo: true }) },
      ];
    } else {
      parts = [{ text: buildGeminiPrompt({ sport, tactic, questions, level, hasVideo: false }) }];
    }
    const generated = await geminiGenerate(parts, deps);
    const textOut = ((generated.candidates || [])[0]?.content?.parts || []).map(p => p.text || "").join("\n").trim();
    if (!textOut) throw geminiError("The AI returned an empty report — please try again", "gemini_bad_output");
    const report = normalizeGeminiReport(parseGeminiText(textOut), questions);
    if (!report.summary && !report.drills.length) throw geminiError("The AI report was empty — please try again", "gemini_bad_output");
    return report;
  } finally {
    if (uploadedName) await geminiDeleteFile(uploadedName, deps);
  }
}

module.exports = {
  GEMINI_MODEL: DEFAULT_MODEL,
  GEMINI_REPORT_SCHEMA,
  analyzeVideoWithAI,
  buildGeminiPrompt,
  normalizeGeminiReport,
  parseGeminiText,
  guessMimeFromPath,
  downloadVideoFromSupabase,
  geminiUploadFile,
  geminiWaitActive,
  geminiGenerate,
  geminiDeleteFile,
};
