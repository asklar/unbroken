import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert";
import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import timers from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Checker, Options } from "../lib/checker.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MOCK_PORT = 9876;
const MOCK_BASE = `http://localhost:${MOCK_PORT}`;

let server: http.Server;
const requestCounts = new Map<string, number>();

function createMockServer(): http.Server {
  return http.createServer((req, res) => {
    const url = req.url || "/";
    const count = (requestCounts.get(url) ?? 0) + 1;
    requestCounts.set(url, count);

    if (url === "/ok") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("OK");
    } else if (url === "/not-found") {
      res.writeHead(404, { "Content-Type": "text/html" });
      res.end("Not Found");
    } else if (url === "/server-error") {
      res.writeHead(500, { "Content-Type": "text/html" });
      res.end("Internal Server Error");
    } else if (url === "/forbidden") {
      res.writeHead(403, { "Content-Type": "text/html" });
      res.end("Forbidden");
    } else if (url === "/retry-520" || url === "/retry-521") {
      const status = url === "/retry-520" ? 520 : 521;
      res.writeHead(count === 1 ? status : 200);
      res.end();
    } else if (url === "/persistent-error") {
      const [status, retryAfter] = [
        [429, 600],
        [520, 600],
        [521, 600],
        [521, 1],
        [521, 600],
      ][count - 1];
      res.writeHead(status, { "Retry-After": retryAfter });
      res.end();
    } else if (url === "/offline-after-520") {
      if (count === 1) {
        res.writeHead(520);
        res.end();
      } else {
        res.destroy();
      }
    } else if (url === "/throttle") {
      if (count <= 2) {
        res.writeHead(429, {
          "Content-Type": "text/html",
          "retry-after": "1",
        });
        res.end("Too Many Requests");
      } else {
        // Succeed after 2 retries
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("OK");
      }
    } else if (url === "/check-user-agent") {
      const ua = req.headers["user-agent"] || "";
      if (ua.includes("unbroken")) {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("OK");
      } else {
        res.writeHead(403, { "Content-Type": "text/html" });
        res.end("Bad User-Agent");
      }
    } else if (url === "/check-custom-ua") {
      const ua = req.headers["user-agent"] || "";
      if (ua === "MyCustomAgent/1.0") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("OK");
      } else {
        res.writeHead(403, { "Content-Type": "text/html" });
        res.end("Bad User-Agent");
      }
    } else if (url === "/image-broken.png") {
      res.writeHead(404, { "Content-Type": "text/html" });
      res.end("Not Found");
    } else if (url.startsWith("/image") && url.endsWith(".png")) {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end("fake-png");
    } else {
      res.writeHead(404, { "Content-Type": "text/html" });
      res.end("Not Found");
    }
  });
}

// Create temporary markdown files for testing
function createTempMarkdown(name: string, content: string): string {
  const dir = path.join(__dirname, "mock-web", name);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, "test.md");
  fs.writeFileSync(filePath, content);
  return dir;
}

describe("network tests (mocked)", () => {
  before(async () => {
    server = createMockServer();
    await new Promise<void>((resolve) => {
      server.listen(MOCK_PORT, () => resolve());
    });
  });

  beforeEach(() => requestCounts.clear());

  after(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    // Clean up temp files
    fs.rmSync(path.join(__dirname, "mock-web"), { recursive: true, force: true });
  });

  it("detects working URLs (200)", async () => {
    const dir = createTempMarkdown("url-ok", `[Good link](${MOCK_BASE}/ok)\n`);
    const checker = new Checker({ dir, superquiet: true } as Options);
    const errors = await checker.Process();
    assert.strictEqual(errors, 0);
  });

  it("detects broken URLs (404)", async () => {
    const dir = createTempMarkdown(
      "url-404",
      `[Broken link](${MOCK_BASE}/not-found)\n`
    );
    const checker = new Checker({ dir, superquiet: true } as Options);
    const errors = await checker.Process();
    assert.strictEqual(errors, 1);
    assert.strictEqual(requestCounts.get("/not-found"), 1);
  });

  it("detects server errors (500)", async () => {
    const dir = createTempMarkdown(
      "url-500",
      `[Server error](${MOCK_BASE}/server-error)\n`
    );
    const checker = new Checker({ dir, superquiet: true } as Options);
    const errors = await checker.Process();
    assert.strictEqual(errors, 1);
    assert.strictEqual(requestCounts.get("/server-error"), 1);
  });

  it("detects forbidden URLs (403)", async () => {
    const dir = createTempMarkdown(
      "url-403",
      `[Forbidden](${MOCK_BASE}/forbidden)\n`
    );
    const checker = new Checker({ dir, superquiet: true } as Options);
    const errors = await checker.Process();
    assert.strictEqual(errors, 1);
  });

  it("handles multiple URLs with mixed results", async () => {
    const dir = createTempMarkdown(
      "url-mixed",
      [
        `[Good](${MOCK_BASE}/ok)`,
        `[Bad](${MOCK_BASE}/not-found)`,
        `[Also good](${MOCK_BASE}/ok)`,
        `[Also bad](${MOCK_BASE}/server-error)`,
        "",
      ].join("\n")
    );
    const checker = new Checker({ dir, superquiet: true } as Options);
    const errors = await checker.Process();
    assert.strictEqual(errors, 2);
  });

  it("retries on HTTP 429 and succeeds", async () => {
    const dir = createTempMarkdown(
      "url-throttle",
      `[Throttled link](${MOCK_BASE}/throttle)\n`
    );
    const checker = new Checker({ dir, superquiet: true } as Options);
    const errors = await checker.Process();
    assert.strictEqual(errors, 0, "Should succeed after retries");
  });

  for (const status of [520, 521]) {
    it(`retries HTTP ${status} and caches the successful response`, async () => {
      const url = `${MOCK_BASE}/retry-${status}`;
      const dir = createTempMarkdown(
        `url-retry-${status}`,
        `[First](${url})\n[Second](${url})\n`
      );
      const checker = new Checker({ dir, superquiet: true } as Options);
      assert.strictEqual(await checker.Process(), 0);
      assert.strictEqual(requestCounts.get(`/retry-${status}`), 2);
    });
  }

  it("caps only 520/521 delays and caches the final error after five attempts", async (t) => {
    // Record the requested waits without actually sleeping for several minutes.
    const timer = t.mock.method(timers, "setTimeout", async () => {});
    const url = `${MOCK_BASE}/persistent-error`;
    const dir = createTempMarkdown("url-persistent", `[Link](${url})\n`);
    const checker = new Checker({ dir, superquiet: true } as Options);
    assert.strictEqual(await checker.Process(), 1);
    assert.strictEqual(requestCounts.get("/persistent-error"), 5);
    assert.deepStrictEqual(
      timer.mock.calls.map((call) => call.arguments[0]),
      [120100, 1000, 1000, 900]
    );
    assert.strictEqual(checker.urlCache[url], 521);
    assert.match(checker.errors[0], /\(HTTP 521\)$/);
  });

  it("finishes duplicate links when retries get no response", async () => {
    const url = `${MOCK_BASE}/offline-after-520`;
    const dir = createTempMarkdown(
      "url-offline",
      `[First](${url})\n[Second](${url})\n`
    );
    const checker = new Checker({ dir, superquiet: true } as Options);
    assert.strictEqual(await checker.Process(), 2);
    assert.strictEqual(requestCounts.get("/offline-after-520"), 5);
  });

  it("sends default user-agent header", async () => {
    const dir = createTempMarkdown(
      "url-ua-default",
      `[UA check](${MOCK_BASE}/check-user-agent)\n`
    );
    const checker = new Checker({ dir, superquiet: true } as Options);
    const errors = await checker.Process();
    assert.strictEqual(errors, 0, "Default UA should include 'unbroken'");
  });

  it("sends custom user-agent header", async () => {
    const dir = createTempMarkdown(
      "url-ua-custom",
      `[UA check](${MOCK_BASE}/check-custom-ua)\n`
    );
    const checker = new Checker({
      dir,
      superquiet: true,
      "user-agent": "MyCustomAgent/1.0",
    } as Options);
    const errors = await checker.Process();
    assert.strictEqual(errors, 0, "Custom UA should be forwarded");
  });

  it("validates image links (working)", async () => {
    const dir = createTempMarkdown(
      "img-ok",
      `![Good image](${MOCK_BASE}/image1.png)\n`
    );
    const checker = new Checker({ dir, superquiet: true } as Options);
    const errors = await checker.Process();
    assert.strictEqual(errors, 0);
  });

  it("validates image links (broken)", async () => {
    const dir = createTempMarkdown(
      "img-broken",
      `![Broken image](${MOCK_BASE}/image-broken.png)\n`
    );
    const checker = new Checker({ dir, superquiet: true } as Options);
    const errors = await checker.Process();
    assert.strictEqual(errors, 1);
  });

  it("skips web URLs in local-only mode", async () => {
    const dir = createTempMarkdown(
      "url-local-only",
      `[Should be skipped](${MOCK_BASE}/not-found)\n`
    );
    const checker = new Checker({
      dir,
      superquiet: true,
      "local-only": true,
    } as Options);
    const errors = await checker.Process();
    assert.strictEqual(errors, 0, "Web URLs should be skipped in local-only mode");
  });

  it("caches URL results (same URL checked only once)", async () => {
    const dir = createTempMarkdown(
      "url-cache",
      [
        `[First](${MOCK_BASE}/ok)`,
        `[Second](${MOCK_BASE}/ok)`,
        `[Third](${MOCK_BASE}/ok)`,
        "",
      ].join("\n")
    );
    const checker = new Checker({ dir, superquiet: true } as Options);
    const errors = await checker.Process();
    assert.strictEqual(errors, 0);
  });

  it("HTTP/429 suppression works", async () => {
    const dir = createTempMarkdown("url-suppress-429", `[Throttled](${MOCK_BASE}/throttle)\n`);
    // Create a suppressions file with HTTP/429
    const exclusionsPath = path.join(dir, ".unbroken_exclusions");
    fs.writeFileSync(exclusionsPath, "HTTP/429\n");
    const checker = new Checker({ dir, superquiet: true } as Options);
    const errors = await checker.Process();
    assert.strictEqual(errors, 0);
    assert.strictEqual(requestCounts.get("/throttle"), 1);
  });
});
