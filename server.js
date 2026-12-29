import express from "express";

const app = express();
app.use(express.json());
app.use(express.static("public"));

function pickModel(prompt = "", isPro = false) {
  const text = String(prompt).toLowerCase();
  const needsHeavy =
    isPro ||
    text.length > 350 ||
    /code|script|sql|architecture|essay|analysis|debug|plan/.test(text);
  return needsHeavy ? "gemini-3.5-flash" : "gemini-3.5-flash-lite";
}

app.post("/api/chat", async (req, res) => {
  try {
    const { message, isPro = false } = req.body || {};
    if (!message || !String(message).trim()) {
      return res.status(400).json({ error: "Message is required" });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "Missing GEMINI_API_KEY" });
    }

    const model = pickModel(message, Boolean(isPro));
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: String(message) }] }]
      })
    });

    const data = await response.json();
    if (!response.ok) {
      return res.status(response.status).json({ error: data.error?.message || "Gemini API error" });
    }

    const reply =
      data.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    res.json({ reply, model });
  } catch (err) {
    res.status(500).json({ error: err.message || "Server error" });
  }
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Server running on ${port}`));
