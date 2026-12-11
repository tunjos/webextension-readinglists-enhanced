import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export const stores = ["chrome", "firefox", "edge"];

export async function uploadPackages(packages, version, report, send = uploadStore) {
  let ok = true;
  for (const { store, filename, file, hash } of packages) {
    const result = await send(store, { file, filename, version });
    report({ store, version, sha256: hash, ...result });
    if (result.status !== "validated") ok = false;
  }
  return ok;
}

class StoreError extends Error {
  constructor(message, status = "failed") {
    super(message);
    this.status = status;
  }
}

function required(env, name) {
  if (!env[name] || /[\r\n]/.test(env[name])) throw new StoreError(`Missing or invalid ${name}`);
  return env[name];
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const amoUploadId = value => uuid.test(value) || /^[a-f0-9]{32}$/i.test(value);
const amoApi = "https://addons.mozilla.org/api/v5/addons";

function amoToken(key, secret) {
  const iat = Math.floor(Date.now() / 1000);
  const encode = data => Buffer.from(JSON.stringify(data)).toString("base64url");
  const payload = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ iss: key, jti: randomUUID(), iat, exp: iat + 60 })}`;
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

function firefoxAuth(env) {
  const key = required(env, "AMO_API_KEY");
  const secret = required(env, "AMO_API_SECRET");
  return () => ({ Authorization: `JWT ${amoToken(key, secret)}` });
}

function firefoxUploadUrl(id, addon) {
  return `${amoApi}/upload/${id}/?${new URLSearchParams({ full_check: "true", addon })}`;
}

async function authenticationHint(store, response) {
  if (store === "chrome" && response.status === 403) {
    const { error } = await response.json().catch(() => ({})) || {};
    const details = Array.isArray(error?.details) ? error.details : [];
    if (details.some(detail => detail?.reason === "SERVICE_DISABLED")) {
      return "Enable the Chrome Web Store API in the Google Cloud project used by the service account.";
    }
    if (details.some(detail => detail?.reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT")) {
      return "Mint the access token with the https://www.googleapis.com/auth/chromewebstore scope.";
    }
    return "Check that the service account is linked to the publisher that owns CHROME_ITEM_ID, that CHROME_PUBLISHER_ID matches that publisher, and that the Chrome Web Store API is enabled.";
  }
  if (store === "firefox" && response.status === 401) {
    return "AMO rejected authentication. Check that AMO_API_KEY and AMO_API_SECRET are a current matching pair in the store-firefox environment.";
  }
  return "";
}

function storeRequest(store, fetcher) {
  return async (step, url, options, { write = false, json = true } = {}) => {
    let response;
    try {
      response = await fetcher(url, {
        ...options, redirect: "error", signal: AbortSignal.timeout(30_000)
      });
    } catch {
      throw new StoreError(`${step} timed out or could not be completed`, write ? "unknown" : "unavailable");
    }
    if (!response.ok) {
      const transient = response.status === 408 || response.status === 429 || response.status >= 500;
      const status = transient ? (write ? "unknown" : "unavailable") : "failed";
      const hint = await authenticationHint(store, response);
      throw new StoreError(`${step} returned HTTP ${response.status}.${hint ? " " + hint : ""}`, status);
    }
    if (!json) return response;
    try {
      return await response.json();
    } catch {
      throw new StoreError(`${step} returned an unreadable response`, write ? "unknown" : "unavailable");
    }
  };
}

export async function submitFirefoxVersion({ uploadId, version, env = process.env, fetcher = fetch }) {
  if (typeof uploadId !== "string" || !amoUploadId(uploadId)) throw new StoreError("Invalid Firefox upload ID");
  const addon = required(env, "AMO_ADDON");
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(addon)) throw new StoreError("AMO_ADDON must be a numeric ID or slug");
  const headers = firefoxAuth(env);
  const request = storeRequest("firefox", fetcher);

  const upload = await request("Firefox pre-submission validation", firefoxUploadUrl(uploadId, addon), { headers: headers() });
  if (upload?.submitted === true) {
    throw new StoreError("Firefox upload was already submitted. Check the version in AMO.");
  }
  if (upload?.processed !== true || upload.valid !== true || upload.submitted !== false ||
      upload.channel !== "listed" || upload.version !== version) {
    throw new StoreError("Firefox upload is not a validated, unsubmitted listed upload for this version");
  }

  try {
    const result = await request("Firefox version submission", `${amoApi}/addon/${encodeURIComponent(addon)}/versions/`, {
      method: "POST",
      headers: { ...headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ upload: uploadId })
    }, { write: true });
    if (result?.version !== version || !Number.isSafeInteger(result.id) || result.id <= 0) {
      throw new StoreError("Firefox returned an unexpected version response", "unknown");
    }
    return { status: "submitted", version, uploadId, versionId: result.id };
  } catch (err) {
    if (err instanceof StoreError && err.status === "unknown") {
      throw new StoreError(err.message.replace(/\.$/, "") + ". Check Manage Versions in AMO before retrying.", "unknown");
    }
    throw err;
  }
}

export async function uploadStore(store, { file, filename, version, env = process.env,
  fetcher = fetch, wait = sleep, attempts = 30 }) {
  let operation;
  const identifiers = () => ({
    operation,
    ...(store === "firefox" && operation ? { uploadId: operation } : {})
  });
  const request = storeRequest(store, fetcher);

  async function poll(check) {
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await wait(5000);
      try {
        if (await check()) return;
      } catch (err) {
        if (err.status !== "unavailable") throw err;
      }
    }
    throw new StoreError("Upload status did not settle; check the store before retrying", "unknown");
  }

  async function chrome() {
    const publisher = encodeURIComponent(required(env, "CHROME_PUBLISHER_ID"));
    const item = required(env, "CHROME_ITEM_ID");
    if (!/^[a-p]{32}$/.test(item)) throw new StoreError("Invalid CHROME_ITEM_ID");
    const headers = { Authorization: `Bearer ${required(env, "CHROME_ACCESS_TOKEN")}` };
    const resource = `publishers/${publisher}/items/${item}`;
    const api = "https://chromewebstore.googleapis.com";
    const status = step => request(step, `${api}/v2/${resource}:fetchStatus`, { headers });
    if ((await status("Chrome status check before upload")).lastAsyncUploadState === "IN_PROGRESS") {
      throw new StoreError("Chrome already has an upload in progress; check the dashboard");
    }
    operation = item;
    const result = await request("Chrome package upload", `${api}/upload/v2/${resource}:upload`, {
      method: "POST", headers: { ...headers, "Content-Type": "application/zip" }, body: file
    }, { write: true });
    function uploaded(state) {
      if (state === "SUCCEEDED") return true;
      if (state === "FAILED") throw new StoreError("Chrome rejected the upload");
      if (state === "IN_PROGRESS") return false;
      throw new StoreError("Chrome returned an unexpected upload state; check the dashboard", "unknown");
    }
    if (!uploaded(result?.uploadState)) {
      await poll(async () => {
        const { lastAsyncUploadState } = await status("Chrome upload status check");
        if (!lastAsyncUploadState || lastAsyncUploadState === "NOT_FOUND") return false;
        return uploaded(lastAsyncUploadState);
      });
    }
  }

  async function firefox() {
    const headers = firefoxAuth(env);
    const addon = required(env, "AMO_ADDON");
    const body = new FormData();
    body.set("channel", "listed");
    body.set("upload", new Blob([file], { type: "application/zip" }), filename);
    const result = await request("Firefox package upload", `${amoApi}/upload/`, {
      method: "POST", headers: headers(), body
    }, { write: true });
    if (!amoUploadId(result?.uuid)) throw new StoreError("Firefox did not return an upload ID", "unknown");
    operation = result.uuid;
    await poll(async () => {
      const result = await request("Firefox upload validation", firefoxUploadUrl(operation, addon), { headers: headers() });
      if (result.processed !== true) return false;
      if (result.valid !== true || result.version !== version || result.submitted !== false) {
        throw new StoreError("Firefox validation failed or returned an unexpected version or submission state");
      }
      return true;
    });
  }

  async function edge() {
    const product = required(env, "EDGE_PRODUCT_ID");
    if (!uuid.test(product)) throw new StoreError("Invalid EDGE_PRODUCT_ID");
    const headers = {
      Authorization: `ApiKey ${required(env, "EDGE_API_KEY")}`,
      "X-ClientID": required(env, "EDGE_CLIENT_ID")
    };
    const api = `https://api.addons.microsoftedge.microsoft.com/v1/products/${product}/submissions/draft/package`;
    const response = await request("Edge package upload", api, {
      method: "POST", headers: { ...headers, "Content-Type": "application/zip" }, body: file
    }, { write: true, json: false });
    const location = response.headers.get("location");
    const id = location?.split("/").at(-1);
    if (response.status !== 202 || !uuid.test(id)) {
      throw new StoreError("Edge did not return a package operation ID", "unknown");
    }
    operation = id;
    await poll(async () => {
      const result = await request("Edge upload status check", `${api}/operations/${operation}`, { headers });
      if (result.status === "Succeeded" && result.id === operation) return true;
      if (result.status === "Failed") throw new StoreError("Edge rejected the package");
      if (result.status === "InProgress") return false;
      throw new StoreError("Edge returned an unexpected package status", "unknown");
    });
  }

  try {
    if (!stores.includes(store)) throw new StoreError("Unknown store");
    await { chrome, firefox, edge }[store]();
    return { status: "validated", ...identifiers() };
  } catch (err) {
    // Do not log HTTP bodies or exception details that could contain credentials.
    return {
      status: err instanceof StoreError ? err.status : "unknown",
      ...identifiers(),
      message: err instanceof StoreError ? err.message : "Unexpected upload error; check the store before retrying"
    };
  }
}
