// Payment form for the orchestration demo.
// The browser only ever sends tokens (pm_... from Stripe.js, or mock_... scenario ids).

const STRIPE_SCENARIOS = [
  { label: "Approved → captured", pm: "pm_card_visa" },
  { label: "Declined: insufficient funds (no retry)", pm: "pm_card_visa_chargeDeclinedInsufficientFunds" },
  { label: "Declined: stolen card (final, generic shopper message)", pm: "pm_card_visa_chargeDeclinedStolenCard" },
  { label: "Declined: expired card (shopper must fix)", pm: "pm_card_chargeDeclinedExpiredCard" },
  { label: "Processing error (retryable) → fails over to the backup processor", pm: "pm_card_chargeDeclinedProcessingError" },
  { label: "Radar: elevated risk → held for review", pm: "pm_card_riskLevelElevated" },
  { label: "Radar: highest risk → blocked by Radar at authorization", pm: "pm_card_riskLevelHighest" },
  { label: "3D Secure required (challenge in browser)", pm: "pm_card_authenticationRequired" },
];

const MOCK_SCENARIOS = [
  { label: "00 Approved → captured", pm: "mock_approve" },
  { label: "51 Insufficient funds", pm: "mock_insufficient_funds" },
  { label: "05 Do not honor", pm: "mock_do_not_honor" },
  { label: "43 Stolen card", pm: "mock_stolen_card" },
  { label: "54 Expired card", pm: "mock_expired_card" },
  { label: "91 Issuer unavailable (retryable) → fails over to the backup processor", pm: "mock_issuer_unavailable" },
  { label: "Pending, approved later by webhook", pm: "mock_pending_approve" },
  { label: "Approved, but acquirer risk score is high → cancelled", pm: "mock_high_risk" },
];

const FINAL_STATUSES = ["captured", "canceled", "held_for_review", "declined", "failed"];
const PROCESSOR_NAMES = { stripe: "Stripe", mock_brl: "BRL acquirer", mock_backup: "Backup processor" };
const POLL_DELAYS_MS = [1500, 2500, 4000, 6000, 8000, 10000];

const $ = (id) => document.getElementById(id);
const state = { config: null, stripe: null, elements: null, order: null, cardMode: "scenario" };

init();

async function init() {
  try {
    state.config = await api("GET", "/api/config");
  } catch (err) {
    showError("order-error", err.message);
    return;
  }
  fillSelect($("currency"), state.config.currencies.map((c) => ({ value: c, label: c })));
  fillSelect($("country"), state.config.countries.map((c) => ({ value: c, label: c })));
  fillSelect($("stripe-scenario-select"), STRIPE_SCENARIOS.map((s, i) => ({ value: i, label: s.label })));
  fillSelect($("mock-scenario-select"), MOCK_SCENARIOS.map((s, i) => ({ value: i, label: s.label })));

  // Suggest BR as the country when BRL is picked; purely a convenience.
  $("currency").addEventListener("change", (e) => {
    if (e.target.value === "BRL") $("country").value = "BR";
  });

  $("order-form").addEventListener("submit", onCreateOrder);
  $("pay-form").addEventListener("submit", onPay);
  $("restart-button").addEventListener("click", () => window.location.reload());
  document.querySelectorAll(".segmented button").forEach((btn) =>
    btn.addEventListener("click", () => setCardMode(btn.dataset.mode))
  );
}

async function onCreateOrder(event) {
  event.preventDefault();
  showError("order-error", "");
  const form = new FormData(event.target);
  const body = Object.fromEntries(form.entries());

  setBusy("order-button", true, "Routing…");
  try {
    state.order = await api("POST", "/api/orders", body);
  } catch (err) {
    showError("order-error", err.message);
    setBusy("order-button", false, "Continue");
    return;
  }

  // Lock the order form: the amount is now fixed server-side.
  [...event.target.elements].forEach((el) => (el.disabled = true));
  $("order-button").textContent = "Order created";
  renderRouting(state.order);
}

function renderRouting(order) {
  const facts = $("route-facts");
  facts.replaceChildren();
  addFact(facts, "Order", order.orderRef);
  addFact(facts, "Amount", formatMoney(order.amount, order.currency));
  addFact(facts, "Acquirer", badge(order.acquirer === "stripe" ? "Stripe" : "Mock BRL acquirer"));
  addFact(facts, "Delivery", order.delivery === "express" ? "Express (next business day)" : "Standard (3–5 business days)");
  addFact(facts, "Why", order.routeReason);

  const risk = order.risk || {};
  if (risk.checked) {
    const tone = { allow: "ok", hold: "warn", block: "danger" }[risk.decision] || "";
    const riskText = document.createElement("span");
    const score = typeof risk.score === "number" ? ` · score ${risk.score}` : "";
    riskText.append(badge(`${risk.decision}${score}`, tone));
    if (risk.reasons?.length) riskText.append(" ", risk.reasons.join("; "));
    addFact(facts, "Pre-auth risk", riskText);
  } else {
    addFact(facts, "Pre-auth risk", risk.reason || "Not checked");
  }

  $("pay-card").classList.remove("hidden");

  if (order.blocked) {
    const panel = $("blocked-panel");
    panel.textContent = "Blocked before authorization by the risk check. Nothing was sent to an acquirer.";
    panel.classList.remove("hidden");
    $("pay-form").classList.add("hidden");
    $("result-card").classList.remove("hidden");
    $("result-headline").className = "notice danger";
    $("result-headline").textContent = "Order blocked (pre-auth risk)";
    $("status-line").textContent = "No payment was created.";
    return;
  }

  if (order.acquirer === "stripe") {
    $("stripe-panel").classList.remove("hidden");
  } else {
    $("mock-panel").classList.remove("hidden");
  }
}

function setCardMode(mode) {
  state.cardMode = mode;
  document.querySelectorAll(".segmented button").forEach((btn) =>
    btn.setAttribute("aria-selected", String(btn.dataset.mode === mode))
  );
  $("stripe-scenario").classList.toggle("hidden", mode !== "scenario");
  $("stripe-card").classList.toggle("hidden", mode !== "card");
  if (mode === "card" && !state.elements) mountPaymentElement();
}

function mountPaymentElement() {
  state.stripe ||= Stripe(state.config.publishableKey);
  // Deferred-intent mode: the card is tokenised here, n8n creates and confirms the
  // PaymentIntent server-side (so routing, retries and capture stay in the workflow).
  state.elements = state.stripe.elements({
    mode: "payment",
    amount: state.order.amount,
    currency: state.order.currency.toLowerCase(),
    captureMethod: "manual",
    paymentMethodCreation: "manual",
    paymentMethodTypes: ["card"],
  });
  state.elements.create("payment").mount("#payment-element");
}

async function onPay(event) {
  event.preventDefault();
  showError("pay-error", "");
  setBusy("pay-button", true, "Authorizing…");

  let paymentMethod;
  let retryPaymentMethod = null;
  try {
    if (state.order.acquirer === "stripe" && state.cardMode === "card") {
      paymentMethod = await createStripePaymentMethod();
    } else if (state.order.acquirer === "stripe") {
      const scenario = STRIPE_SCENARIOS[$("stripe-scenario-select").value];
      paymentMethod = scenario.pm;
      retryPaymentMethod = scenario.retry || null;
    } else {
      paymentMethod = MOCK_SCENARIOS[$("mock-scenario-select").value].pm;
    }

    const result = await api("POST", `/api/orders/${state.order.orderRef}/pay`, {
      paymentMethod,
      retryPaymentMethod,
    });
    $("pay-form").querySelectorAll("button, select").forEach((el) => (el.disabled = true));
    $("pay-button").textContent = "Submitted";
    await renderResult(result);
  } catch (err) {
    showError("pay-error", err.message);
    setBusy("pay-button", false, "Pay");
  }
}

async function createStripePaymentMethod() {
  const { error: submitError } = await state.elements.submit();
  if (submitError) throw new Error(submitError.message);
  const name = document.querySelector('[name="name"]').value;
  const email = document.querySelector('[name="email"]').value;
  const { error, paymentMethod } = await state.stripe.createPaymentMethod({
    elements: state.elements,
    params: { billing_details: { name, email } },
  });
  if (error) throw new Error(error.message);
  return paymentMethod.id;
}

async function renderResult(result) {
  $("result-card").classList.remove("hidden");
  const headline = $("result-headline");
  const tone = { authorized: "ok", requires_action: "warn", pending: "warn" }[result.outcome] || "danger";
  headline.className = `notice ${tone}`;
  headline.replaceChildren();
  const strong = document.createElement("strong");
  strong.textContent = headlineFor(result);
  headline.append(strong, result.message || "");

  const list = $("attempts");
  list.replaceChildren();
  for (const a of result.attempts || []) {
    const li = document.createElement("li");
    const meta = document.createElement("span");
    meta.className = "meta";
    const processor = PROCESSOR_NAMES[a.acquirer] || a.acquirer || "";
    meta.textContent = ` · ${processor} · ${a.paymentMethod}${a.httpStatus ? ` · HTTP ${a.httpStatus}` : ""}`;
    const tag = a.result === "approved" ? badge("approved", "ok") : badge(a.code || a.result, "danger");
    li.append(tag, ` ${a.category ? `${a.category} → ${a.action}` : a.result}`, meta);
    if (a.message) li.append(document.createElement("br"), a.message);
    list.append(li);
  }

  if (result.outcome === "requires_action") {
    $("status-line").textContent = "Waiting for 3D Secure…";
    state.stripe ||= Stripe(state.config.publishableKey);
    const { error } = await state.stripe.handleNextAction({ clientSecret: result.clientSecret });
    if (error) {
      $("status-line").textContent = `3D Secure failed: ${error.message}`;
      return;
    }
  }

  if (["authorized", "requires_action", "pending"].includes(result.outcome)) {
    pollStatus();
  } else {
    $("status-line").textContent = "Final: no authorization, nothing to capture.";
  }
}

async function pollStatus() {
  const line = $("status-line");
  line.textContent = "Waiting for the acquirer webhook and post-auth check…";
  for (const delay of POLL_DELAYS_MS) {
    await new Promise((r) => setTimeout(r, delay));
    let status;
    try {
      status = await api("GET", `/api/orders/${state.order.orderRef}/status`);
    } catch (err) {
      line.textContent = `Status check failed: ${err.message}`;
      return;
    }
    line.replaceChildren(badge(status.status, statusTone(status.status)), ` ${status.detail || ""}`);
    if (status.status === "captured") {
      const note = document.createElement("span");
      note.className = "subtle small";
      note.textContent = " · Sent to the warehouse: watch your inbox for the order confirmation, then the delivery booking.";
      line.append(document.createElement("br"), note);
    }
    if (FINAL_STATUSES.includes(status.status)) return;
  }
  line.append(" (stopped polling; check the n8n executions for what happened next)");
}

function headlineFor(result) {
  switch (result.outcome) {
    case "authorized":
      return result.failover
        ? `Authorized by the backup processor (failover from ${PROCESSOR_NAMES[result.failover.from]}).`
        : "Authorized. Capture is decided by the events workflow.";
    case "requires_action": return "Authentication required (3D Secure).";
    case "pending": return "Pending: the acquirer will confirm by webhook.";
    case "declined": return `Declined: ${result.decline?.shopperMessage || "payment was declined"}`;
    default: return "Payment failed";
  }
}

function statusTone(status) {
  if (status === "captured") return "ok";
  if (["authorized", "held_for_review", "pending", "requires_action"].includes(status)) return "warn";
  return "danger";
}

// ---------- helpers ----------

async function api(method, url, body) {
  const response = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (HTTP ${response.status})`);
  return data;
}

function fillSelect(select, options) {
  select.replaceChildren(
    ...options.map(({ value, label }) => {
      const opt = document.createElement("option");
      opt.value = value;
      opt.textContent = label;
      return opt;
    })
  );
}

function addFact(dl, term, value) {
  const dt = document.createElement("dt");
  dt.textContent = term;
  const dd = document.createElement("dd");
  dd.append(value ?? "–");
  dl.append(dt, dd);
}

function badge(text, tone = "") {
  const span = document.createElement("span");
  span.className = `badge ${tone}`.trim();
  span.textContent = text;
  return span;
}

function formatMoney(minor, currency) {
  return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(minor / 100);
}

function showError(id, message) {
  $(id).textContent = message;
}

function setBusy(id, busy, label) {
  const btn = $(id);
  btn.disabled = busy;
  btn.textContent = label;
}
