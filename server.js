// Merchant backend for the payment-orchestration demo.
//
// Role split:
//   - This server owns the ORDER (amount, currency, shopper). The browser can't change
//     the amount once the order exists.
//   - n8n owns the PAYMENT: routing, risk checks, authorization, retries, capture.
//   - This server never sees card data or the Stripe secret key. Cards are tokenised in
//     the browser by Stripe.js, and n8n holds the Stripe credential.
require("dotenv").config();
const crypto = require("crypto");
const express = require("express");

const {
  N8N_BASE_URL,
  N8N_API_KEY,
  STRIPE_PUBLISHABLE_KEY,
  PORT = 4242,
} = process.env;

const N8N_API_HEADER = "X-Orchestrator-Key";

const missing = ["N8N_BASE_URL", "N8N_API_KEY", "STRIPE_PUBLISHABLE_KEY"].filter(
  (name) => !process.env[name]
);
if (missing.length) {
  console.error(`Missing in .env: ${missing.join(", ")}. See .env.example.`);
  process.exit(1);
}

// Currencies the form offers, with their minor-unit exponent.
const CURRENCIES = { USD: 2, EUR: 2, GBP: 2, BRL: 2 };
const COUNTRIES = ["US", "GB", "NL", "DE", "FR", "BR"];
const DELIVERY_OPTIONS = ["standard", "express"];

// In-memory order store. Fine for a demo; a real shop would use its database.
const orders = new Map();

const app = express();
app.use(express.static("public"));
app.use(express.json({ limit: "10kb" }));

// Publishable key is public by design; served so the static page needs no build step.
app.get("/api/config", (req, res) => {
  res.json({
    publishableKey: STRIPE_PUBLISHABLE_KEY,
    currencies: Object.keys(CURRENCIES),
    countries: COUNTRIES,
  });
});

// Step 1: create the order and ask n8n where to route it (and whether to allow it).
app.post("/api/orders", async (req, res) => {
  const { amount, currency, country, email, name, delivery, line1, city, postalCode } = req.body || {};

  const amountMinor = toMinorUnits(amount, currency);
  if (amountMinor === null) {
    return res.status(400).json({ error: "Enter an amount like 19.99 (minimum 0.50)." });
  }
  if (!COUNTRIES.includes(country)) {
    return res.status(400).json({ error: "Unsupported country." });
  }
  if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: "Enter a valid email address." });
  }
  if (!DELIVERY_OPTIONS.includes(delivery)) {
    return res.status(400).json({ error: "Choose standard or express delivery." });
  }
  const address = [line1, city, postalCode].map((v) => (typeof v === "string" ? v.trim().slice(0, 100) : ""));
  if (address.some((v) => !v)) {
    return res.status(400).json({ error: "Enter a street address, postal code and city." });
  }

  const shopperName = typeof name === "string" && name.trim() ? name.trim().slice(0, 100) : "Shopper";
  const order = {
    orderRef: `ord_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`,
    amount: amountMinor,
    currency,
    country,
    email: email.trim().toLowerCase(),
    name: shopperName,
    delivery,
    shipping: { name: shopperName, line1: address[0], city: address[1], postalCode: address[2], country },
    createdAt: new Date().toISOString(),
  };

  try {
    const route = await callN8n("payments/route", {
      orderRef: order.orderRef,
      amount: order.amount,
      currency: order.currency,
      country: order.country,
      email: order.email,
    });
    Object.assign(order, {
      acquirer: route.acquirer,
      routeReason: route.routeReason,
      risk: route.risk,
      blocked: Boolean(route.blocked),
    });
    orders.set(order.orderRef, order);
    res.json(publicOrder(order));
  } catch (err) {
    handleN8nError(res, "route", err);
  }
});

// Step 2: the browser sends a payment-method token (never card numbers); n8n authorizes.
app.post("/api/orders/:orderRef/pay", async (req, res) => {
  const order = orders.get(req.params.orderRef);
  if (!order) return res.status(404).json({ error: "Order not found." });
  if (order.blocked) return res.status(409).json({ error: "Order was blocked by the risk check." });
  if (order.payment) {
    return res.status(409).json({ error: "This order already has a payment. Start a new order." });
  }

  const { paymentMethod, retryPaymentMethod } = req.body || {};
  const tokenPattern = order.acquirer === "stripe" ? /^pm_[A-Za-z0-9_]+$/ : /^mock_[a-z0-9_]+$/;
  if (typeof paymentMethod !== "string" || !tokenPattern.test(paymentMethod)) {
    return res.status(400).json({ error: `Invalid payment method for acquirer ${order.acquirer}.` });
  }
  if (retryPaymentMethod != null && !tokenPattern.test(String(retryPaymentMethod))) {
    return res.status(400).json({ error: "Invalid retry payment method." });
  }

  order.payment = { status: "processing" }; // lock against double submits
  try {
    const result = await callN8n("payments/pay", {
      orderRef: order.orderRef,
      acquirer: order.acquirer,
      amount: order.amount,
      currency: order.currency,
      email: order.email,
      name: order.name,
      preAuthRisk: order.risk?.decision || "allow",
      // Travels with the payment so fulfillment can start as soon as it is captured.
      delivery: order.delivery,
      shipping: order.shipping,
      paymentMethod,
      retryPaymentMethod: retryPaymentMethod || null,
    });
    order.payment = result;
    res.json(result);
  } catch (err) {
    order.payment = null;
    handleN8nError(res, "pay", err);
  }
});

// Step 3: poll the final state (capture happens asynchronously in the events workflow).
app.get("/api/orders/:orderRef/status", async (req, res) => {
  const order = orders.get(req.params.orderRef);
  if (!order) return res.status(404).json({ error: "Order not found." });
  if (!order.payment?.paymentId) return res.status(409).json({ error: "No payment to check yet." });

  try {
    const status = await callN8n("payments/status", {
      orderRef: order.orderRef,
      // After a failover the backup processor holds the payment, not the routed acquirer.
      acquirer: order.payment.acquirer || order.acquirer,
      paymentId: order.payment.paymentId,
    });
    res.json(status);
  } catch (err) {
    handleN8nError(res, "status", err);
  }
});

async function callN8n(path, payload) {
  const response = await fetch(`${N8N_BASE_URL.replace(/\/+$/, "")}/webhook/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", [N8N_API_HEADER]: N8N_API_KEY },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text.slice(0, 500) };
  }
  if (!response.ok) {
    const err = new Error(`n8n ${path} returned HTTP ${response.status}`);
    err.status = response.status;
    err.details = data;
    throw err;
  }
  return data;
}

function handleN8nError(res, step, err) {
  console.error(`n8n ${step} failed:`, err.message, err.details || "");
  const hint =
    err.status === 404
      ? "Webhook not found: is the n8n workflow published/active, and is N8N_BASE_URL right?"
      : err.status === 403 || err.status === 401
        ? "n8n rejected the key: check N8N_API_KEY matches the Header Auth credential."
        : "Check the n8n execution log for details.";
  res.status(502).json({ error: `Payment orchestrator (${step}) failed. ${hint}` });
}

// "19.99" → 1999. String-based so floating point never touches money.
function toMinorUnits(amount, currency) {
  if (!(currency in CURRENCIES)) return null;
  const exponent = CURRENCIES[currency];
  const match = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(String(amount ?? "").trim());
  if (!match) return null;
  const minor = Number(match[1]) * 10 ** exponent + Number((match[2] || "").padEnd(exponent, "0"));
  return minor >= 50 ? minor : null;
}

function publicOrder(order) {
  const { orderRef, amount, currency, country, delivery, acquirer, routeReason, risk, blocked } = order;
  return { orderRef, amount, currency, country, delivery, acquirer, routeReason, risk, blocked };
}

app.listen(PORT, () => console.log(`Shop running on http://localhost:${PORT}`));
