import test from "node:test";
import assert from "node:assert/strict";
import { submitFirefoxVersion, uploadPackages, uploadStore } from "../scripts/store-uploads.mjs";

const item = "a".repeat(32);
const product = "11111111-2222-3333-4444-555555555555";
const operation = "12345678-1234-1234-1234-123456789abc";
const env = {
  CHROME_PUBLISHER_ID: "publisher", CHROME_ITEM_ID: item, CHROME_ACCESS_TOKEN: "access",
  AMO_ADDON: "reading-lists", AMO_API_KEY: "issuer", AMO_API_SECRET: "private",
  EDGE_PRODUCT_ID: product, EDGE_CLIENT_ID: "client", EDGE_API_KEY: "private"
};
const args = {
  filename: "package.zip", file: Buffer.from("package"), version: "1.4.1",
  env, attempts: 2, wait: async () => {}
};

function mock(steps) {
  let calls = 0;
  const mismatches = [];
  return {
    async fetcher(url, options) {
      try {
        assert.ok(steps[calls], `Unexpected request: ${url}`);
        assert.equal(options.redirect, "error");
        return await steps[calls++](new URL(url), options);
      } catch (err) {
        mismatches.push(err);
        throw err;
      }
    },
    verify() {
      assert.deepEqual(mismatches, []);
      assert.equal(calls, steps.length);
    }
  };
}

test("Chrome uploads a ZIP and polls the async result without publishing", async () => {
  const status = (url, options) => {
    assert.equal(url.host, "chromewebstore.googleapis.com");
    assert.equal(url.pathname, `/v2/publishers/publisher/items/${item}:fetchStatus`);
    assert.equal(options.method, undefined);
    assert.equal(options.headers.Authorization, "Bearer access");
  };
  const api = mock([
    (url, options) => {
      status(url, options);
      return Response.json({});
    },
    (url, options) => {
      assert.equal(url.host, "chromewebstore.googleapis.com");
      assert.equal(url.pathname, `/upload/v2/publishers/publisher/items/${item}:upload`);
      assert.equal(options.method, "POST");
      assert.equal(options.body, args.file);
      assert.equal(options.headers.Authorization, "Bearer access");
      return Response.json({ uploadState: "IN_PROGRESS" });
    },
    (url, options) => {
      status(url, options);
      return Response.json({ lastAsyncUploadState: "SUCCEEDED" });
    }
  ]);
  assert.deepEqual(await uploadStore("chrome", { ...args, ...api }), { status: "validated", operation: item });
  api.verify();
});

test("Chrome requires a short-lived access token before contacting the store", async () => {
  const api = mock([]);
  const result = await uploadStore("chrome", { ...args, ...api, env: {
    ...args.env, CHROME_ACCESS_TOKEN: "", CHROME_REFRESH_TOKEN: "legacy"
  } });
  assert.equal(result.status, "failed");
  assert.match(result.message, /CHROME_ACCESS_TOKEN/);
  api.verify();
});

test("Firefox validates the listed upload against the existing add-on without creating a version", async () => {
  const uploadId = operation.replaceAll("-", "");
  const api = mock([
    (url, options) => {
      assert.equal(url.href, "https://addons.mozilla.org/api/v5/addons/upload/");
      assert.equal(options.method, "POST");
      assert.equal(options.body.get("channel"), "listed");
      assert.equal(options.body.get("upload").name, args.filename);
      const [header, payload] = options.headers.Authorization.replace(/^JWT /, "").split(".");
      assert.equal(JSON.parse(Buffer.from(header, "base64url")).alg, "HS256");
      assert.equal(JSON.parse(Buffer.from(payload, "base64url")).iss, "issuer");
      return Response.json({ uuid: uploadId, processed: false });
    },
    (url, options) => {
      assert.equal(url.pathname, `/api/v5/addons/upload/${uploadId}/`);
      assert.equal(url.searchParams.get("full_check"), "true");
      assert.equal(url.searchParams.get("addon"), env.AMO_ADDON);
      assert.equal(options.method, undefined);
      return Response.json({ processed: true, valid: true, submitted: false, version: args.version });
    }
  ]);
  assert.deepEqual(await uploadStore("firefox", { ...args, ...api }),
    { status: "validated", operation: uploadId, uploadId });
  api.verify();
});

test("Edge checks package operation status using a fixed origin and never submits", async () => {
  const api = mock([
    (url, options) => {
      assert.equal(url.href, `https://api.addons.microsoftedge.microsoft.com/v1/products/${product}/submissions/draft/package`);
      assert.equal(options.method, "POST");
      assert.equal(options.headers["X-ClientID"], "client");
      return new Response(null, { status: 202, headers: { Location: `https://example.org/${operation}` } });
    },
    (url, options) => {
      assert.equal(url.host, "api.addons.microsoftedge.microsoft.com");
      assert.ok(url.pathname.endsWith(`/draft/package/operations/${operation}`));
      assert.equal(options.method, undefined);
      return Response.json({ id: operation, status: "Succeeded" });
    }
  ]);
  assert.deepEqual(await uploadStore("edge", { ...args, ...api }), { status: "validated", operation });
  api.verify();
});

test("validation failures are reported without exposing API response bodies", async () => {
  const api = mock([
    () => Response.json({ uuid: operation }),
    () => Response.json({ processed: true, valid: false, validation: { messages: ["private"] } })
  ]);
  const result = await uploadStore("firefox", { ...args, ...api });
  assert.equal(result.status, "failed");
  assert.equal(result.operation, operation);
  assert.equal(result.uploadId, operation);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  api.verify();
});

test("Chrome reports the pre-upload status failure and an allowlisted Google API hint", async () => {
  const api = mock([(url, options) => {
    assert.match(url.pathname, /:fetchStatus$/);
    assert.equal(options.method, undefined);
    return Response.json({
      error: { message: "private", details: [{ reason: "SERVICE_DISABLED", metadata: { secret: "private" } }] }
    }, { status: 403 });
  }]);
  const result = await uploadStore("chrome", { ...args, ...api });
  assert.equal(result.status, "failed");
  assert.equal(result.operation, undefined);
  assert.match(result.message, /Chrome status check before upload returned HTTP 403.*Enable the Chrome Web Store API/);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  api.verify();
});

test("Firefox reports an authentication failure before an upload ID is returned", async () => {
  const api = mock([(url, options) => {
    assert.equal(url.pathname, "/api/v5/addons/upload/");
    assert.equal(options.method, "POST");
    return Response.json({ detail: "private" }, { status: 401 });
  }]);
  const result = await uploadStore("firefox", { ...args, ...api });
  assert.equal(result.status, "failed");
  assert.equal(result.operation, undefined);
  assert.match(result.message, /Firefox package upload returned HTTP 401.*AMO_API_KEY and AMO_API_SECRET/);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  api.verify();
});

test("an uncertain upload is not retried and a polling timeout retains the operation ID", async () => {
  let posts = 0;
  const uncertain = await uploadStore("edge", { ...args, fetcher: async () => {
    posts++;
    throw new Error("private");
  } });
  assert.equal(posts, 1);
  assert.equal(uncertain.status, "unknown");
  assert.doesNotMatch(JSON.stringify(uncertain), /private/);

  const api = mock([
    () => new Response(null, { status: 202, headers: { Location: operation } }),
    () => new Response(null, { status: 503 }),
    () => Response.json({ id: operation, status: "InProgress" })
  ]);
  const pending = await uploadStore("edge", { ...args, ...api });
  assert.equal(pending.status, "unknown");
  assert.equal(pending.operation, operation);
  api.verify();
});

test("a failed store does not prevent other stores from uploading", async () => {
  const packages = ["chrome", "firefox", "edge"].map(store => ({
    store, filename: `${store}.zip`, file: args.file, hash: store + "-hash"
  }));
  const reports = [];
  const ok = await uploadPackages(packages, args.version, result => reports.push(result),
    async (store, { version }) => {
      assert.equal(version, args.version);
      return { status: store === "chrome" ? "failed" : "validated" };
    });
  assert.equal(ok, false);
  assert.deepEqual(reports.map(({ store, status }) => [store, status]),
    [["chrome", "failed"], ["firefox", "validated"], ["edge", "validated"]]);
});

const validatedUpload = { processed: true, valid: true, submitted: false, channel: "listed", version: args.version };

test("Firefox submission uses the validated upload ID without re-uploading the ZIP", async () => {
  const uploadId = operation.replaceAll("-", "");
  let firstToken;
  const api = mock([
    (url, options) => {
      assert.equal(url.origin, "https://addons.mozilla.org");
      assert.equal(url.pathname, `/api/v5/addons/upload/${uploadId}/`);
      assert.equal(url.searchParams.get("full_check"), "true");
      assert.equal(url.searchParams.get("addon"), env.AMO_ADDON);
      assert.equal(options.method, undefined);
      firstToken = options.headers.Authorization;
      return Response.json(validatedUpload);
    },
    (url, options) => {
      assert.equal(url.origin, "https://addons.mozilla.org");
      assert.equal(url.pathname, `/api/v5/addons/addon/${env.AMO_ADDON}/versions/`);
      assert.equal(options.method, "POST");
      assert.equal(options.headers["Content-Type"], "application/json");
      assert.match(options.headers.Authorization, /^JWT /);
      assert.notEqual(options.headers.Authorization, firstToken);
      assert.deepEqual(JSON.parse(options.body), { upload: uploadId });
      return Response.json({ id: 123, version: args.version }, { status: 201 });
    }
  ]);
  assert.deepEqual(await submitFirefoxVersion({ ...args, ...api, uploadId }),
    { status: "submitted", version: args.version, uploadId, versionId: 123 });
  api.verify();
});

test("Firefox does not submit a mismatched, unlisted, unvalidated, or already submitted upload", async () => {
  for (const invalid of [
    { version: "1.4.0" }, { channel: "unlisted" }, { processed: false },
    { valid: false }, { submitted: true }
  ]) {
    const api = mock([() => Response.json({ ...validatedUpload, ...invalid })]);
    await assert.rejects(submitFirefoxVersion({ ...args, ...api, uploadId: operation }),
      /not a validated, unsubmitted listed upload|already submitted/);
    api.verify();
  }
  const api = mock([]);
  await assert.rejects(submitFirefoxVersion({ ...args, ...api, uploadId: "../invalid" }), /Invalid Firefox upload ID/);
  api.verify();
});

test("Firefox tells the maintainer to check AMO after an uncertain submission, without retrying", async () => {
  const api = mock([
    () => Response.json(validatedUpload),
    () => Response.json({ detail: "private" }, { status: 503 })
  ]);
  await assert.rejects(submitFirefoxVersion({ ...args, ...api, uploadId: operation }), err => {
    assert.equal(err.status, "unknown");
    assert.match(err.message, /Firefox version submission returned HTTP 503.*Check Manage Versions/);
    assert.doesNotMatch(err.message, /private/);
    return true;
  });
  api.verify();
});
