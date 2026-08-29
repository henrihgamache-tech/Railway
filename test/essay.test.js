// Standalone smoke test for POST /essay (and a sanity check of POST /chat).
//
// This repo's real NVIDIA NIM dependency lives at a fixed external host, so this
// test spins up a local mock of the /v1/chat/completions API and points the
// server at it via the NVIDIA_API_URL env override, instead of calling out to
// the real internet. That exercises the actual server code — auth middleware,
// request construction, response parsing, error handling — without needing a
// real NVIDIA_API_KEY or network access.
//
// Run with: node test/essay.test.js

const http = require("http");
const { spawn } = require("child_process");
const path = require("path");
const assert = require("assert");

const MOCK_ESSAY = "In today's world, essay writing agents are increasingly common...";

function startMockNvidiaServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const parsed = JSON.parse(body);
        server.lastRequest = parsed; // stash for assertions

        if (req.headers.authorization !== "Bearer test-nvidia-key") {
          res.writeHead(401, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "bad key" }));
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { role: "assistant", content: MOCK_ESSAY },
              },
            ],
          })
        );
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function waitForHealth(port, attempts = 30) {
  return new Promise((resolve, reject) => {
    const tryOnce = (n) => {
      http
        .get(`http://127.0.0.1:${port}/health`, (res) => {
          if (res.statusCode === 200) return resolve();
          res.resume();
          retry(n);
        })
        .on("error", () => retry(n));
    };
    const retry = (n) => {
      if (n <= 0) return reject(new Error("server did not become healthy"));
      setTimeout(() => tryOnce(n - 1), 200);
    };
    tryOnce(attempts);
  });
}

function postJson(port, path, body, token) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
          "x-bridge-token": token,
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(raw) });
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

async function main() {
  const mock = await startMockNvidiaServer();
  const mockPort = mock.address().port;
  const appPort = 3901;
  const bridgeToken = "test-token";

  const child = spawn("node", [path.join(__dirname, "..", "server.js")], {
    env: {
      ...process.env,
      PORT: String(appPort),
      BRIDGE_AUTH_TOKEN: bridgeToken,
      NVIDIA_API_KEY: "test-nvidia-key",
      NVIDIA_API_URL: `http://127.0.0.1:${mockPort}/v1/chat/completions`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let serverOutput = "";
  child.stdout.on("data", (d) => (serverOutput += d));
  child.stderr.on("data", (d) => (serverOutput += d));

  let failures = 0;
  const check = (label, fn) => {
    try {
      fn();
      console.log(`  ok - ${label}`);
    } catch (err) {
      failures++;
      console.log(`  FAIL - ${label}: ${err.message}`);
    }
  };

  try {
    await waitForHealth(appPort);

    // --- /essay ---
    const essayRes = await postJson(
      appPort,
      "/essay",
      { topic: "the future of remote work", wordCount: 300, tone: "persuasive" },
      bridgeToken
    );
    check("essay: 200 status", () => assert.strictEqual(essayRes.status, 200));
    check("essay: returns mock essay content", () =>
      assert.strictEqual(essayRes.body.essay, MOCK_ESSAY)
    );
    check("essay: echoes topic and wordCount", () => {
      assert.strictEqual(essayRes.body.topic, "the future of remote work");
      assert.strictEqual(essayRes.body.wordCount, 300);
    });
    check("essay: forwarded a system + user message to NVIDIA", () => {
      const sent = mock.lastRequest.messages;
      assert.strictEqual(sent.length, 2);
      assert.strictEqual(sent[0].role, "system");
      assert.strictEqual(sent[1].role, "user");
      assert.ok(sent[1].content.includes("the future of remote work"));
      assert.ok(sent[1].content.includes("300-word"));
      assert.ok(sent[1].content.includes("persuasive"));
    });
    check("essay: used the default model", () =>
      assert.strictEqual(mock.lastRequest.model, "deepseek-ai/deepseek-v4-pro-0813")
    );

    // --- /essay validation ---
    const missingTopic = await postJson(appPort, "/essay", {}, bridgeToken);
    check("essay: 400 when topic is missing", () => assert.strictEqual(missingTopic.status, 400));

    // --- auth still enforced ---
    const noAuth = await postJson(appPort, "/essay", { topic: "x" }, "wrong-token");
    check("essay: 401 without valid bridge token", () => assert.strictEqual(noAuth.status, 401));

    // --- /chat sanity check (shares the same NVIDIA helper) ---
    const chatRes = await postJson(appPort, "/chat", { message: "hi" }, bridgeToken);
    check("chat: 200 status", () => assert.strictEqual(chatRes.status, 200));
    check("chat: returns mock reply", () =>
      assert.strictEqual(chatRes.body.reply.content, MOCK_ESSAY)
    );
  } finally {
    child.kill();
    mock.close();
  }

  if (failures > 0) {
    console.log(`\n${failures} check(s) failed.`);
    console.log("---- server output ----");
    console.log(serverOutput);
    process.exit(1);
  } else {
    console.log("\nAll checks passed.");
  }
}

main().catch((err) => {
  console.error("Test run crashed:", err);
  process.exit(1);
});
