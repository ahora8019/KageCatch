
const MODEL_ID = "@cf/meta/llama-4-scout-17b-16e-instruct";
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_MULTIPART_BYTES = MAX_IMAGE_BYTES + 64 * 1024;
const MAX_REVIEW_BODY_BYTES = 4096;
const MAX_REQUESTS_PER_DAY = 50;
const MEDIA_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

const PROMPT = [
  "Identify the single most clearly visible named anime character in this image.",
  "Use visual evidence from the character itself, not the anime title, scene, watermark, subtitles, or surrounding text.",
  "If the image is ambiguous, contains multiple equally plausible characters, or no character can be named reliably, return null.",
  "Return only the required JSON object.",
].join(" ");

const RESPONSE_SCHEMA = {
  type: "object",
  properties: { character_name: { type: ["string", "null"] } },
  required: ["character_name"],
  additionalProperties: false,
};

const PAGE = String.raw`<!doctype html>
<html lang="fa" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>KageCatch — آزمایشگاه تشخیص</title>
<style>
:root{font-family:Tahoma,Arial,sans-serif;color:#f3f4f6;background:#0a0d14}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:radial-gradient(ellipse at 80% 0%,#17233b 0,transparent 42%),#0a0d14}
main{width:min(920px,calc(100% - 28px));margin:42px auto 70px}
header{margin-bottom:26px}
.eyebrow{font-size:12px;letter-spacing:2px;color:#90a4c7}
h1{font-size:clamp(25px,5vw,39px);margin:10px 0}
p{color:#aeb8ca;line-height:1.9}
.panel{background:#111827;border:1px solid #273449;border-radius:17px;padding:22px;margin:16px 0;box-shadow:0 12px 40px #0003}
label{display:block;color:#cbd5e1;font-size:14px;margin-bottom:9px}
input,button{font:inherit}
input[type=password],input[type=text]{width:100%;border:1px solid #37465f;background:#0b1220;color:#fff;padding:13px;border-radius:10px;margin-bottom:13px}
input[type=file]{width:100%;padding:14px;border:1px dashed #53627a;border-radius:12px;background:#0b1220;color:#cbd5e1}
button{border:0;border-radius:10px;padding:12px 16px;cursor:pointer;background:#d7e4ff;color:#101827;font-weight:700}
button.secondary{background:#23324a;color:#e5edf9}
button.danger{background:#4b222b;color:#ffdce1}
button:disabled{opacity:.45;cursor:not-allowed}
.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}
.status{min-height:25px;color:#9eb4d7;font-size:13px}
.result{font-size:23px;font-weight:700;color:#fff;margin:7px 0}
.muted{font-size:12px;color:#8e9bb0}
.item{border-top:1px solid #29364a;padding:14px 0}
.badge{font-size:12px;color:#a8c5ff}
.hidden{display:none!important}
#preview{max-width:100%;max-height:300px;display:block;margin:14px auto;border-radius:12px}
#tokenStatus{color:#9ed7b7}
footer{color:#738198;font-size:12px;text-align:center;margin-top:24px}
@media(max-width:560px){main{margin-top:24px}.panel{padding:16px}.actions button{flex:1}}
</style>
</head>
<body>
<main>
<header>
<div class="eyebrow">KAGECATCH / PRIVATE EVALUATION</div>
<h1>آزمایشگاه تشخیص شخصیت</h1>
<p>تصویر واقعی را ارسال کن، پیشنهاد مدل را ببین و نتیجه را خودت تأیید یا اصلاح کن. خروجی مدل تا زمان بازبینی انسانی فقط یک پیشنهاد است.</p>
</header>
<section class="panel">
<label for="token">کلید دسترسی خصوصی</label>
<input id="token" type="password" autocomplete="off" placeholder="HUMAN_TEST_TOKEN">
<div class="actions">
<button id="connect">اتصال امن</button>
<button id="disconnect" class="secondary" disabled>قطع دسترسی</button>
</div>
<div class="status" id="tokenStatus">برای شروع، کلید را وارد کن.</div>
</section>
<section class="panel">
<h2>آزمایش تصویر</h2>
<p class="muted">JPEG / PNG / WebP — حداکثر ۵ مگابایت. تصویر ذخیره نمی‌شود؛ فقط هش و نتیجه‌ی بازبینی در پایگاه داده می‌ماند.</p>
<label for="image">انتخاب تصویر</label>
<input id="image" type="file" accept="image/jpeg,image/png,image/webp">
<img id="preview" class="hidden" alt="پیش‌نمایش محلی تصویر">
<div class="actions"><button id="recognize" disabled>تشخیص تصویر</button></div>
<div class="status" id="recognitionStatus"></div>
<div id="result" class="hidden">
<div class="muted">پیشنهاد مدل — نیازمند تصمیم انسانی</div>
<div class="result" id="suggestion"></div>
<div class="muted" id="testId"></div>
<div class="actions">
<button data-decision="confirmed">تأیید پیشنهاد</button>
<button data-decision="corrected" class="secondary">اصلاح نام</button>
<button data-decision="rejected" class="danger">رد پیشنهاد</button>
<button data-decision="unknown" class="secondary">نامشخص</button>
</div>
</div>
</section>
<section class="panel">
<div class="actions" style="justify-content:space-between;align-items:center">
<h2>سوابق آزمایش</h2><button id="refresh" class="secondary" disabled>بروزرسانی</button>
</div>
<div id="history" class="muted">پس از اتصال نمایش داده می‌شود.</div>
</section>
<footer>تصمیم انسانی ثبت می‌شود؛ هیچ فرمان تلگرام یا Catch از این آزمایشگاه ارسال نمی‌شود.</footer>
</main>
<script>
(function(){
"use strict";
var token="",currentTest=null;
var $=function(id){return document.getElementById(id);};
var auth=function(){return {"Authorization":"Bearer "+token};};
function status(id,message){$(id).textContent=message;}
function request(path,options){
  options=options||{};options.headers=Object.assign({},options.headers||{},auth());
  return fetch(path,options).then(async function(response){
    var body={};try{body=await response.json();}catch(e){}
    if(!response.ok)throw new Error(body.error||("HTTP "+response.status));
    return body;
  });
}
function escapeHtml(value){
  return String(value==null?"":value).replace(/[&<>"']/g,function(char){
    return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[char];
  });
}
function renderHistory(items){
  var host=$("history");
  if(!items.length){host.textContent="هنوز آزمایشی ثبت نشده است.";return;}
  host.innerHTML=items.map(function(item){
    var decision=item.human_decision||"در انتظار بازبینی";
    var name=item.human_name||item.suggested_name||"بدون پیشنهاد";
    var date=new Date(item.created_at).toLocaleString("fa-IR");
    return '<div class="item"><div class="badge">'+escapeHtml(decision)+'</div><strong>'+escapeHtml(name)+'</strong><div class="muted">'+escapeHtml(date)+' · '+escapeHtml(item.media_type)+' · '+escapeHtml(item.image_sha256.slice(0,12))+'</div></div>';
  }).join("");
}
async function loadHistory(){
  var data=await request("/api/runs");renderHistory(data.runs||[]);
}
$("connect").addEventListener("click",async function(){
  var candidate=$("token").value.trim();
  if(!candidate){status("tokenStatus","کلید را وارد کن.");return;}
  token=candidate;
  try{
    await loadHistory();
    $("recognize").disabled=false;$("refresh").disabled=false;$("disconnect").disabled=false;
    $("token").value="";$("token").disabled=true;$("connect").disabled=true;
    status("tokenStatus","اتصال برقرار شد. کلید فقط در حافظه همین صفحه نگه‌داری می‌شود.");
  }catch(error){token="";status("tokenStatus","اتصال ناموفق: "+error.message);}
});
$("disconnect").addEventListener("click",function(){
  token="";$("token").disabled=false;$("connect").disabled=false;$("disconnect").disabled=true;
  $("recognize").disabled=true;$("refresh").disabled=true;currentTest=null;
  $("result").classList.add("hidden");status("tokenStatus","دسترسی قطع شد.");
});
$("image").addEventListener("change",function(){
  var file=this.files&&this.files[0];$("result").classList.add("hidden");
  if(!file){$("preview").classList.add("hidden");return;}
  var url=URL.createObjectURL(file);$("preview").src=url;$("preview").classList.remove("hidden");
});
$("recognize").addEventListener("click",async function(){
  var file=$("image").files&&$("image").files[0];
  if(!file){status("recognitionStatus","ابتدا یک تصویر انتخاب کن.");return;}
  var form=new FormData();form.set("image",file);
  this.disabled=true;status("recognitionStatus","در حال پردازش تصویر…");
  try{
    var data=await request("/api/recognize",{method:"POST",body:form});
    currentTest=data.test_id;$("suggestion").textContent=data.suggestion||"مدل نتوانست شخصیت مشخصی پیشنهاد کند.";
    $("testId").textContent="شناسه: "+data.test_id+" · وضعیت: نیازمند بازبینی";
    $("result").classList.remove("hidden");status("recognitionStatus","نتیجه دریافت شد. اکنون تصمیم انسانی را ثبت کن.");
    await loadHistory();
  }catch(error){status("recognitionStatus","خطا: "+error.message);}
  finally{this.disabled=false;}
});
document.querySelectorAll("[data-decision]").forEach(function(button){
  button.addEventListener("click",async function(){
    if(!currentTest)return;
    var decision=this.getAttribute("data-decision"),name=null;
    if(decision==="corrected"){
      name=window.prompt("نام درست شخصیت را وارد کن:");
      if(!name||!name.trim())return;
    }
    try{
      await request("/api/review",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({test_id:currentTest,decision:decision,human_name:name})});
      status("recognitionStatus","تصمیم انسانی ثبت شد: "+decision);
      $("result").classList.add("hidden");currentTest=null;await loadHistory();
    }catch(error){status("recognitionStatus","ثبت تصمیم ناموفق بود: "+error.message);}
  });
});
$("refresh").addEventListener("click",function(){loadHistory().catch(function(e){status("recognitionStatus",e.message);});});
})();
</script>
</body>
</html>`;

async function readBoundedBody(request, limit) {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null) {
    if (!/^\d+$/.test(declaredLength) || Number(declaredLength) > limit) return null;
  }

  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        try {
          await reader.cancel();
        } catch {
          // The request is already being rejected; cancellation is best-effort.
        }
        return null;
      }
      chunks.push(value);
    }
  } catch {
    try {
      await reader.cancel();
    } catch {
      // Preserve the original stream error.
    }
    throw new Error("request_body_read_failed");
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function json(data, statusCode = 200) {
  return new Response(JSON.stringify(data), {
    status: statusCode,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

function secureHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-frame-options", "DENY");
  headers.set(
    "content-security-policy",
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' blob: data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function safeEqual(left, right) {
  const a = typeof left === "string" ? left : "";
  const b = typeof right === "string" ? right : "";
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function authorized(request, env) {
  const expected = typeof env.HUMAN_TEST_TOKEN === "string" ? env.HUMAN_TEST_TOKEN : "";
  const authorization = request.headers.get("authorization") || "";
  const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  return expected.length >= 32 && safeEqual(supplied, expected);
}

function bytesMatch(bytes, mediaType) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 12) return false;
  if (mediaType === "image/png") {
    return [137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => bytes[index] === value);
  }
  if (mediaType === "image/jpeg") {
    return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  }
  if (mediaType === "image/webp") {
    return String.fromCharCode(...bytes.slice(0, 4)) === "RIFF"
      && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
  }
  return false;
}

function base64Encode(bytes) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let encoded = "";
  for (let offset = 0; offset < bytes.length; offset += 3) {
    const first = bytes[offset];
    const hasSecond = offset + 1 < bytes.length;
    const hasThird = offset + 2 < bytes.length;
    const second = hasSecond ? bytes[offset + 1] : 0;
    const third = hasThird ? bytes[offset + 2] : 0;
    encoded += alphabet[first >> 2];
    encoded += alphabet[((first & 3) << 4) | (second >> 4)];
    encoded += hasSecond ? alphabet[((second & 15) << 2) | (third >> 6)] : "=";
    encoded += hasThird ? alphabet[third & 63] : "=";
  }
  return encoded;
}

function logAiResponseShape(modelResult, reason) {
  const describe = (value) => {
    if (value === null) return "null";
    if (Array.isArray(value)) return "array";
    return typeof value;
  };
  const fields = (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.keys(value).slice(0, 20).map((key) => [key, describe(value[key])]),
    );
  };
  console.info(JSON.stringify({
    event: "human_test_lab_ai_response_shape",
    reason,
    root_type: describe(modelResult),
    root_fields: fields(modelResult),
    result_fields: fields(modelResult?.result),
  }));
}
async function recognize(request, env) {
  if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
  if (!env.KAGECATCH_DB || !env.AI || typeof env.AI.run !== "function") {
    return json({ error: "recognition_service_unavailable" }, 503);
  }
  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  if (!contentType.startsWith("multipart/form-data;")) {
    return json({ error: "multipart_form_required" }, 415);
  }

  let boundedBody;
  try {
    boundedBody = await readBoundedBody(request, MAX_MULTIPART_BYTES);
  } catch {
    return json({ error: "invalid_multipart_body" }, 400);
  }
  if (boundedBody === null) return json({ error: "request_too_large" }, 413);

  let form;
  try {
    const boundedHeaders = new Headers(request.headers);
    boundedHeaders.delete("content-length");
    const boundedRequest = new Request(request.url, {
      method: "POST",
      headers: boundedHeaders,
      body: boundedBody,
    });
    form = await boundedRequest.formData();
  } catch {
    return json({ error: "invalid_multipart_body" }, 400);
  }
  const image = form.get("image");
  if (!(image instanceof File)) return json({ error: "image_required" }, 400);
  if (image.size < 12) return json({ error: "invalid_image" }, 400);
  if (image.size > MAX_IMAGE_BYTES) return json({ error: "image_too_large" }, 413);
  const mediaType = image.type.toLowerCase();
  if (!MEDIA_TYPES.has(mediaType)) return json({ error: "unsupported_image_type" }, 415);

  let imageBytes;
  try {
    imageBytes = new Uint8Array(await image.arrayBuffer());
  } catch {
    return json({ error: "image_read_failed" }, 400);
  }
  if (imageBytes.byteLength > MAX_IMAGE_BYTES) return json({ error: "image_too_large" }, 413);
  if (!bytesMatch(imageBytes, mediaType)) return json({ error: "image_signature_mismatch" }, 400);

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  try {
    const quota = await env.KAGECATCH_DB.prepare(
      "SELECT COUNT(*) AS count FROM recognition_test_runs WHERE created_at >= ?",
    ).bind(since).first();
    if (Number(quota?.count || 0) >= MAX_REQUESTS_PER_DAY) {
      return json({ error: "daily_test_limit_reached" }, 429);
    }
  } catch {
    return json({ error: "recognition_storage_unavailable" }, 503);
  }

  const digest = await crypto.subtle.digest("SHA-256", imageBytes);
  const imageHash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  let modelResult;
  try {
    modelResult = await env.AI.run(MODEL_ID, {
      messages: [{
        role: "user",
        content: PROMPT,
      }],
      image: "data:" + mediaType + ";base64," + base64Encode(imageBytes),
      guided_json: RESPONSE_SCHEMA,
      temperature: 0,
      max_tokens: 64,
    });
  } catch {
    return json({ error: "vision_inference_unavailable" }, 503);
  }

  // Workers AI binding responses expose `response` directly. The REST API
  // envelope documents the same model payload under `result.response`.
  const responsePayload = modelResult && typeof modelResult === "object"
    ? (
      modelResult.description
      ?? modelResult.response
      ?? modelResult.result?.description
      ?? modelResult.result?.response
    )
    : null;
  const rawOutput = typeof responsePayload === "string" ? responsePayload : null;
  if (rawOutput === null) {
    logAiResponseShape(modelResult, "missing_string_payload");
    return json({ error: "vision_response_invalid" }, 503);
  }
  let parsed;
  try {
    parsed = JSON.parse(rawOutput);
  } catch {
    logAiResponseShape(modelResult, "payload_not_json");
    return json({ error: "vision_response_invalid" }, 503);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
    || Object.keys(parsed).length !== 1 || !Object.hasOwn(parsed, "character_name")) {
    logAiResponseShape(modelResult, "unexpected_json_schema");
    return json({ error: "vision_response_invalid" }, 503);
  }
  const candidate = parsed.character_name;
  if (candidate !== null && (
    typeof candidate !== "string"
    || !candidate.trim()
    || candidate.trim().length > 100
    || /[\u0000-\u001f\u007f-\u009f]/.test(candidate)
  )) {
    logAiResponseShape(modelResult, "invalid_character_name_value");
    return json({ error: "vision_response_invalid" }, 503);
  }

  const testId = crypto.randomUUID().replaceAll("-", "");
  const suggestion = candidate === null ? null : candidate.trim();
  try {
    await env.KAGECATCH_DB.prepare(
      "INSERT INTO recognition_test_runs (test_id, image_sha256, media_type, image_size_bytes, suggested_name, human_decision, human_name, created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)",
    ).bind(testId, imageHash, mediaType, imageBytes.byteLength, suggestion, new Date().toISOString()).run();
  } catch {
    return json({ error: "recognition_result_not_saved" }, 503);
  }

  return json({ test_id: testId, suggestion, decision: "pending" }, 201);
}

async function listRuns(request, env) {
  if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
  if (!env.KAGECATCH_DB) return json({ error: "storage_not_configured" }, 503);
  try {
    const result = await env.KAGECATCH_DB.prepare(
      "SELECT test_id, image_sha256, media_type, image_size_bytes, suggested_name, human_decision, human_name, created_at, reviewed_at FROM recognition_test_runs ORDER BY created_at DESC LIMIT 50",
    ).all();
    return json({ runs: result?.results || [] });
  } catch {
    return json({ error: "history_unavailable" }, 503);
  }
}

async function review(request, env) {
  if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
  if (!env.KAGECATCH_DB) return json({ error: "storage_not_configured" }, 503);
  if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) {
    return json({ error: "unsupported_media_type" }, 415);
  }
  let reviewBody;
  try {
    reviewBody = await readBoundedBody(request, MAX_REVIEW_BODY_BYTES);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  if (reviewBody === null) return json({ error: "request_too_large" }, 413);

  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(reviewBody));
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)
    || typeof payload.test_id !== "string" || !/^[a-f0-9]{32}$/.test(payload.test_id)
    || !["confirmed", "corrected", "rejected", "unknown"].includes(payload.decision)) {
    return json({ error: "invalid_review" }, 400);
  }
  const humanName = payload.decision === "corrected"
    ? (typeof payload.human_name === "string" ? payload.human_name.trim() : "")
    : null;
  if (payload.decision === "corrected" && (
    !humanName || humanName.length > 100 || /[\u0000-\u001f\u007f-\u009f]/.test(humanName)
  )) {
    return json({ error: "corrected_name_required" }, 400);
  }

  try {
    const result = await env.KAGECATCH_DB.prepare(
      "UPDATE recognition_test_runs SET human_decision = ?, human_name = ?, reviewed_at = ? WHERE test_id = ? AND human_decision IS NULL",
    ).bind(payload.decision, humanName, new Date().toISOString(), payload.test_id).run();
    if (Number(result?.meta?.changes || 0) !== 1) {
      return json({ error: "review_already_resolved_or_not_found" }, 409);
    }
    return json({ status: "reviewed", test_id: payload.test_id, decision: payload.decision });
  } catch {
    return json({ error: "review_storage_unavailable" }, 503);
  }
}

export async function handleHumanTestRequest(request, env) {
  const url = new URL(request.url);
  let response;
  if (url.pathname === "/" && request.method === "GET") {
    response = new Response(PAGE, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  } else if (url.pathname === "/health" && request.method === "GET") {
    response = json({ ok: true, service: "recognition-human-test-lab" });
  } else if (url.pathname === "/api/recognize" && request.method === "POST") {
    response = await recognize(request, env);
  } else if (url.pathname === "/api/runs" && request.method === "GET") {
    response = await listRuns(request, env);
  } else if (url.pathname === "/api/review" && request.method === "POST") {
    response = await review(request, env);
  } else if (url.pathname.startsWith("/api/")) {
    response = json({ error: "not_found" }, 404);
  } else {
    response = json({ error: "not_found" }, 404);
  }
  return secureHeaders(response);
}

export default {
  fetch(request, env) {
    return handleHumanTestRequest(request, env);
  },
};
