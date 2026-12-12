const PAGE = String.raw`<!doctype html>
<html lang="fa" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<meta name="theme-color" content="#111015">
<title>Safir Self</title>
<script src="https://telegram.org/js/telegram-web-app.js?65"></script>
<style>
:root{color-scheme:dark;--bg:#111015;--panel:#1b1820;--panel2:#231e28;--line:#332b38;--text:#f7f1f7;--muted:#a89eaa;--pink:#e84b83;--red:#a92f4d;--green:#18a66a;--green2:#087d50;--radius:20px}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(120% 45% at 50% 0%,#3a1d32 0%,var(--bg) 62%);color:var(--text);font-family:Tahoma,Arial,sans-serif;min-height:100vh;padding:calc(14px + env(safe-area-inset-top)) 14px calc(18px + env(safe-area-inset-bottom));}
main{max-width:560px;margin:auto}.top{display:flex;align-items:center;justify-content:space-between;margin:4px 2px 18px}.brand{display:flex;align-items:center;gap:11px}.logo{width:44px;height:44px;border-radius:15px;background:linear-gradient(145deg,#f16b9b,#8e284c);display:grid;place-items:center;font-size:23px;box-shadow:0 8px 28px #b82f6338}.brand h1{font-size:19px;margin:0}.brand small{display:block;color:var(--muted);font-size:11px;margin-top:4px}.pill{border:1px solid var(--line);background:#211c25;color:#cbbecb;border-radius:30px;padding:8px 11px;font-size:11px}
.card{background:linear-gradient(150deg,#211c26,#19161d);border:1px solid var(--line);border-radius:var(--radius);padding:16px;margin-bottom:13px;box-shadow:0 12px 34px #0003}.status-head{display:flex;justify-content:space-between;align-items:center;gap:12px}.eyebrow{font-size:11px;color:var(--muted);margin-bottom:7px}.state{font-weight:700;font-size:18px}.dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:#777;margin-left:6px}.dot.on{background:#29d88b;box-shadow:0 0 12px #29d88b88}.dot.off{background:#e0526b}.sub{font-size:12px;color:var(--muted);margin-top:8px;line-height:1.8}.actions{display:grid;grid-template-columns:1fr 1fr;gap:9px;margin-top:15px}.btn{border:0;border-radius:15px;min-height:47px;padding:12px 10px;color:white;font-weight:700;font-size:13px;background:var(--panel2);cursor:pointer}.btn:disabled{opacity:.42;cursor:not-allowed}.success{background:linear-gradient(135deg,#1dbd7b,#087b50)}.danger{background:linear-gradient(135deg,#d94b70,#8e263f)}.pink{background:linear-gradient(135deg,#df578b,#8e315b)}.neutral{border:1px solid var(--line);background:#26212b}.wide{grid-column:1/-1}
.metrics{display:grid;grid-template-columns:1fr 1fr;gap:9px}.metric{background:#17141b;border:1px solid #302834;border-radius:15px;padding:12px}.metric small{display:block;color:var(--muted);font-size:10px;margin-bottom:7px}.metric strong{font-size:13px}
.section-title{font-size:14px;margin:19px 3px 11px}.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.tile{min-height:92px;text-align:right;border:1px solid #49303e;background:linear-gradient(145deg,#522238,#2c1b28 75%);border-radius:18px;color:white;padding:14px;display:flex;flex-direction:column;justify-content:space-between;cursor:pointer}.tile .ico{font-size:21px}.tile b{font-size:13px}.tile small{font-size:10px;color:#d6b9c7;margin-top:4px}
.launch{margin-top:15px;width:100%;min-height:56px;border-radius:18px;background:linear-gradient(135deg,#20bf7c,#087e51);font-size:15px}.launch-note{text-align:center;color:var(--muted);font-size:10px;line-height:1.8;margin:8px 4px 0}
.bottom{display:grid;grid-template-columns:repeat(3,1fr);gap:9px;margin-top:16px}.bottom .btn{min-height:43px;font-size:12px}
.form{display:none;margin-top:14px;border-top:1px solid var(--line);padding-top:13px}.form.show{display:block}.field{width:100%;padding:13px 12px;margin:6px 0 10px;border:1px solid #413744;border-radius:13px;background:#110f15;color:white;font-size:14px;direction:ltr;text-align:left;outline:none}.field:focus{border-color:#db5c91}.hint{color:var(--muted);font-size:11px;line-height:1.8}.toast{position:fixed;bottom:calc(86px + env(safe-area-inset-bottom));left:14px;right:14px;max-width:530px;margin:auto;background:#322735;border:1px solid #654157;padding:12px 14px;border-radius:14px;text-align:center;font-size:12px;display:none;z-index:9}.toast.show{display:block}.loading{opacity:.65;pointer-events:none}
</style>
</head>
<body>
<main>
<header class="top"><div class="brand"><div class="logo">✦</div><div><h1>Safir Self</h1><small>KageCatch · پنل شخصی</small></div></div><span class="pill" id="connectionPill">در حال بررسی</span></header>
<section class="card">
 <div class="status-head"><div><div class="eyebrow">وضعیت حساب و سرویس</div><div class="state"><span class="dot off" id="stateDot"></span><span id="stateText">در حال دریافت وضعیت…</span></div><div class="sub" id="accountSub">اطلاعات نشست فقط به‌صورت امن بررسی می‌شود.</div></div><span class="pill">SELF USER</span></div>
 <div class="actions">
  <button class="btn success" id="turnOn">روشن کردن</button><button class="btn danger" id="turnOff">خاموش کردن</button>
  <button class="btn pink wide" id="restart">↻ راه‌اندازی دوباره</button>
  <button class="btn neutral" id="stats">آمار کامل</button><button class="btn neutral" id="refresh">⟳ بروزرسانی</button>
  <button class="btn neutral" id="messenger">پیام‌رسان اختصاصی</button><button class="btn neutral" id="recover">بازیابی حساب</button>
 </div>
 <div class="form" id="authForm">
  <div class="eyebrow" id="authTitle">اتصال حساب تلگرام</div>
  <p class="hint" id="authHint">شماره را با پیش‌شماره بین‌المللی وارد کن. اطلاعات ورود در چت چاپ نمی‌شوند.</p>
  <input class="field" id="phone" type="tel" autocomplete="tel" placeholder="+989121234567" maxlength="16">
  <button class="btn success wide" id="sendPhone">ارسال کد تأیید</button>
  <div id="codeArea" hidden><input class="field" id="code" inputmode="numeric" autocomplete="one-time-code" placeholder="کد تلگرام" maxlength="8"><button class="btn success wide" id="sendCode">بررسی کد</button></div>
  <div id="passwordArea" hidden><input class="field" id="password" type="password" autocomplete="current-password" placeholder="رمز دومرحله‌ای" maxlength="256"><button class="btn success wide" id="sendPassword">تأیید رمز 2FA</button></div>
  <button class="btn neutral wide" id="cancelAuth" style="margin-top:8px">لغو ورود</button>
 </div>
</section>
<div class="section-title">اطلاعات حساب</div>
<section class="card metrics">
 <div class="metric"><small>شمارهٔ متصل</small><strong id="phoneMasked">ثبت نشده</strong></div>
 <div class="metric"><small>نشست تلگرام</small><strong id="sessionStatus">نامشخص</strong></div>
 <div class="metric"><small>سکهٔ باقی‌مانده</small><strong>در Core ثبت نشده</strong></div>
 <div class="metric"><small>زمان باقی‌مانده</small><strong>در Core ثبت نشده</strong></div>
 <div class="metric"><small>مصرف حالت روشن</small><strong>ثبت نشده</strong></div>
 <div class="metric"><small>مصرف حالت خاموش</small><strong>ثبت نشده</strong></div>
 <div class="metric"><small>هزینهٔ روشن‌کردن</small><strong>تعریف نشده</strong></div>
 <div class="metric"><small>آمادگی موتور</small><strong id="engineStatus">بررسی نشده</strong></div>
</section>
<div class="section-title">بخش‌های Safir Self</div>
<section class="grid" id="modules">
 <button class="tile" data-module="security"><span class="ico">🛡️</span><b>نظارت و امنیت</b><small>حفاظت حساب</small></button>
 <button class="tile" data-module="automation"><span class="ico">⚙️</span><b>خودکارسازی</b><small>مدیریت فرایندها</small></button>
 <button class="tile" data-module="publishing"><span class="ico">📣</span><b>انتشار و تبلیغات</b><small>مدیریت انتشار</small></button>
 <button class="tile" data-module="downloads"><span class="ico">⬇️</span><b>دانلودها</b><small>مدیریت دریافت‌ها</small></button>
 <button class="tile" data-module="appearance"><span class="ico">🎨</span><b>ظاهر</b><small>شخصی‌سازی</small></button>
 <button class="tile" data-module="relations"><span class="ico">🔗</span><b>روابط</b><small>ارتباطات</small></button>
 <button class="tile" data-module="tools"><span class="ico">🧰</span><b>ابزارها</b><small>ابزارهای حساب</small></button>
 <button class="tile" data-module="games"><span class="ico">🎮</span><b>بازی‌ها</b><small>سرگرمی</small></button>
</section>
<button class="btn launch" id="enableAll" disabled>روشن کردن ۲۰ بخش</button>
<p class="launch-note">۲۰ بخش هنوز در Core پیاده‌سازی نشده‌اند؛ این کلید تا تکمیل و تأیید ایمنی غیرفعال است.</p>
<footer class="bottom"><button class="btn neutral" id="help">راهنما ؟</button><button class="btn neutral" id="language">⇄ زبان</button><button class="btn neutral" id="close">✕ بستن</button></footer>
</main>
<div class="toast" id="toast" role="status" aria-live="polite"></div>
<script>
(function(){
 const tg=window.Telegram&&window.Telegram.WebApp;
 if(tg){tg.ready();tg.expand();try{tg.setHeaderColor("#111015");tg.setBackgroundColor("#111015");}catch(e){}}
 const initData=tg&&typeof tg.initData==="string"?tg.initData:"";
 const $=id=>document.getElementById(id);
 let snapshot=null;
 function toast(message){const el=$("toast");el.textContent=message;el.classList.add("show");setTimeout(()=>el.classList.remove("show"),3200);}
 async function api(action,extra){
  if(!initData){toast("Access Denied · این صفحه را فقط از داخل تلگرام باز کن.");throw new Error("access_denied");}
  document.body.classList.add("loading");
  try{
   const response=await fetch("/miniapp/api",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(Object.assign({initData: initData,action:action},extra||{}))});
   const data=await response.json().catch(()=>({error:"invalid_response"}));
   if(response.status===403||data.error==="access_denied"){toast("Access Denied");throw new Error("access_denied");}
   if(!response.ok)throw new Error(data.error||"request_failed");
   return data;
  }finally{document.body.classList.remove("loading");}
 }
 function showStatus(data){
  snapshot=data;
  const connected=!!data.connected, enabled=!!data.enabled;
  $("stateDot").className="dot "+(enabled?"on":"off");
  $("stateText").textContent=enabled?"روشن":connected?"متصل · خاموش":"حساب متصل نیست";
  $("connectionPill").textContent=connected?"حساب متصل":"نیازمند اتصال";
  $("accountSub").textContent=connected?"نشست تلگرام متصل است؛ شمارهٔ کامل نمایش داده نمی‌شود.":"برای شروع، حساب تلگرام خودت را متصل کن.";
  $("sessionStatus").textContent=connected?"متصل":data.session_saved?"ذخیره‌شده":"قطع";
  $("engineStatus").textContent=data.execution_ready?"آماده":"قفل ایمنی فعال";
  $("turnOn").disabled=!connected||!data.catch_enable_approved||!data.execution_ready;
  $("turnOff").disabled=!connected||!enabled;
  $("phoneMasked").textContent=data.masked_phone||"در Core ثبت نشده";
  $("authForm").classList.toggle("show",!connected);
  const pending = !connected && data.auth_pending === true;
  $("phone").hidden = pending;
  $("sendPhone").hidden = pending;
  $("codeArea").hidden = !(pending && data.auth_stage === "code");
  $("passwordArea").hidden = !(pending && data.auth_stage === "password");
  if(pending) $("authHint").textContent = data.auth_stage === "password" ? "رمز دومرحله‌ای تلگرام را وارد کن." : "کد ارسال‌شده از تلگرام را وارد کن.";
 }
 async function refresh(){try{showStatus(await api("status"));}catch(e){if(e.message!=="access_denied")toast("وضعیت دریافت نشد: "+e.message);}}
 async function run(action,extra){try{const result=await api(action,extra);if(result.status)toast(statusText(result.status));if(result.snapshot)showStatus(result.snapshot);else if(action==="status"||action==="stats")showStatus(result);else await refresh();return result;}catch(e){if(e.message!=="access_denied")toast(errorText(e.message));}}
 function statusText(s){return ({code_sent:"کد ورود ارسال شد.",password_required:"رمز دومرحله‌ای لازم است.",connected:"اتصال برقرار شد.",authorized:"حساب مجاز است؛ اتصال در حال تکمیل است.",disconnected:"اتصال قطع شد.",cancelled:"ورود لغو شد."})[s]||"درخواست انجام شد.";}
 function errorText(s){return ({invalid_phone:"شماره باید با فرمت بین‌المللی باشد.",invalid_telegram_code:"کد ورود معتبر نیست.",invalid_2fa_password:"رمز دومرحله‌ای پذیرفته نشد.",telegram_account_not_connected:"ابتدا حساب را متصل کن.",catch_control_locked:"روشن‌کردن موتور تا تأیید ایمنی قفل است.",telegram_connection_failed:"اتصال تلگرام برقرار نشد.",authorized_session_not_found:"نشست ذخیره‌شده‌ای برای بازیابی وجود ندارد.",authorization_already_pending:"یک درخواست ورود در حال انجام است."})[s]||s;}
 $("turnOn").onclick=()=>run("catch:on");$("turnOff").onclick=()=>run("catch:off");
 $("restart").onclick=()=>run("restart");$("stats").onclick=()=>run("stats");$("refresh").onclick=refresh;
 $("recover").onclick=()=>run("recover");
 $("messenger").onclick=()=>{const url=snapshot&&snapshot.links&&snapshot.links.messenger;if(url)openLink(url);else toast("پیام‌رسان اختصاصی هنوز پیکربندی نشده است.");};
 function openLink(url){if(tg&&tg.openLink)tg.openLink(url);else window.open(url,"_blank","noopener");}
 $("sendPhone").onclick=async()=>{const phone=$("phone").value.trim();const r=await run("connect:start",{phone:phone});if(r&&r.status==="code_sent"){$("codeArea").hidden=false;$("authHint").textContent="کد ارسال‌شده را وارد کن؛ کد در صفحه نمایش داده یا در گزارش‌ها ذخیره نمی‌شود.";}}
 $("sendCode").onclick=async()=>{const code=$("code").value.trim();const r=await run("connect:code",{code:code});if(r&&r.status==="password_required"){$("passwordArea").hidden=false;$("authHint").textContent="تلگرام رمز دومرحله‌ای می‌خواهد.";}}
 $("sendPassword").onclick=async()=>{const password=$("password").value;const r=await run("connect:password",{password:password});$("password").value="";if(r&&["connected","authorized"].includes(r.status)){$("codeArea").hidden=true;$("passwordArea").hidden=true;}}
 $("cancelAuth").onclick=()=>run("connect:cancel");
 document.querySelectorAll("[data-module]").forEach(el=>el.onclick=()=>toast("این بخش هنوز در نسخهٔ فعلی پیاده‌سازی نشده است."));
 $("enableAll").onclick=()=>toast("فعال‌سازی ۲۰ بخش تا پیاده‌سازی و بررسی ایمنی غیرفعال است.");
 $("help").onclick=()=>toast("برای اتصال، شمارهٔ بین‌المللی را وارد کن؛ سپس کد و در صورت نیاز رمز 2FA را ثبت کن.");
 $("language").onclick=()=>toast("رابط فعلاً فارسی است.");
 $("close").onclick=()=>{if(tg)tg.close();else toast("این پنجره را می‌توانی ببندی.");};
 refresh();
})();
</script>
</body></html>`;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store, max-age=0",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

function safeHttpsUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function constantTimeHexEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

async function hmacSha256(keyBytes, message) {
  const key = await crypto.subtle.importKey(
    "raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function verifyTelegramWebAppInitData(initData, botToken, {
  nowSeconds = Math.floor(Date.now() / 1000),
  maxAgeSeconds = 300,
  futureSkewSeconds = 30,
} = {}) {
  if (typeof initData !== "string" || !initData || initData.length > 8192
    || typeof botToken !== "string" || !botToken) return null;
  let params;
  try { params = new URLSearchParams(initData); } catch { return null; }
  const hash = params.get("hash");
  const authDateRaw = params.get("auth_date");
  const userRaw = params.get("user");
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash) || !authDateRaw || !userRaw) return null;
  const authDate = Number(authDateRaw);
  if (!Number.isSafeInteger(authDate)
    || authDate > nowSeconds + futureSkewSeconds
    || nowSeconds - authDate > maxAgeSeconds) return null;
  const entries = [];
  for (const [key, value] of params.entries()) {
    if (key === "hash" || key === "signature") continue;
    entries.push([key, value]);
  }
  entries.sort(([a], [b]) => a.localeCompare(b));
  const checkString = entries.map(([key, value]) => key + "=" + value).join("\n");
  const secret = await hmacSha256(new TextEncoder().encode("WebAppData"), botToken);
  const expectedHash = toHex(await hmacSha256(secret, checkString));
  if (!constantTimeHexEqual(expectedHash, hash.toLowerCase())) return null;
  let user;
  try { user = JSON.parse(userRaw); } catch { return null; }
  if (!user || !Number.isSafeInteger(user.id) || user.id <= 0 || user.id > (2 ** 52 - 1)) return null;
  return { userId: String(user.id), authDate };
}

function selfUserEnabled(env) {
  return env?.SELF_USER_MODE === "true"
    && typeof env?.OWNER_TELEGRAM_ID === "string"
    && /^[1-9][0-9]{0,15}$/.test(env.OWNER_TELEGRAM_ID)
    && Number(env.OWNER_TELEGRAM_ID) <= (2 ** 52 - 1);
}

async function authorizedMiniAppUser(request, env) {
  if (!selfUserEnabled(env) || !env.TELEGRAM_BOT_TOKEN) return null;
  let payload;
  try { payload = await request.clone().json(); } catch { return null; }
  const verified = await verifyTelegramWebAppInitData(payload?.initData, env.TELEGRAM_BOT_TOKEN);
  if (!verified || verified.userId !== env.OWNER_TELEGRAM_ID) return null;
  return { ...verified, payload };
}

async function getMiniAppSnapshot(env, userId) {
  const accountPath = "/v1/accounts/" + userId;
  const [account, health] = await Promise.all([
    coreRequest(env, "GET", accountPath),
    coreRequest(env, "GET", "/v1/health"),
  ]);
  if (account.status >= 500 || account.status === 502) {
    return { status: 503, data: { error: "core_unavailable" } };
  }
  if (account.status === 403) return { status: 403, data: { error: "self_user_configuration_mismatch" } };
  const accountData = account.status >= 200 && account.status < 300 ? account.data : {};
  let catchData = {};
  let authData = {};
  if (accountData.connected) {
    const caught = await coreRequest(env, "GET", accountPath + "/catch");
    if (caught.status >= 200 && caught.status < 300) catchData = caught.data;
  } else {
    const pending = await coreRequest(env, "GET", accountPath + "/connect/status");
    if (pending.status >= 200 && pending.status < 300) authData = pending.data;
  }
  return {
    status: 200,
    data: {
      connected: accountData.connected === true,
      session_saved: accountData.session_saved === true,
      account_status: typeof accountData.status === "string" ? accountData.status : "not_connected",
      auth_pending: authData.status === "pending",
      auth_stage: authData.status === "pending" && ["code", "password"].includes(authData.stage) ? authData.stage : null,
      enabled: catchData.enabled === true,
      execution_ready: catchData.execution_ready === true,
      catch_enable_approved: env.SELF_USER_CATCH_ENABLE_APPROVED === "true",
      core_status: health.status >= 200 && health.status < 300 ? "online" : "unavailable",
      metrics_available: false,
      masked_phone: null,
      links: {
        messenger: safeHttpsUrl(env.SELF_USER_MESSENGER_URL),
        channel: safeHttpsUrl(env.SELF_USER_CHANNEL_URL),
        group: safeHttpsUrl(env.SELF_USER_GROUP_URL),
      },
    },
  };
}

export async function handleSelfUserMiniAppApi(request, env) {
  if (request.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405);
  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  if (!contentType.startsWith("application/json")) return jsonResponse({ error: "unsupported_media_type" }, 415);
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > 8192) return jsonResponse({ error: "request_too_large" }, 413);
  let raw;
  try { raw = await request.arrayBuffer(); } catch { return jsonResponse({ error: "invalid_request" }, 400); }
  if (raw.byteLength > 8192) return jsonResponse({ error: "request_too_large" }, 413);
  let body;
  try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { return jsonResponse({ error: "invalid_request" }, 400); }
  const verified = await verifyTelegramWebAppInitData(body?.initData, env.TELEGRAM_BOT_TOKEN);
  if (!selfUserEnabled(env) || !verified || verified.userId !== env.OWNER_TELEGRAM_ID) {
    return jsonResponse({ error: "access_denied", message: "Access Denied" }, 403);
  }
  const userId = verified.userId;
  const action = body?.action;
  if (action === "status" || action === "stats") {
    const snapshot = await getMiniAppSnapshot(env, userId);
    return jsonResponse(snapshot.data, snapshot.status);
  }
  const accountPath = "/v1/accounts/" + userId;
  let result;
  if (action === "connect:start") {
    const phone = body.phone;
    if (typeof phone !== "string" || !/^\+[1-9][0-9]{7,14}$/.test(phone.trim())) {
      return jsonResponse({ error: "invalid_phone" }, 400);
    }
    result = await coreRequest(env, "POST", accountPath + "/connect", { phone: phone.trim() });
  } else if (action === "connect:code") {
    if (typeof body.code !== "string" || !/^\d{4,8}$/.test(body.code.trim())) {
      return jsonResponse({ error: "invalid_telegram_code" }, 400);
    }
    result = await coreRequest(env, "POST", accountPath + "/connect/code", { code: body.code.trim() });
  } else if (action === "connect:password") {
    if (typeof body.password !== "string" || !body.password || body.password.length > 256) {
      return jsonResponse({ error: "invalid_2fa_password" }, 400);
    }
    result = await coreRequest(env, "POST", accountPath + "/connect/password", { password: body.password });
  } else if (action === "connect:cancel") {
    result = await coreRequest(env, "POST", accountPath + "/connect/cancel");
  } else if (action === "restart" || action === "recover") {
    result = await coreRequest(env, "POST", accountPath + "/reconnect");
  } else if (action === "catch:off") {
    result = await coreRequest(env, "PUT", accountPath + "/catch", { enabled: false });
  } else if (action === "catch:on") {
    if (env.SELF_USER_CATCH_ENABLE_APPROVED !== "true") {
      return jsonResponse({ error: "catch_control_locked" }, 423);
    }
    result = await coreRequest(env, "PUT", accountPath + "/catch", { enabled: true });
  } else {
    return jsonResponse({ error: "unsupported_action" }, 400);
  }
  if (result.status < 200 || result.status >= 300) {
    const allowed = new Set([
      "invalid_phone", "invalid_telegram_code", "invalid_2fa_password",
      "telegram_account_not_connected", "catch_controller_not_configured",
      "telegram_auth_flow_not_configured", "authorization_already_pending",
      "authorized_session_not_found", "reauthorization_required",
      "execution_runtime_not_configured", "telegram_connection_failed",
      "self_user_account_mismatch", "core_not_configured",
    ]);
    const error = allowed.has(result.data?.detail) ? result.data.detail
      : allowed.has(result.data?.error) ? result.data.error
      : result.status === 409 ? "conflict"
      : result.status >= 500 ? "core_unavailable" : "request_failed";
    return jsonResponse({ error }, result.status);
  }
  const snapshot = await getMiniAppSnapshot(env, userId);
  return jsonResponse({ status: result.data?.status || "ok", snapshot: snapshot.data });
}

export function selfUserMiniAppPage() {
  return new Response(PAGE, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store, max-age=0",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
    },
  });
}
