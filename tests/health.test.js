import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, readFileSync, readdirSync, unlinkSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Integration-ish: boot the real server on a random port, hit /api/health,
// verify advertisement file lifecycle, kill, verify cleanup.

const PORT = String(3500 + Math.floor(Math.random() * 400));
const OAUTH_PORT = String(10532 + Math.floor(Math.random() * 400));
const FAKE_HOME = mkdtempSync(join(tmpdir(), "ima2-test-home-"));

// The spawned server writes into the real generated/ directory (the path is
// fixed to server.js's own folder), so a successful /api/generate here leaves a
// fake image in the production gallery. Remove exactly what this run created.
const TEST_STARTED_AT = Date.now();
const TEST_PROMPTS = new Set(["test moderation forwarding"]);
function removeTestGenerated() {
  const dir = join(process.cwd(), "generated");
  let names;
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    let meta;
    try { meta = JSON.parse(readFileSync(join(dir, name), "utf8")); } catch { continue; }
    if (!TEST_PROMPTS.has(meta?.prompt) || !(meta?.createdAt >= TEST_STARTED_AT)) continue;
    const media = name.slice(0, -".json".length);
    for (const target of [
      join(dir, name),
      join(dir, media),
      join(dir, ".thumbs", media + ".thumb.webp"),
      join(dir, ".thumbs", media + ".web.webp"),
    ]) {
      try { unlinkSync(target); } catch {}
    }
  }
}
// 1x1 transparent PNG — the Images API route transcodes it, so it must decode.
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const HEALTH_TIMEOUT = process.platform === "win32" ? 30000 : 8000;

async function waitForHealth(base, timeoutMs = HEALTH_TIMEOUT) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(500) });
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not become healthy");
}

describe("Server: /api/health + advertisement", () => {
  let child;
  let childStderr = "";
  let oauthServer;
  let lastOAuthPayload = null;
  let lastImagesPayload = null;

  before(async () => {
    oauthServer = createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/responses") {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          lastOAuthPayload = JSON.parse(body);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            output: [{ type: "image_generation_call", result: "aGVsbG8=" }],
            usage: { total_tokens: 1 },
          }));
        });
        return;
      }
      if (req.method === "POST" && req.url === "/v1/images/generations") {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          lastImagesPayload = JSON.parse(body);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            background: "transparent",
            output_format: "png",
            quality: "medium",
            size: "1254x1254",
            data: [{ b64_json: TINY_PNG_B64, generation_id: "gen_test" }],
            usage: { total_tokens: 1 },
          }));
        });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "gpt-5.5" }] }));
        return;
      }
      if (req.method === "GET" && req.url === "/admin/") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise((resolve) => oauthServer.listen(Number(OAUTH_PORT), "127.0.0.1", resolve));

    child = spawn("node", ["server.js"], {
      env: {
        ...process.env,
        PORT,
        OAUTH_PORT,
        HOME: FAKE_HOME,
        USERPROFILE: FAKE_HOME,
        IMA2_NO_OAUTH_PROXY: "1",
      },
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    // drain stderr to surface boot errors if test hangs
    child.stderr.on("data", (d) => {
      childStderr += d.toString();
      if (process.env.DEBUG_TEST) process.stderr.write(d);
    });
    try {
      await waitForHealth(`http://localhost:${PORT}`);
    } catch (err) {
      process.stderr.write(`\n[server stderr on health-timeout]\n${childStderr}\n`);
      throw err;
    }
  });

  after(async () => {
    if (child && !child.killed) {
      child.kill("SIGTERM");
      await new Promise((r) => child.on("exit", r));
    }
    if (oauthServer) {
      await new Promise((resolve) => oauthServer.close(resolve));
    }
    try { rmSync(FAKE_HOME, { recursive: true, force: true }); } catch {}
    removeTestGenerated();
  });

  it("GET /api/health returns expected shape", async () => {
    const r = await fetch(`http://localhost:${PORT}/api/health`);
    assert.strictEqual(r.status, 200);
    assert.match(r.headers.get("cache-control") || "", /no-store/);
    const body = await r.json();
    assert.strictEqual(body.ok, true);
    assert.ok(typeof body.version === "string");
    assert.strictEqual(body.provider, "oauth");
    assert.ok(Number.isFinite(body.uptimeSec));
    assert.ok(Number.isFinite(body.activeJobs));
    assert.ok(Number.isFinite(body.pid));
    assert.ok(Number.isFinite(body.startedAt));
    assert.strictEqual(body.oauth.ready, true, "falls back from /health to router /admin/");
  });

  it("applies browser security and no-index headers without blocking app resources", async () => {
    const r = await fetch(`http://localhost:${PORT}/api/health`);
    assert.strictEqual(r.status, 200);

    const csp = r.headers.get("content-security-policy") || "";
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /base-uri 'self'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /form-action 'self'/);
    assert.match(csp, /style-src[^;]*https:\/\/fonts\.googleapis\.com[^;]*https:\/\/cdn\.jsdelivr\.net/);
    assert.match(csp, /font-src[^;]*https:\/\/fonts\.gstatic\.com[^;]*https:\/\/cdn\.jsdelivr\.net/);
    assert.match(csp, /img-src[^;]*data:[^;]*blob:[^;]*https:/);
    assert.match(csp, /connect-src 'self'/);
    assert.match(csp, /worker-src 'self' blob:/);
    assert.match(csp, /manifest-src 'self'/);
    assert.doesNotMatch(csp, /unsafe-eval/);

    assert.strictEqual(r.headers.get("x-content-type-options"), "nosniff");
    assert.strictEqual(r.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.strictEqual(r.headers.get("x-frame-options"), "DENY");
    assert.strictEqual(
      r.headers.get("permissions-policy"),
      "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    );
    assert.strictEqual(r.headers.get("x-robots-tag"), "noindex, nofollow, noarchive");
  });

  it("does not return 304 for API conditional requests", async () => {
    const first = await fetch(`http://localhost:${PORT}/api/health`);
    assert.strictEqual(first.status, 200);
    const etag = first.headers.get("etag");
    assert.ok(etag, "precondition: express should emit an ETag");

    const second = await fetch(`http://localhost:${PORT}/api/health`, {
      headers: { "If-None-Match": etag },
    });
    assert.strictEqual(second.status, 200);
    assert.match(second.headers.get("cache-control") || "", /no-store/);
    const body = await second.json();
    assert.strictEqual(body.ok, true);
  });

  it("POST /api/history/backfill-thumbnails supports dry-run", async () => {
    const r = await fetch(`http://localhost:${PORT}/api/history/backfill-thumbnails`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dryRun: true, limit: 1 }),
    });
    assert.strictEqual(r.status, 200);
    assert.match(r.headers.get("cache-control") || "", /no-store/);
    const body = await r.json();
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.dryRun, true);
    assert.ok(body.total >= 0);
    assert.ok(body.total <= 1);
    assert.strictEqual(body.processed, 0);
    assert.strictEqual(body.created, 0);
  });

  it("writes ~/.ima2/server.json with pid + port", () => {
    const advertisePath = join(FAKE_HOME, ".ima2", "server.json");
    assert.ok(existsSync(advertisePath), "advertise file should exist");
    const info = JSON.parse(readFileSync(advertisePath, "utf-8"));
    assert.strictEqual(info.port, Number(PORT));
    assert.strictEqual(info.pid, child.pid);
    assert.ok(typeof info.version === "string");
  });

  it("/api/generate logs X-ima2-client tag when provided", async () => {
    // just verify the request is accepted (200 path requires OAuth;
    // 400 without prompt is sufficient to confirm header parsing doesn't break anything)
    const r = await fetch(`http://localhost:${PORT}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-ima2-client": "cli/test" },
      body: JSON.stringify({}),
    });
    // no prompt → 400 (header should NOT cause different rejection)
    assert.strictEqual(r.status, 400);
  });

  it("/api/generate sends only proxy-accepted options to the Images API", async () => {
    lastOAuthPayload = null;
    lastImagesPayload = null;
    const r = await fetch(`http://localhost:${PORT}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "test moderation forwarding",
        quality: "medium",
        size: "1024x1024",
        moderation: "auto",
        format: "webp",
        background: "transparent",
        compression: 72,
        partialImages: 2,
      }),
    });
    assert.strictEqual(r.status, 200);
    const body = await r.json();
    assert.strictEqual(body.moderation, "auto");
    assert.strictEqual(body.imageModel, null);
    assert.strictEqual(body.promptRuntime.imageModel, null);
    assert.strictEqual(body.promptRuntime.effectiveImage.model, null);
    assert.strictEqual(body.promptRuntime.effectiveImage.requestedModel, "gpt-image-2");
    assert.strictEqual(body.promptRuntime.effectiveImage.modelSource, "unreported");
    // Default route is the Images API (lib/models.js); Responses is untouched.
    assert.strictEqual(lastOAuthPayload, null);
    assert.ok(lastImagesPayload, "images request should be captured");
    assert.strictEqual(lastImagesPayload.model, "gpt-image-2");
    assert.strictEqual(lastImagesPayload.quality, "medium");
    assert.strictEqual(lastImagesPayload.size, "1024x1024");
    assert.strictEqual(lastImagesPayload.background, "transparent");
    assert.strictEqual(lastImagesPayload.n, 1);
    // openai-oauth answers 400 to any of these, so they must never be sent.
    for (const k of ["moderation", "output_format", "output_compression", "partial_images", "stream"]) {
      assert.strictEqual(lastImagesPayload[k], undefined, `${k} must not be sent`);
    }
    assert.match(lastImagesPayload.prompt, /^You MUST generate this image at exactly 1024x1024 resolution as a SQUARE 1:1 canvas\./);
    assert.match(lastImagesPayload.prompt, /test moderation forwarding/);
    // The backend always returns PNG; webp was requested, so bytes are transcoded.
    assert.match(body.image, /^data:image\/webp;base64,/);
    const bytes = Buffer.from(body.image.split(",")[1], "base64");
    assert.strictEqual(bytes.toString("ascii", 8, 12), "WEBP");
  });

  it("rejects transparent JPEG before calling the provider", async () => {
    lastOAuthPayload = null;
    const r = await fetch(`http://localhost:${PORT}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "invalid transparent jpeg",
        format: "jpeg",
        background: "transparent",
      }),
    });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(lastOAuthPayload, null);
    const body = await r.json();
    assert.strictEqual(body.error.code, "TRANSPARENT_JPEG");
    assert.match(body.error.message, /transparent.*PNG|WebP/i);
  });

  it("GET /api/storage/stats returns bucket counts", async () => {
    const r = await fetch(`http://localhost:${PORT}/api/storage/stats`);
    assert.strictEqual(r.status, 200);
    const body = await r.json();
    assert.ok(body.generated);
    assert.ok(body.trash);
    assert.ok(body.failed);
    assert.ok(Number.isFinite(body.totalBytes));
    assert.ok(Number.isFinite(body.generated.bytes));
    assert.ok(Number.isFinite(body.generated.images));
  });

  it("POST /api/storage/prune dry-run returns policy + counts without deleting", async () => {
    const r = await fetch(`http://localhost:${PORT}/api/storage/prune`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dryRun: true, trashTtlDays: 7, failedTtlDays: 14 }),
    });
    assert.strictEqual(r.status, 200);
    const body = await r.json();
    assert.strictEqual(body.dryRun, true);
    assert.ok(body.policy);
    assert.strictEqual(body.policy.trashTtlDays, 7);
    assert.strictEqual(body.policy.keepFavorites, true);
    assert.ok(body.generated);
    assert.ok(body.trash);
    assert.ok(body.failed);
  });

  // Windows: child.kill(anything) = forceful termination per Node docs
  // (https://nodejs.org/api/child_process.html#subprocesskillsignal) — no
  // handler fires, so __unadvertise cannot run from an externally-signalled
  // kill. Production path (user Ctrl+C in their own terminal) does fire
  // SIGINT and runs cleanup; that's covered manually.
  const testShutdown = process.platform === "win32" ? it.skip : it;
  testShutdown("cleans up advertisement file on shutdown signal", async () => {
    const advertisePath = join(FAKE_HOME, ".ima2", "server.json");
    assert.ok(existsSync(advertisePath), "precondition: file exists");
    child.kill("SIGTERM");
    await new Promise((r) => child.on("exit", r));
    // small grace for unlink
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!existsSync(advertisePath), "file should be removed after SIGTERM");
  });
});
