import express from "express";
import fs from "fs";
import path from "path";
import crypto from "crypto";

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || "";
const DATA_DIR = path.join(process.cwd(), "data");
const STORE_FILE = path.join(DATA_DIR, "store.json");

app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(process.cwd(), "public")));

const PACKS = {
  pack_49: { id: "pack_49", label: "₹49 Starter", amount: 49, credits: 50 },
  pack_99: { id: "pack_99", label: "₹99 Creator", amount: 99, credits: 120 }
};

function loadStore() {
  try {
    if (!fs.existsSync(STORE_FILE)) {
      return { users: {}, orders: [] };
    }
    const raw = JSON.parse(fs.readFileSync(STORE_FILE, "utf8"));
    return {
      users: raw.users && typeof raw.users === "object" ? raw.users : {},
      orders: Array.isArray(raw.orders) ? raw.orders : []
    };
  } catch {
    return { users: {}, orders: [] };
  }
}

function saveStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = STORE_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, STORE_FILE);
}

const store = loadStore();

function getUser(userId) {
  const id = String(userId || "guest").slice(0, 64);
  if (!store.users[id]) {
    store.users[id] = { credits: 5, activePack: "free" };
    saveStore(store);
  }
  return store.users[id];
}

function requireAdmin(req, res, next) {
  if (!ADMIN_KEY || req.headers["x-admin-key"] !== ADMIN_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

// Current user balance
app.get("/api/me", (req, res) => {
  const userId = req.headers["x-user-id"] || "guest";
  const user = getUser(userId);
  res.json({ userId, credits: user.credits, activePack: user.activePack, packs: Object.values(PACKS) });
});

// Chat with server-side credit lock
app.post("/api/chat", async (req, res) => {
  const userId = req.headers["x-user-id"] || "guest";
  const { message = "", isPro = false, mode = "General" } = req.body || {};
  const cleanMsg = String(message).trim();
  if (!cleanMsg) return res.status(400).json({ error: "Message required" });

  const cost = isPro ? 2 : 1;
  const user = getUser(userId);
  if (user.credits < cost) {
    return res.status(402).json({
      error: "Credits khatam. Manual UPI se pack le kar UTR submit karo.",
      code: "PAYWALL",
      credits: user.credits
    });
  }

  let reply = "";
  let model = isPro ? "pro-model" : "flash-model";

  if (process.env.GEMINI_API_KEY) {
    try {
      const apiModel = isPro ? "gemini-3.8-flash" : "gemini-3.5-flash-lite";
      
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${apiModel}:generateContent?key=${process.env.GEMINI_API_KEY}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: `Mode: ${mode}\n${cleanMsg}` }] }]
          })
        }
      );
      const data = await r.json();
      reply =
        data?.candidates?.[0]?.content?.parts?.[0]?.text ||
        data?.error?.message ||
        "No response";
      model = apiModel;
    } catch (err) {
      return res.status(502).json({ error: err.message || "Upstream AI error" });
    }
  } else {
    reply = `[Demo ${mode}] ${cleanMsg}`;
  }

  user.credits -= cost;
  saveStore(store);

  res.json({ reply, model, credits: user.credits });
});

// User submits UTR for a server-locked pack
app.post("/api/upi/submit-utr", (req, res) => {
  const userId = String(req.headers["x-user-id"] || req.body?.userId || "guest").slice(0, 64);
  const { packId = "pack_49", utr = "" } = req.body || {};
  const pack = PACKS[packId];
  const cleanUtr = String(utr).trim();

  if (!pack) return res.status(400).json({ error: "Invalid pack selected" });
  if (cleanUtr.length < 6) return res.status(400).json({ error: "Valid UTR daalo" });

  const order = {
    orderId: "ord_" + crypto.randomBytes(4).toString("hex"),
    userId,
    packId: pack.id,
    packLabel: pack.label,
    amount: pack.amount,
    credits: pack.credits,
    utr: cleanUtr,
    status: "PENDING",
    createdAt: new Date().toISOString()
  };

  store.orders.unshift(order);
  saveStore(store);

  res.json({
    order,
    notice: "Manual UPI verification: approval ke baad hi locked credits milenge."
  });
});

// User checks their own orders
app.get("/api/upi/my-orders", (req, res) => {
  const userId = String(req.headers["x-user-id"] || "guest");
  res.json({ orders: store.orders.filter((o) => o.userId === userId) });
});

// Admin inbox (line-by-line queue)
app.get("/api/admin/orders", requireAdmin, (req, res) => {
  const status = req.query.status;
  const list = status ? store.orders.filter((o) => o.status === status) : store.orders;
  res.json({ orders: list });
});

// Admin approve -> add ONLY locked pack credits once
app.post("/api/admin/approve-order", requireAdmin, (req, res) => {
  const { orderId } = req.body || {};
  const order = store.orders.find((o) => o.orderId === orderId);
  if (!order) return res.status(404).json({ error: "Order not found" });

  if (order.status !== "PAID") {
    order.status = "PAID";
    order.decidedAt = new Date().toISOString();
    const user = getUser(order.userId);
    user.credits += order.credits;
    user.activePack = order.packId;
    saveStore(store);
  }

  res.json({ ok: true, order, credits: getUser(order.userId).credits });
});

// Admin reject
app.post("/api/admin/reject-order", requireAdmin, (req, res) => {
  const { orderId, reason = "Payment/UTR not matched" } = req.body || {};
  const order = store.orders.find((o) => o.orderId === orderId);
  if (!order) return res.status(404).json({ error: "Order not found" });

  if (order.status === "PENDING") {
    order.status = "REJECTED";
    order.reason = String(reason).slice(0, 120);
    order.decidedAt = new Date().toISOString();
    saveStore(store);
  }

  res.json({ ok: true, order });
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
