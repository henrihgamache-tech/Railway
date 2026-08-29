const express = require("express");
const cors = require("cors");
const puppeteer = require("puppeteer-core");

const app = express();
app.use(cors());
app.use(express.json());

const BRIGHTDATA_WS =
  process.env.BRIGHTDATA_WS_URL ||
  "wss://brd-customer-hl_5ed562ca-zone-scraping_browser1:i52y45fhzafm@brd.superproxy.io:9222";

const AUTH_TOKEN = process.env.BRIDGE_AUTH_TOKEN || "change-me-in-production";

// Overridable via env so tests can point this at a local mock instead of the real API.
const NVIDIA_API_URL =
  process.env.NVIDIA_API_URL || "https://integrate.api.nvidia.com/v1/chat/completions";
const NVIDIA_CHAT_MODEL =
  process.env.NVIDIA_CHAT_MODEL || "deepseek-ai/deepseek-v4-pro-0813";
const MAX_HISTORY_MESSAGES = 20; // bound in-memory session size (user+assistant turns)

// In-memory chat session store: sessionId -> array of {role, content} messages.
// This resets whenever the process restarts; it's not persisted anywhere.
const chatSessions = new Map();

// Shared call into the NVIDIA NIM (OpenAI-compatible) chat completions API.
// Returns the assistant's message object, or throws { status, body } on failure.
async function callNvidiaChat(messages, model) {
  const nimResponse = await fetch(NVIDIA_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.NVIDIA_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messages,
      model: model || NVIDIA_CHAT_MODEL,
    }),
  });

  const data = await nimResponse.json();

  if (!nimResponse.ok) {
    throw { status: nimResponse.status, body: data.error || data };
  }

  const reply = data.choices?.[0]?.message;
  if (!reply) {
    throw { status: 502, body: { error: "No reply from model", raw: data } };
  }

  return reply;
}

app.use((req, res, next) => {
  if (req.path === "/health") return next();
  const token = req.headers["x-bridge-token"];
  if (token !== AUTH_TOKEN) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
});

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

// POST /search-images
// Body: { query: string, maxImages: number }
// Returns: { images: Array<{ url, base64, mimeType, title }>, textContext: string }
app.post("/search-images", async (req, res) => {
  const { query, maxImages = 2 } = req.body;
  if (!query) return res.status(400).json({ error: "query required" });

  let browser;
  const results = { images: [], textContext: "" };

  try {
    console.log(`Connecting to Bright Data for query: "${query}"`);

    browser = await puppeteer.connect({
      browserWSEndpoint: BRIGHTDATA_WS,
      defaultViewport: { width: 1280, height: 800 },
    });

    // Text context via DuckDuckGo HTML
    try {
      const textPage = await browser.newPage();
      await textPage.setUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
      );
      await textPage.goto(
        `https://html.duckduckgo.com/html/?q=${encodeURIComponent(
          query + " mathematical diagram drawing"
        )}`,
        { waitUntil: "domcontentloaded", timeout: 15000 }
      );
      const text = await textPage.evaluate(() => {
        const snippets = document.querySelectorAll(".result__snippet");
        return Array.from(snippets)
          .slice(0, 5)
          .map((s) => s.textContent?.trim())
          .filter(Boolean)
          .join(" | ");
      });
      results.textContext = text.substring(0, 800);
      await textPage.close();
      console.log(`Text context: ${results.textContext.length} chars`);
    } catch (textErr) {
      console.error("Text search failed:", textErr.message);
    }

    // Image search via Google Images
    try {
      const imgPage = await browser.newPage();
      await imgPage.setUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
      );

      const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(
        query + " diagram math"
      )}&tbm=isch&safe=active`;

      await imgPage.goto(searchUrl, {
        waitUntil: "networkidle2",
        timeout: 20000,
      });

      await new Promise((r) => setTimeout(r, 3000));

      const imgUrls = await imgPage.evaluate((max) => {
        const imgs = Array.from(document.querySelectorAll("img"));
        return imgs
          .filter((img) => {
            const src = img.src || "";
            return (
              src.startsWith("http") &&
              !src.includes("gstatic.com/images/branding") &&
              !src.includes("googlelogo") &&
              src.length > 100 &&
              (img.naturalWidth > 80 || img.width > 80)
            );
          })
          .map((img) => ({
            src: img.src,
            alt: img.alt || "",
            w: img.naturalWidth || img.width || 0,
          }))
          .sort((a, b) => b.w - a.w)
          .slice(0, max)
          .map((i) => i.src);
      }, maxImages * 3);

      console.log(`Found ${imgUrls.length} image URLs`);

      for (const url of imgUrls) {
        if (results.images.length >= maxImages) break;
        try {
          const imgResponse = await imgPage.evaluate(async (imgUrl) => {
            const r = await fetch(imgUrl);
            if (!r.ok) return null;
            const blob = await r.blob();
            const ct = blob.type;
            if (!ct.startsWith("image/")) return null;
            return new Promise((resolve) => {
              const reader = new FileReader();
              reader.onload = () =>
                resolve({
                  base64: reader.result.split(",")[1],
                  mimeType: ct.split(";")[0],
                });
              reader.onerror = () => resolve(null);
              reader.readAsDataURL(blob);
            });
          }, url);

          if (imgResponse && imgResponse.base64) {
            results.images.push({
              url,
              base64: imgResponse.base64,
              mimeType: imgResponse.mimeType,
              title: query,
            });
            console.log(
              `Fetched image ${results.images.length}: ${url.substring(0, 60)}...`
            );
          }
        } catch (fetchErr) {
          console.error(`Failed to fetch ${url}: ${fetchErr.message}`);
        }
      }

      await imgPage.close();
    } catch (imgErr) {
      console.error("Image search failed:", imgErr.message);
    }
  } catch (err) {
    console.error("Browser error:", err.message);
    return res.status(500).json({ error: err.message, ...results });
  } finally {
    if (browser) {
      try {
        await browser.disconnect();
      } catch {}
    }
  }

  console.log(
    `Returning ${results.images.length} images, ${results.textContext.length} chars context`
  );
  res.json(results);
});

// POST /chat
// Body: {
//   sessionId?: string,   // continue a conversation held in memory server-side
//   message?: string,     // user's new text message
//   imageUrl?: string,    // optional image to attach to this message
//   messages?: Array,     // pass a full OpenAI-style message array instead of message/imageUrl
//   model?: string,       // override the NVIDIA NIM model (default: deepseek-ai/deepseek-v4-pro-0813)
//   reset?: boolean       // clear history for sessionId before sending this turn
// }
// Returns: { sessionId, reply: { role, content }, history: Array }
app.post("/chat", async (req, res) => {
  if (!process.env.NVIDIA_API_KEY) {
    return res.status(500).json({ error: "NVIDIA_API_KEY is not configured on the server" });
  }

  const { sessionId, message, imageUrl, messages, model, reset } = req.body || {};

  if (!message && !messages) {
    return res.status(400).json({ error: "message or messages is required" });
  }

  const key = sessionId || null;
  if (reset && key) chatSessions.delete(key);

  // History is only tracked when a sessionId is supplied; otherwise this call is stateless.
  let history = key ? chatSessions.get(key) || [] : [];

  let outgoingMessages;
  if (messages) {
    outgoingMessages = [...history, ...messages];
  } else {
    const content = imageUrl
      ? [
          { type: "text", text: message },
          { type: "image_url", image_url: { url: imageUrl } },
        ]
      : message;
    outgoingMessages = [...history, { role: "user", content }];
  }

  try {
    const reply = await callNvidiaChat(outgoingMessages, model);

    if (key) {
      const updated = [...outgoingMessages, reply].slice(-MAX_HISTORY_MESSAGES);
      chatSessions.set(key, updated);
      history = updated;
    } else {
      history = [...outgoingMessages, reply];
    }

    res.json({ sessionId: key, reply, history });
  } catch (err) {
    if (err && err.status) {
      console.error("NVIDIA NIM error:", err.body);
      return res.status(err.status).json(err.body);
    }
    console.error("Chat request failed:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /essay
// Body: {
//   topic: string,      // required — what the essay should be about
//   wordCount?: number, // target length, default 500
//   tone?: string,      // e.g. "persuasive", "academic", default "informative and neutral"
//   model?: string,     // override the NVIDIA NIM model (default: deepseek-ai/deepseek-v4-pro-0813)
// }
// Returns: { essay: string, topic, wordCount, model }
app.post("/essay", async (req, res) => {
  if (!process.env.NVIDIA_API_KEY) {
    return res.status(500).json({ error: "NVIDIA_API_KEY is not configured on the server" });
  }

  const { topic, wordCount = 500, tone = "informative and neutral", model } = req.body || {};
  if (!topic) return res.status(400).json({ error: "topic is required" });

  const messages = [
    {
      role: "system",
      content:
        "You are an expert essay writer. Write clear, well-structured, coherent essays " +
        "with a strong introduction, developed body paragraphs, and a conclusion. " +
        "Write only the essay itself, with no preamble or meta-commentary.",
    },
    {
      role: "user",
      content: `Write a ${wordCount}-word essay on the following topic: "${topic}". Tone: ${tone}.`,
    },
  ];

  try {
    const reply = await callNvidiaChat(messages, model);
    res.json({
      essay: reply.content,
      topic,
      wordCount,
      model: model || NVIDIA_CHAT_MODEL,
    });
  } catch (err) {
    if (err && err.status) {
      console.error("NVIDIA NIM error:", err.body);
      return res.status(err.status).json(err.body);
    }
    console.error("Essay request failed:", err.message);
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`Bright Data bridge listening on port ${PORT}`);
});
