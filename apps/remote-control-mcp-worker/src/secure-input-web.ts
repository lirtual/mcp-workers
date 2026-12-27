import { escapeHtml, renderPage } from "@mcp-workers/ui";
import { clerkScriptSources, clerkConnectSources, clerkFrameSources, clerkWorkerSources, clerkBrowserSdk, clerkOwnerSignInUrl, clerkOwnerConfigured, clerkOwnerOrigin, verifyClerkOwnerSubject, type ClerkOwnerConfig } from "./clerk-owner-session.ts";
import { validateSecureInputSecret, MAX_SECURE_INPUT_BYTES } from "./secure-input.ts";

const ROUTE = /^\/secure-input\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:\/(details|submit|cancel))?$/;
const MAX_BODY = 65_536;
const headers = {
  "cache-control": "no-store, max-age=0", "pragma": "no-cache",
  "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
  "x-frame-options": "DENY", "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};
const json = (body: object, status = 200) => Response.json(body, { status, headers });
const exact = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).sort().join(",") === [...keys].sort().join(",");
const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

async function boundedJson(request: Request): Promise<unknown> {
  const length = Number(request.headers.get("content-length"));
  if (Number.isFinite(length) && length > MAX_BODY) throw new Error("oversize");
  if (!request.body) throw new Error("missing");
  const reader = request.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) throw new Error("oversize");
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}
function nonce(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

function page(requestId: string, config: ClerkOwnerConfig): Response {
  const token = nonce();
  const script = `
const requestId = ${JSON.stringify(requestId)};
const form = document.getElementById("secure-form"), field = document.getElementById("secret");
const submit = document.getElementById("submit"), status = document.getElementById("status");
const cancel = document.getElementById("cancel");
const hiddenInputSupported = typeof CSS !== "undefined" && typeof CSS.supports === "function" &&
  CSS.supports("-webkit-text-security", "disc");
let busy = false, inputAttempted = false, reviewed = null;
let formFields = [], fieldDeclaration = null;
function renderFields(target, presentation) {
  const fields = target.kind === "task_process" && Array.isArray(target.fields) ? target.fields : null;
  const declaration = fields ? JSON.stringify([fields, presentation?.placeholders]) : null;
  if (declaration === fieldDeclaration) return;
  clearValues();
  fieldDeclaration = declaration;
  formFields = [];
  document.getElementById("single-value").hidden = !!fields;
  const container = document.getElementById("form-fields");
  container.replaceChildren();
  if (!fields) return;
  for (const entry of fields) {
    const label = document.createElement("label"), input = document.createElement("input");
    input.className = "field";
    input.id = "field-" + entry.id;
    label.htmlFor = input.id;
    label.textContent = entry.label;
    input.type = entry.type;
    input.placeholder = presentation?.placeholders?.[entry.id] ?? "";
    input.required = true;
    input.disabled = true;
    input.autocomplete = "off";
    input.autocapitalize = "off";
    input.spellcheck = false;
    container.append(label, input);
    formFields.push({ id: entry.id, input });
  }
}
function clearValues() {
  field.value = "";
  for (const { input } of formFields) input.value = "";
}
function canHideInput() { return fieldDeclaration !== null || hiddenInputSupported; }
function formValue() {
  if (fieldDeclaration === null) return field.value;
  if (formFields.some(({input}) => !input.value.trim() || input.value.includes(String.fromCharCode(0)))) return null;
  return JSON.stringify(Object.fromEntries(formFields.map(({id, input}) => [id, input.value])));
}
function text(id, value) { document.getElementById(id).textContent = value == null ? "—" : String(value); }
function describeTarget(target) {
  if (!target || typeof target.kind !== "string") return "Unsupported target";
  if (target.kind === "github_repository_secret" || target.kind === "github_repository_variable") {
    const kind = target.kind.endsWith("_variable") ? "Variable" : "Secret";
    return "GitHub repository " + kind + " · " + target.repository + " · " + target.name;
  }
  if (target.kind === "github_environment_secret" || target.kind === "github_environment_variable") {
    const kind = target.kind.endsWith("_variable") ? "Variable" : "Secret";
    return "GitHub environment " + kind + " · " + target.repository + " · " + target.environment + " · " + target.name;
  }
  if (target.kind === "cloudflare_worker_secret") {
    if (target.mode !== "deploy" && target.mode !== "version") return "Unsupported target";
    return "Cloudflare Secret · " + target.worker_name + " · " + target.environment + " · " + target.name;
  }
  return "Unsupported target";
}
function effectAndRecovery(target) {
  if (target.kind === "task_process") return "";
  if (target.kind === "github_repository_variable" || target.kind === "github_environment_variable")
    return "Replaces the current value, if any.";
  if (target.kind === "github_repository_secret" || target.kind === "github_environment_secret")
    return "Replaces the current secret, if any. Its prior value cannot be read back.";
  if (target.kind === "cloudflare_worker_secret" && target.mode === "deploy")
    return "The prior secret cannot be read back.";
  if (target.kind === "cloudflare_worker_secret" && target.mode === "version")
    return "Creates an inactive version without deploying. The prior secret cannot be read back.";
  return "Unsupported target.";
}
function actionLabel(value) {
  const target = value.target;
  if (target.kind === "task_process") return "Submit";
  if (target.kind === "cloudflare_worker_secret" && target.mode === "deploy") return "Set secret & deploy";
  if (target.kind === "cloudflare_worker_secret" && target.mode === "version") return "Set secret";
  if (target.kind === "github_repository_variable" || target.kind === "github_environment_variable")
    return "Set variable";
  if (target.kind === "github_repository_secret" || target.kind === "github_environment_secret")
    return "Set secret";
  return "";
}
let expiryTimer, needsStatus = false, checkingDelivery = false;
const isTerminal = () => ["succeeded", "failed", "cancelled", "expired"].includes(reviewed?.state);
const refreshButton = document.getElementById("refresh");
function isExpired() {
  return reviewed && reviewed.state === "pending" && (!Number.isFinite(reviewed.expires_at) || Date.now() >= reviewed.expires_at);
}
function updateControls() {
  const pending = reviewed?.state === "pending";
  const expired = isExpired();
  const canSubmit = pending && !expired && !busy && !inputAttempted && !needsStatus && canHideInput() && !!actionLabel(reviewed);
  form.hidden = !pending || expired;
  field.disabled = !canSubmit || fieldDeclaration !== null;
  for (const { input } of formFields) input.disabled = !canSubmit;
  submit.disabled = !canSubmit;
  cancel.disabled = !pending || expired || busy || needsStatus;
  refreshButton.disabled = busy;
  refreshButton.hidden = !reviewed || busy || checkingDelivery || isTerminal() || (pending && !inputAttempted && !needsStatus);
  document.getElementById("pending-info").hidden = !pending || expired;
  document.getElementById("target-summary").hidden = !pending || expired || (reviewed.target.kind === "task_process" && reviewed.execution.grant_type === "session");
  document.getElementById("purpose").hidden = !reviewed || (isTerminal() && reviewed.state !== "succeeded") || expired;
  document.getElementById("expiry-warning").hidden = !pending || expired || reviewed.expires_at - Date.now() > 120000;
  if (!pending || expired) clearValues();
  if (expired) {
    if (!inputAttempted && !busy) status.textContent = "Request expired. Ask for a new request if needed.";
  }
}
function scheduleExpiry() {
  clearTimeout(expiryTimer);
  if (reviewed?.state === "pending" && !isExpired()) {
    const remaining = reviewed.expires_at - Date.now();
    expiryTimer = setTimeout(() => { updateControls(); scheduleExpiry(); }, remaining > 120000 ? remaining - 120000 : remaining);
  }
}
function showState(value) {
  if (reviewed) { reviewed.state = value.state; reviewed.error_code = value.error_code; }
  needsStatus = false;
  if (value.state === "pending" && !canHideInput()) {
    status.textContent = "This browser cannot hide secure input. Use the Owner CLI or a supported browser; no input was sent.";
  } else if (value.state === "pending" && inputAttempted) {
    status.textContent = "Request still pending. Do not submit again; check the original ChatGPT request.";
  } else if (value.state === "pending") {
    status.textContent = "";
  }
  if (value.state === "accepted" || value.state === "running") status.textContent = "Input submitted once. Waiting for the target Agent.";
  if (value.state === "unknown") status.textContent = "Outcome uncertain. Do not submit again; check the original ChatGPT request.";
  if (value.state === "succeeded") {
    const process = reviewed.target.kind === "task_process";
    text("purpose", process ? "Input received" : "Operation completed");
    status.textContent = "You can close this page.";
  }
  if (value.state === "failed") status.textContent = value.error_code === "target_changed"
    ? "The target connection changed. No input was delivered to the target. Ask ChatGPT for a new request."
    : "The target Agent reported failure. Check the original request before recovery.";
  if (value.state === "cancelled") status.textContent = "Request cancelled. Ask ChatGPT for a new request if needed.";
  if (value.state === "expired") status.textContent = "Request expired. Ask ChatGPT for a new request if still needed.";
  if (checkingDelivery && !isTerminal()) status.textContent = "Checking delivery status. Do not submit again.";
  updateControls();
  scheduleExpiry();
}
async function ownerPost(action, body, signal, deadline, onDispatch) {
  // Clerk Session JWTs are short-lived; request the current token on each action.
  const ownerToken = window.Clerk.session ? await window.Clerk.session.getToken() : null;
  if (!ownerToken) throw new Error("Owner sign-in unavailable.");
  if (signal.aborted || Date.now() >= deadline || (action !== "details" && isExpired()))
    throw new Error("Request no longer eligible.");
  if (onDispatch) onDispatch();
  return fetch("/secure-input/" + requestId + "/" + action, {
    method: "POST", cache: "no-store", credentials: "omit", redirect: "manual", signal,
    headers: { authorization: "Bearer " + ownerToken, "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}
async function details(signal, deadline) {
  const response = await ownerPost("details", {}, signal, deadline);
  if (response.status === 401) throw new Error("Owner authorization failed.");
  if (!response.ok) throw new Error("Request unavailable.");
  return await response.json();
}
async function refresh(timeout) { renderDetails(await bounded(details, timeout)); }
async function followDelivery() {
  checkingDelivery = true;
  updateControls();
  status.textContent = "Checking delivery status. Do not submit again.";
  const deadline = Date.now() + 15000;
  try {
    for (const delay of [0, 1000, 2000, 4000, 4000]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try { await refresh(remaining); } catch { needsStatus = true; break; }
      if (isTerminal()) return;
    }
  } finally {
    checkingDelivery = false; busy = false;
    if (!isTerminal()) status.textContent = "Outcome uncertain. Do not submit again; check status or the original ChatGPT request.";
    updateControls();
  }
}
function renderDetails(value) {
  reviewed = value;
  renderFields(value.target, value.presentation);
  text("purpose", value.purpose);
  const process = value.target.kind === "task_process";
  text("target", process ? "" : describeTarget(value.target));
  document.getElementById("target").hidden = process;
  const showDevice = process && value.execution.grant_type !== "session";
  text("execution", showDevice ? (value.device_name || value.execution.device_id) : "");
  document.getElementById("execution").hidden = !showDevice;
  text("single-label", process ? (value.presentation?.label ?? "Value") : "Value");
  field.placeholder = process ? (value.presentation?.placeholders?.[value.target.name] ?? "") : "";
  const principal = value.provider_principal;
  const account = value.target.kind === "cloudflare_worker_secret" ? value.target.account_id : "";
  const identity = account ? (principal?.account_name?.trim() || account) : principal?.identity;
  text("principal", identity || "");
  document.getElementById("principal-row").hidden = !identity;
  const effect = effectAndRecovery(value.target);
  text("effect", effect);
  document.getElementById("effect").hidden = !effect;
  text("submit", actionLabel(value) || "Submit");
  submit.type = value.is_production ? "button" : "submit";
  text("expires", new Date(value.expires_at).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit",second:"2-digit"}));
  showState(value);
}
const signinPanel = document.getElementById("signin-panel");
const recovery = document.getElementById("recovery");
async function bounded(action, timeout = 15000) {
  const controller = new AbortController(), deadline = Date.now() + timeout;
  let timer;
  try {
    return await Promise.race([new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error("Check timed out.")); }, timeout);
    }), action(controller.signal, deadline)]);
  } finally { clearTimeout(timer); }
}
async function checkOwner() {
  try {
    if (!window.Clerk) {
      await bounded(() => new Promise((resolve, reject) => {
        const sdk = document.getElementById("clerk-sdk");
        sdk.addEventListener("load", resolve, { once: true });
        sdk.addEventListener("error", reject, { once: true });
        if (window.Clerk) resolve();
      }));
    }
    if (!window.Clerk) throw new Error("Owner sign-in unavailable.");
    await bounded(() => window.Clerk.load());
    if (window.Clerk.isSignedIn === false && !window.Clerk.session) {
      signinPanel.hidden = false;
      status.textContent = "Sign in to continue.";
      return;
    }
    if (window.Clerk.isSignedIn !== true || !window.Clerk.session) throw new Error("Owner session unavailable.");
    await refresh();
    document.getElementById("details").hidden = false;
  } catch (error) {
    status.textContent = error?.message === "Owner authorization failed."
      ? "Owner authorization failed. Check the configured Owner account and retry. This page has not submitted input."
      : "Unable to verify Owner session or load request. This page has not submitted input.";
    recovery.hidden = false;
  }
}
void checkOwner();
document.addEventListener("visibilitychange", () => { updateControls(); scheduleExpiry(); });
async function submitInput(explicitAction) {
  updateControls();
  if (submit.disabled) return;
  const value = formValue();
  if (value === null || !value.trim()) { status.textContent = "Complete every required field."; return; }
  if (fieldDeclaration !== null && new TextEncoder().encode(value).byteLength > ${MAX_SECURE_INPUT_BYTES}) {
    status.textContent = "Combined input exceeds the delivery limit."; return;
  }
  // Only activating the displayed operation button authorizes production.
  // Implicit form submission never grants production authorization.
  if (reviewed.is_production && !explicitAction) return;
  const productionAuthorized = reviewed.is_production === true && explicitAction;
  clearValues(); busy = true; inputAttempted = true; needsStatus = true;
  updateControls();
  status.textContent = "Submitting…";
  let dispatched = false;
  try {
    const [response, result] = await bounded(async (signal, deadline) => {
      const response = await ownerPost("submit", { secret: value, target_confirmed: true, production_authorized: productionAuthorized },
        signal, deadline, () => { dispatched = true; });
      return [response, await response.json()];
    });
    if (!response.ok) {
      if (fieldDeclaration !== null && response.status === 400 && result.error === "input_rejected") {
        dispatched = false; inputAttempted = false; needsStatus = false;
        status.textContent = "Input rejected before delivery. Complete the form again.";
        return;
      }
      status.textContent = "Submission not confirmed. Do not retry; check the original request.";
      if (response.status === 410 && result.error === "expired") showState({ state: "expired" });
      else if (response.status === 409 && result.error === "target_changed") showState({ state: "failed", error_code: "target_changed" });
      else if (result.state === "unknown") showState(result);
      return;
    }
    showState(result);
  } catch {
    status.textContent = dispatched
      ? "Response lost; outcome may be unknown. Do not retry."
      : "Input not submitted. Check status or reopen the request if still pending.";
  } finally {
    if (!dispatched || isTerminal()) { busy = false; updateControls(); }
    else void followDelivery();
  }
}
form.addEventListener("submit", event => {
  event.preventDefault();
  if (!reviewed?.is_production) return submitInput(false);
});
submit.addEventListener("click", () => {
  if (reviewed?.is_production) return submitInput(true);
});
cancel.addEventListener("click", async () => {
  updateControls();
  if (cancel.disabled) return;
  clearValues(); busy = true; inputAttempted = true; needsStatus = true;
  updateControls();
  let dispatched = false;
  status.textContent = "Cancelling…";
  try {
    const [response, result] = await bounded(async (signal, deadline) => {
      const response = await ownerPost("cancel", {}, signal, deadline, () => { dispatched = true; });
      return [response, await response.json()];
    });
    if (!response.ok) {
      status.textContent = "Cancellation not confirmed. Check the original request.";
      if (response.status === 410 && result.error === "expired") showState({ state: "expired" });
      else if (response.status === 409 && result.error === "already_consumed") {
        try { await refresh(); } catch { /* keep the safe fallback */ }
      }
      return;
    }
    showState(result);
  } catch {
    status.textContent = dispatched
      ? "Cancellation outcome unknown. Check status or the original request."
      : "Cancellation not submitted. Check status or reopen the request if still pending.";
  } finally { busy = false; updateControls(); }
});
document.getElementById("refresh").addEventListener("click", async () => {
  if (busy || refreshButton.hidden) return;
  busy = true; updateControls();
  try { await refresh(); } catch { needsStatus = true; status.textContent = "Status is temporarily unavailable. Check again before taking action."; }
  finally { busy = false; updateControls(); }
});
  `;
  const body = renderPage({title:"RCA Secure Input", label:"Remote Control Agent", heading:"Secure Input", nonce:token, noReferrer:true,
    styles:`main>header{display:none} #target-summary p{margin:6px 0} #secret{-webkit-text-security:disc} #effect{font-size:.875rem} #refresh{margin-top:10px}
#purpose{font-size:clamp(19px,4vw,26px);line-height:1.4;letter-spacing:normal;font-weight:600;margin:0 0 12px}
#status{font-size:1rem;color:var(--fg)}
#expiry-warning{margin-bottom:10px}
#details{margin-top:12px}
#form-fields:not(:empty){margin-top:12px}
#form-fields label{display:block;margin:0 0 6px;line-height:1.5}
#form-fields .field{margin:0 0 12px}
#secret{margin:6px 0 12px}
#pending-info{margin:12px 0}
`,
    content:`
<section id="signin-panel" hidden><a class="button primary" id="signin" href="${escapeHtml(clerkOwnerSignInUrl("/secure-input/" + requestId))}">Sign in with Clerk</a></section>
<h1 id="purpose" hidden></h1>
<p id="status" class="status" role="status" aria-live="polite">Checking sign-in…</p>
<a class="button" id="recovery" hidden href="/secure-input/${requestId}">Retry check</a>
<section id="details" hidden>
<div id="target-summary"><p id="target"></p>
<p id="execution"></p>
<p id="principal-row" hidden><small>Account: </small><span id="principal"></span></p></div>
<div id="pending-info" hidden><p id="effect"></p>
<p id="expiry-warning" class="warning" hidden>Request expires soon (at <span id="expires"></span>).</p></div>
<form id="secure-form" hidden>
<div id="single-value"><label id="single-label" for="secret">Value</label>
<textarea class="field" id="secret" disabled autocomplete="off" autocapitalize="off" spellcheck="false" required></textarea></div>
<div id="form-fields"></div>
<div class="actions"><button class="button primary" id="submit" type="submit" disabled>Submit</button>
<button class="button" id="cancel" type="button" disabled>Cancel</button></div>
</form>
<button class="button" id="refresh" type="button" hidden>Check status</button>
</section>
<script id="clerk-sdk" async src="${clerkBrowserSdk}" crossorigin="anonymous" data-clerk-publishable-key="${escapeHtml(config.CLERK_PUBLISHABLE_KEY!)}"></script>
`, script});
  const csp = [
    "default-src 'none'", "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'",
    "form-action 'self'", "script-src 'self' 'nonce-" + token + "' " + clerkScriptSources,
    "connect-src 'self' " + clerkConnectSources, "style-src 'self' 'nonce-" + token + "'",
    "img-src 'self' data:", "font-src 'self'", "frame-src " + clerkFrameSources, "worker-src " + clerkWorkerSources,
  ].join("; ");
  return new Response(body, { headers: { ...headers, "content-type": "text/html; charset=utf-8",
    "content-security-policy": csp } });
}

export function isSecureInputPath(pathname: string): boolean {
  return ROUTE.test(pathname);
}

export async function handleSecureInput(
  request: Request, config: ClerkOwnerConfig, owner: DurableObjectStub,
): Promise<Response> {
  const match = ROUTE.exec(new URL(request.url).pathname);
  if (!match || !clerkOwnerConfigured(config)) {
    return new Response("Not found", { status: 404, headers });
  }
  const requestId = match[1]!, action = match[2];
  if (!action) {
    if (request.method !== "GET" || new URL(request.url).origin !== clerkOwnerOrigin) {
      return new Response("Not found", { status: 404, headers });
    }
    return page(requestId, config);
  }
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (new URL(request.url).origin !== clerkOwnerOrigin || request.headers.get("origin") !== clerkOwnerOrigin) return json({ error: "invalid_origin" }, 403);
  const subject = await verifyClerkOwnerSubject(request, config);
  if (!subject) return json({ error: "unauthorized" }, 401);
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
    return json({ error: "unsupported_media_type" }, 415);
  // Only the original personal Owner can exercise the legacy browser path.
  // Do not pass any other authenticated subject to the coordinator.
  const legacy = subject === config.CLERK_OWNER_USER_ID ? { owner_user_id: subject } : {};
  let body: unknown;
  try { body = await boundedJson(request); } catch { return json({ error: "bad_request" }, 400); }
  if (!isObject(body)) return json({ error: "bad_request" }, 400);
  if (action === "details" || action === "cancel") {
    if (!exact(body, [])) return json({ error: "bad_request" }, 400);
    try {
      const response = await owner.fetch("https://device.internal/secure-input/" + (action === "details" ? "status" : "cancel"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...legacy, request_id: requestId }),
      });
      const result = await response.json() as object;
      return json(result, response.status);
    } catch { return json({ error: "unavailable" }, 503); }
  }
  if (!exact(body, ["secret", "target_confirmed", "production_authorized"]) ||
      body.target_confirmed !== true || typeof body.production_authorized !== "boolean" ||
      !validateSecureInputSecret(body.secret)) {
    return json({ error: "bad_request" }, 400);
  }
  let secret = body.secret;
  try {
    const response = await owner.fetch("https://device.internal/secure-input/submit", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...legacy, request_id: requestId, secret,
        target_confirmed: body.target_confirmed, production_authorized: body.production_authorized }),
    });
    secret = "";
    body.secret = "";
    return json(await response.json() as object, response.status);
  } catch {
    secret = "";
    body.secret = "";
    return json({ request_id: requestId, state: "unknown", error_code: "execution_interrupted" }, 503);
  }
}
