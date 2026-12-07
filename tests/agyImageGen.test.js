import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildAgyImagePrompt,
  extractImagePathsFromText,
  generateImageViaAgy,
  normalizeImageBackend,
  parseAgyJsonOutput,
} from "../lib/agyImageGen.js";

describe("agyImageGen", () => {
  it("normalizes backend names", () => {
    assert.equal(normalizeImageBackend("agy"), "agy");
    assert.equal(normalizeImageBackend("ANTIGRAVITY"), "agy");
    assert.equal(normalizeImageBackend("auto"), "auto");
    assert.equal(normalizeImageBackend("oauth"), "oauth");
    assert.equal(normalizeImageBackend(""), "oauth");
  });

  it("extracts image paths from markdown and file URLs", () => {
    const paths = extractImagePathsFromText(
      "생성 완료: [img.jpg](file:///home/ko/.gemini/antigravity-cli/brain/abc/out_1.jpg)",
    );
    assert.deepEqual(paths, ["/home/ko/.gemini/antigravity-cli/brain/abc/out_1.jpg"]);
  });

  it("parses JSON output even with preceding log lines", () => {
    const parsed = parseAgyJsonOutput('warn: something\n{"conversation_id":"c1","status":"SUCCESS","response":"ok"}');
    assert.equal(parsed.conversation_id, "c1");
    assert.equal(parsed.status, "SUCCESS");
  });

  it("wraps prompt in IMAGE_BRIEF tags and includes ref paths", () => {
    const p = buildAgyImagePrompt({
      prompt: "학원 홍보 배너",
      size: "1536x1024",
      quality: "high",
      refPaths: ["/tmp/ref-0.png"],
    });
    assert.match(p, /<IMAGE_BRIEF>\n학원 홍보 배너\n<\/IMAGE_BRIEF>/);
    assert.match(p, /1536x1024/);
    assert.match(p, /\/tmp\/ref-0\.png/);
  });

  it("returns base64 image from generated file path and cleans up ref workdir", async () => {
    const brainDir = await mkdtemp(join(tmpdir(), "agy-brain-test-"));
    const convDir = join(brainDir, "conv-123");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(convDir, { recursive: true });
    const fakeImg = join(convDir, "banner.png");
    const payload = Buffer.from("fake-png-bytes");
    await writeFile(fakeImg, payload);

    let capturedWorkDir = null;
    try {
      const res = await generateImageViaAgy({
        prompt: "테스트 이미지",
        size: "1024x1024",
        references: [Buffer.from("ref-data").toString("base64")],
        abortSignal: null,
        brainDir,
        execFn: async (_bin, args, opts) => {
          capturedWorkDir = opts.cwd;
          assert.ok(args.includes("--dangerously-skip-permissions"));
          assert.equal("signal" in opts, false);
          return {
            stdout: JSON.stringify({
              conversation_id: "conv-123",
              status: "SUCCESS",
              response: `Saved at ${fakeImg}`,
              usage: { total_tokens: 100 },
            }),
          };
        },
      });
      assert.equal(res.b64, payload.toString("base64"));
      assert.equal(res.codexAccount, "agy");
      assert.equal(res.conversationId, "conv-123");
      const { existsSync } = await import("node:fs");
      assert.equal(existsSync(capturedWorkDir), false);
    } finally {
      await rm(brainDir, { recursive: true, force: true });
    }
  });
});
