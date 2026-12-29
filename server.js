/*
 * TacticLab AI — production backend (free-tier friendly)
 * -----------------------------------------------------
 * Stack: Node + Express, Supabase (Auth/Postgres/Storage), Stripe, optional AI video provider.
 * Deploy free: Render free web service OR Fly.io/Railway trial OR a €5 VPS.
 * The frontend in ../index.html currently runs in DEMO mode (localStorage).
 * To go live: set the env vars in .env.example, deploy this server, then point the
 * frontend at API_BASE below (replace the demo auth/paywall code with fetch calls).
 *
 * IMPORTANT: never put secret keys in frontend code. All secrets live here, server-side.
 */
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const Stripe = require("stripe");
const { createClient } = require("@supabase/supabase-js");
const crypto = require("crypto");
const { analyzeVideoWithAI: geminiAnalyze, GEMINI_MODEL } = require("./gemini");

const app = express();
const PORT = process.env.PORT || 3001;

const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
const supabase = (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY)
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
  : null;
const inFlightAnalyses = new Set(); // analysis ids currently processing in THIS process

app.use(cors({ origin: (process.env.FRONTEND_ORIGIN || "*").split(",") }));
app.set("trust proxy", 1);
app.use((req, res, next) => {
  req.id = crypto.randomUUID();
  res.setHeader("x-request-id", req.id);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  next();
});

/* ---------- rate limiting (in-memory fixed window; fine for single-instance free tier) ---------- */
function createRateLimiter({ windowMs, max, keyFn, label }) {
  const hits = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (now - v.start >= windowMs) hits.delete(k);
  }, windowMs);
  if (timer.unref) timer.unref();
  return (req, res, next) => {
    const key = keyFn(req);
    const now = Date.now();
    let rec = hits.get(key);
    if (!rec || now - rec.start >= windowMs) { hits.set(key, { start: now, count: 1 }); return next(); }
    rec.count++;
    if (rec.count > max) {
      res.set("Retry-After", String(Math.ceil((rec.start + windowMs - now) / 1000)));
      return res.status(429).json({ error: "rate_limited", message: `Too many ${label} requests — please try again in a few minutes.` });
    }
    next();
  };
}
const userKey = req => req.user?.id || req.ip;
const analysisLimiter = createRateLimiter({ windowMs: 3600e3, max: 10, keyFn: userKey, label: "analysis" });
const uploadLimiter = createRateLimiter({ windowMs: 3600e3, max: 30, keyFn: userKey, label: "upload" });
const checkoutLimiter = createRateLimiter({ windowMs: 3600e3, max: 20, keyFn: userKey, label: "checkout" });
const supportLimiter = createRateLimiter({ windowMs: 3600e3, max: 5, keyFn: req => req.ip || "unknown", label: "support" });

/* ---------- health ---------- */
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, stripe: !!stripe, supabase: !!supabase, ai: !!process.env.GEMINI_API_KEY, geminiModel: GEMINI_MODEL, uptimeSec: Math.round(process.uptime()), inFlight: inFlightAnalyses.size, time: new Date().toISOString() });
});

/* ---------- auth middleware (Supabase access token from frontend) ---------- */
async function requireUser(req, res, next) {
  if (!supabase) return res.status(503).json({ error: "Supabase not configured" });
  const token = (req.headers.authorization || "").replace("Bearer ", "");
  if (!token) return res.status(401).json({ error: "Missing token" });
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) return res.status(401).json({ error: "Invalid session" });
  req.user = data.user;
  next();
}

/* ---------- entitlement check: THE real paywall ---------- */
async function getProfile(userId) {
  const { data } = await supabase.from("profiles").select("*").eq("id", userId).single();
  return data;
}
function isEntitled(profile) {
  if (!profile) return false;
  if (profile.plan === "coach_pro" || profile.plan === "club") return profile.status === "active";
  return profile.credits > 0; // single-report credits (€19 purchases)
}

/* Monthly plan allowances — caps AI cost per subscriber so a hypers/atypical
 * user can never make a paid plan unprofitable (worst case ≈25-40% of price
 * in Gemini tokens). Failed analyses never count. Beyond the allowance a
 * €19 single credit can still fund an analysis (overflow top-up).
 * Tunable without code changes via PLAN_LIMIT_COACH_PRO / PLAN_LIMIT_CLUB. */
const PLAN_LIMITS = {
  coach_pro: parseInt(process.env.PLAN_LIMIT_COACH_PRO || "30", 10) || 30,
  club: parseInt(process.env.PLAN_LIMIT_CLUB || "150", 10) || 150,
};
function monthStartISO() {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
}
async function clubPoolUserIds(ownerId, ownerEmail) {
  const ids = new Set([ownerId]);
  try {
    const { data: members } = await supabase.from("club_members").select("email").eq("owner_id", ownerId);
    const emails = new Set((members || []).map(m => String(m.email || "").toLowerCase()).filter(Boolean));
    if (ownerEmail) emails.add(String(ownerEmail).toLowerCase());
    if (emails.size) {
      const { data: profs } = await supabase.from("profiles").select("id").in("email", [...emails]);
      (profs || []).forEach(pr => ids.add(pr.id));
    }
  } catch (e) { /* pooling is best-effort; owner-only counting still protects cost */ }
  return [...ids];
}
async function getMonthlyUsage(profile, reqUser) {
  const limit = PLAN_LIMITS[profile.plan] || null;
  if (!limit) return { used: 0, limit: null };
  const poolIds = profile.plan === "club" ? await clubPoolUserIds(profile.id, reqUser.email) : [profile.id];
  const { count } = await supabase.from("analyses")
    .select("id", { count: "exact", head: true })
    .in("user_id", poolIds)
    .gte("created_at", monthStartISO())
    .in("status", ["processing", "done"]); // failed analyses never count
  return { used: count || 0, limit };
}

/* ---------- video upload: signed URL to private Supabase Storage bucket ---------- */
app.post("/api/video/upload-url", requireUser, uploadLimiter, async (req, res) => {
  const ext = (req.body?.ext || "mp4").replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase() || "mp4";
  if (!["mp4", "mov", "webm", "mkv", "m4v", "avi"].includes(ext)) return res.status(400).json({ error: "Unsupported video format — use MP4, MOV, WebM, MKV, M4V or AVI." });
  const path = `${req.user.id}/${Date.now()}.${ext}`;
  const { data, error } = await supabase.storage.from("videos").createSignedUploadUrl(path);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ path, signedUrl: data.signedUrl, token: data.token });
});

/* ---------- AI video analysis lives in ./gemini.js (unit-tested: npm test) ---------- */

/* ---------- create + analyse: ASYNC jobs, entitlement enforced SERVER-side ----------
 * POST creates a 'processing' job (monthly plan allowance applied; a credit is
 * reserved only for free-plan users or allowance overflow), returns
 * 202 immediately, and runs the AI in the background. The frontend polls
 * GET /api/analyses/:id. On AI failure the job becomes 'failed' and any reserved
 * credit is refunded automatically. Requires schema-upgrade-async.sql.
 * NOTE: the queue is in-process (single-instance free tier). For multi-instance
 * scale, move processAnalysisJob onto a real queue (e.g. Supabase pgmq / BullMQ).
 */
function validateAnalysisBody(userId, body) {
  const tactic = typeof body.tactic === "string" ? body.tactic.trim() : "";
  if (!tactic) return { error: "Describe your desired tactic first." };
  if (tactic.length > 2000) return { error: "Desired tactic is too long (max 2,000 characters)." };
  const sport = typeof body.sport === "string" ? body.sport.trim() : "";
  if (sport.length > 80) return { error: "Sport value is too long." };
  const level = typeof body.level === "string" ? body.level.trim() : "";
  if (level.length > 80) return { error: "Level value is too long." };
  const questions = [];
  if (body.questions != null) {
    if (!Array.isArray(body.questions) || body.questions.length > 10) return { error: "Questions must be a list of at most 10 items." };
    for (const q of body.questions) {
      if (typeof q !== "string") return { error: "Each question must be text." };
      const t = q.trim();
      if (t) {
        if (t.length > 500) return { error: "A question is too long (max 500 characters)." };
        questions.push(t);
      }
    }
  }
  let videoPath = null;
  if (body.videoPath != null && String(body.videoPath).trim() !== "") {
    videoPath = String(body.videoPath).trim();
    if (videoPath.length > 500 || videoPath.includes("..") || videoPath.includes("\\")) return { error: "Invalid video path." };
    if (!videoPath.startsWith(`${userId}/`)) return { error: "Video does not belong to your account." };
    const ext = videoPath.split(".").pop().toLowerCase();
    if (!["mp4", "mov", "webm", "mkv", "m4v", "avi"].includes(ext)) return { error: "Unsupported video format — use MP4, MOV, WebM, MKV, M4V or AVI." };
  }
  return { value: { sport, tactic, questions, level, videoPath } };
}
async function reserveCredit(profile) {
  let credits = profile.credits || 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (credits <= 0) return false;
    const { data, error } = await supabase.from("profiles")
      .update({ credits: credits - 1 }).eq("id", profile.id).eq("credits", credits).select("id");
    if (!error && data && data.length) return true;
    const { data: fresh } = await supabase.from("profiles").select("credits").eq("id", profile.id).single();
    credits = fresh?.credits || 0;
  }
  return false;
}
async function refundCredit(userId) {
  const { data: prof } = await supabase.from("profiles").select("credits").eq("id", userId).single();
  if (prof) await supabase.from("profiles").update({ credits: (prof.credits || 0) + 1 }).eq("id", userId);
}
async function processAnalysisJob(analysisId, payload, userId, userEmail, creditReserved) {
  inFlightAnalyses.add(analysisId);
  try {
    const report = await geminiAnalyze(payload, {
      supabase,
      logger: { warn: (m, o) => console.warn(JSON.stringify({ level: "warn", msg: m, analysisId, ...(o || {}) })) },
    });
    await supabase.from("analyses")
      .update({ report, status: "done", error: null, updated_at: new Date().toISOString() })
      .eq("id", analysisId);
    await sendEmail(userEmail, "Your TacticLab report is ready", "Your tactical match plan has been generated. Open your dashboard to read it.");
    console.log(JSON.stringify({ level: "info", msg: "analysis done", analysisId }));
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "analysis failed", analysisId, error: e.message, code: e.code || null }));
    await supabase.from("analyses")
      .update({ status: "failed", error: String(e.message).slice(0, 500), updated_at: new Date().toISOString() })
      .eq("id", analysisId);
    if (creditReserved) await refundCredit(userId);
  } finally {
    inFlightAnalyses.delete(analysisId);
  }
}
const ANALYSIS_STALE_MS = parseInt(process.env.ANALYSIS_STALE_MS || "", 10) || 20 * 60 * 1000;
async function sweepStaleJobs() {
  if (!supabase) return;
  const cutoff = new Date(Date.now() - ANALYSIS_STALE_MS).toISOString();
  const { data } = await supabase.from("analyses")
    .select("id,user_id,credit_funded").eq("status", "processing").lt("updated_at", cutoff).limit(50);
  if (!data || !data.length) return;
  for (const row of data) {
    if (inFlightAnalyses.has(row.id)) continue;
    await supabase.from("analyses")
      .update({ status: "failed", error: "Analysis timed out on the server — any credit was refunded. Please re-run.", updated_at: new Date().toISOString() })
      .eq("id", row.id);
    if (row.credit_funded) await refundCredit(row.user_id);
    console.error(JSON.stringify({ level: "error", msg: "stale analysis job failed by sweep", analysisId: row.id }));
  }
}

app.post("/api/analyses", requireUser, analysisLimiter, express.json(), async (req, res) => {
  const profile = await getProfile(req.user.id);
  if (!isEntitled(profile)) return res.status(402).json({ error: "paywall", message: "Unlock a report or subscribe first." });
  const { value, error } = validateAnalysisBody(req.user.id, req.body || {});
  if (error) return res.status(400).json({ error: "invalid_request", message: error });
  if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: "ai_not_configured", message: "Video analysis is not available yet — please check back shortly." });

  const usage = await getMonthlyUsage(profile, req.user);
  let creditReserved = false;
  if (usage.limit && usage.used >= usage.limit) {
    // Allowance used up: a €19 single credit can still fund this analysis.
    creditReserved = await reserveCredit(profile);
    if (!creditReserved) {
      return res.status(402).json({
        error: "allowance_reached",
        message: `You've used all ${usage.limit} analyses included in your ${profile.plan === "club" ? "Club" : "Coach Pro"} plan this month. Top up with a €19 single report, or your allowance resets on the 1st.`,
        limit: usage.limit, used: usage.used, plan: profile.plan,
      });
    }
  } else if (!usage.limit) {
    // Free plan: credit-funded only (existing behaviour).
    creditReserved = await reserveCredit(profile);
    if (!creditReserved) return res.status(402).json({ error: "paywall", message: "No report credits left. Unlock a report or subscribe first." });
  }
  const { data, error: insertErr } = await supabase.from("analyses")
    .insert({
      user_id: req.user.id, sport: value.sport || null, level: value.level || null,
      tactic: value.tactic, questions: value.questions, video_path: value.videoPath,
      report: {}, status: "processing", unlocked: true, credit_funded: creditReserved, updated_at: new Date().toISOString(),
    })
    .select().single();
  if (insertErr || !data) {
    console.error(JSON.stringify({ level: "error", msg: "analysis insert failed", reqId: req.id, error: insertErr?.message }));
    if (creditReserved) await refundCredit(req.user.id);
    return res.status(500).json({ error: "internal_error", message: "Could not start the analysis — any credit was refunded. Please try again." });
  }
  processAnalysisJob(data.id, value, req.user.id, req.user.email, creditReserved)
    .catch(e => console.error(JSON.stringify({ level: "error", msg: "job crashed", analysisId: data.id, error: e.message })));
  res.status(202).json({ analysis: { id: data.id, status: "processing", created_at: data.created_at }, usage: { used: usage.limit ? usage.used + 1 : null, limit: usage.limit, plan: profile.plan }, pollUrl: `/api/analyses/${data.id}` });
});

app.get("/api/analyses", requireUser, async (req, res) => {
  const { data, error } = await supabase.from("analyses")
    .select("id,sport,tactic,status,unlocked,created_at,updated_at")
    .eq("user_id", req.user.id).order("created_at", { ascending: false }).limit(100);
  if (error) return res.status(500).json({ error: "internal_error", message: error.message });
  res.json({ analyses: data });
});

app.get("/api/analyses/:id", requireUser, async (req, res) => {
  const { data, error } = await supabase.from("analyses")
    .select("*").eq("id", req.params.id).eq("user_id", req.user.id).single();
  if (error || !data) return res.status(404).json({ error: "not_found", message: "Analysis not found." });
  res.json({ analysis: data });
});

/* ---------- current user's profile (plan/credits for the frontend) ---------- */
app.get("/api/me", requireUser, async (req, res) => {
  const profile = await getProfile(req.user.id);
  if (!profile) return res.status(404).json({ error: "not_found", message: "Profile not found." });
  const usage = await getMonthlyUsage(profile, req.user);
  res.json({ profile: { id: profile.id, email: profile.email || req.user.email, plan: profile.plan, status: profile.status, credits: profile.credits, monthlyUsed: usage.used, monthlyLimit: usage.limit } });
});

/* ---------- Stripe checkout ---------- */
app.post("/api/create-checkout-session", requireUser, checkoutLimiter, express.json(), async (req, res) => {
  if (!stripe) return res.status(503).json({ error: "Stripe not configured" });
  const plan = req.body?.plan; // 'single' | 'coach_pro' | 'club'
  const priceMap = {
    single:   { price: process.env.STRIPE_PRICE_SINGLE,   mode: "payment",       credits: 1 },
    coach_pro:{ price: process.env.STRIPE_PRICE_COACH_PRO, mode: "subscription", plan: "coach_pro" },
    club:     { price: process.env.STRIPE_PRICE_CLUB,      mode: "subscription", plan: "club" },
  };
  const item = priceMap[plan];
  if (!item?.price) return res.status(400).json({ error: "Unknown plan or price ID missing" });

  const origin = (process.env.FRONTEND_ORIGIN || "").split(",")[0].trim();
  const session = await stripe.checkout.sessions.create({
    mode: item.mode,
    line_items: [{ price: item.price, quantity: 1 }],
    allow_promotion_codes: true,
    success_url: `${origin}/?paid=1`,
    cancel_url: `${origin}/#pricing`,
    customer_email: req.user.email,
    metadata: { user_id: req.user.id, plan },
  });
  res.json({ url: session.url });
});

/* ---------- Stripe webhook: verify, then unlock (never trust the browser) ---------- */
app.post("/api/stripe/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) return res.status(503).json({ error: "Stripe webhook not configured" });
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (e) {
    return res.status(400).send("Webhook signature failed");
  }
  const obj = event.data.object;
  const userId = obj.metadata?.user_id || obj.client_reference_id;
  try {
    if (event.type === "checkout.session.completed" && userId) {
      const plan = obj.metadata?.plan;
      // Idempotency FIRST: payments.stripe_session_id is UNIQUE, so a retried
      // webhook inserts nothing and must not grant credits twice.
      const { error: payErr } = await supabase.from("payments")
        .insert({ user_id: userId, stripe_session_id: obj.id, amount_total: obj.amount_total, currency: obj.currency, status: "paid" });
      const isDuplicate = !!payErr && (payErr.code === "23505" || /duplicate|unique/i.test(payErr.message || ""));
      if (payErr && !isDuplicate) throw payErr;
      if (!isDuplicate) {
        let patch;
        if (plan === "single") {
          const { data: prof } = await supabase.from("profiles").select("credits").eq("id", userId).single();
          patch = { credits: (prof?.credits || 0) + 1 };
        } else {
          patch = { plan, status: "active", stripe_customer_id: obj.customer };
        }
        await supabase.from("profiles").update(patch).eq("id", userId);
      } else {
        console.log(JSON.stringify({ level: "info", msg: "duplicate webhook ignored", eventId: event.id }));
      }
    }
    if (event.type === "customer.subscription.deleted") {
      let uid = userId;
      if (!uid && obj.customer) {
        const { data: prof } = await supabase.from("profiles").select("id").eq("stripe_customer_id", obj.customer).single();
        uid = prof?.id;
      }
      if (uid) await supabase.from("profiles").update({ plan: "free", status: "cancelled" }).eq("id", uid);
    }
  } catch (e) {
    console.error(e);
    return res.status(500).send("DB update failed — retry me");
  }
  res.json({ received: true });
});

/* ---------- email via Resend (free tier 3,000/mo) ---------- */
async function sendEmail(to, subject, text) {
  if (!process.env.RESEND_API_KEY) { console.log("[email demo]", to, subject); return; }
  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: process.env.MAIL_FROM || "TacticLab <support@yourdomain.ie>", to, subject, text }),
  });
}

/* ---------- support contact ---------- */
app.post("/api/support", supportLimiter, express.json(), async (req, res) => {
  const { name, email, topic, message } = req.body || {};
  if (!message || typeof message !== "string" || !message.trim()) return res.status(400).json({ error: "Message required" });
  if (message.length > 5000 || String(name || "").length > 200 || String(email || "").length > 320 || String(topic || "").length > 200) {
    return res.status(400).json({ error: "Message too long" });
  }
  if (supabase) await supabase.from("support_messages").insert({ name, email, topic, message });
  await sendEmail(process.env.SUPPORT_INBOX || "support@tacticlab.ie", `Support: ${topic}`, `${name} <${email}>\n\n${message}`);
  res.json({ ok: true });
});

app.use((_req, res) => res.status(404).json({ error: "not_found" }));
app.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  console.error(JSON.stringify({ level: "error", msg: "unhandled error", error: err.message }));
  res.status(err.status && err.status < 500 ? err.status : 500)
    .json({ error: "internal_error", message: "Something went wrong — please try again." });
});

const server = app.listen(PORT, () => {
  console.log(`TacticLab API listening on :${PORT}`);
  sweepStaleJobs().catch(() => {});
});
const sweepTimer = setInterval(() => sweepStaleJobs().catch(() => {}), 5 * 60 * 1000);
if (sweepTimer.unref) sweepTimer.unref();
function shutdown(signal) {
  console.log(JSON.stringify({ level: "info", msg: "shutting down", signal }));
  clearInterval(sweepTimer);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10000).unref?.();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
