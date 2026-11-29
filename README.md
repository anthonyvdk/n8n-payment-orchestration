# Payment orchestration with n8n

A small shop sends payments through **n8n**, which acts as the payment orchestrator. n8n:

- **routes** each payment to an acquirer (BRL to a local BRL acquirer, everything else to Stripe),
- runs a **pre-auth risk check** for higher amounts,
- **authorizes** with manual capture, so authorization and capture are always separate steps,
- **classifies declines** into one model and **fails over** retryable ones to a **backup processor**,
- receives the acquirers' **webhooks**, runs a **post-auth risk check**, and then **captures, holds or cancels**,
- after a successful (captured) payment, **emails the shopper**, sends the order to the **warehouse**, which books **standard or express delivery** with a delivery provider, and **emails the shopper again** once the delivery is booked.

The BRL acquirer, the backup processor, the risk tool, the warehouse and the two delivery providers are mocks that run inside n8n. They behave like real external services (ISO 8583 response codes, asynchronous notifications, a score API), so the whole flow runs without extra sandbox accounts.

## Architecture

```mermaid
flowchart LR
  B["Browser<br/>payment form"] -->|order details, then a token| S["Shop backend<br/>(Express)"]
  S -->|route / pay / status| W1["n8n · Payments API"]
  W1 -->|score| R["n8n · Mock risk API"]
  W1 -->|authorize, manual capture| ST[(Stripe)]
  W1 -->|authorize| MA["n8n · Mock BRL acquirer"]
  W1 -.->|failover after a retryable decline| BK["n8n · Mock backup processor"]
  ST -->|payment_intent.* events| W2["n8n · Acquirer events"]
  MA -->|AUTHORISATION notification| W2
  BK -->|AUTHORISATION notification| W2
  W2 -->|capture / cancel / record hold| ST
  W2 -->|capture / cancel / hold| MA
  W2 -->|capture / cancel / hold| BK
  W2 -->|captured| W4["n8n · Order fulfillment"]
  W4 -->|email: thanks, packaging| E[/Shopper inbox/]
  W4 -->|order webhook| WH["n8n · Mock warehouse"]
  WH -->|book shipment| DP["n8n · Mock delivery provider<br/>standard or express"]
  WH -->|shipment update| W4
  W4 -->|email: delivery booked| E
```

| Part | Responsibility |
|---|---|
| `public/` | Payment form. Card details go only to Stripe.js; the shop receives a `pm_...` token, or a `mock_...` scenario id for the BRL route. |
| `server.js` | Shop backend. Owns the order (the amount is fixed on the server once the order exists) and calls n8n with a shared header key. It never sees card data or the Stripe secret key. |
| `n8n/0-setup-data-tables.json` | Run once after import: creates the three data tables (`demo_orders`, `demo_mock_payments`, `demo_warehouse_orders`). |
| `n8n/1-payments-api.json` | Orchestrator: `payments/route`, `payments/pay`, `payments/status`. Writes each order to the `demo_orders` data table. |
| `n8n/2-acquirer-events.json` | Stripe Trigger plus the mock processors' notification webhook, then the post-auth decision and capture/cancel/hold. |
| `n8n/3-mock-services.json` | Mock BRL acquirer (authorize, notify, capture/cancel/hold, status), mock backup processor, and mock risk API. |
| `n8n/4-order-fulfillment.json` | Sub-workflow, run after a captured payment: order to the warehouse, confirmation email; on the warehouse's update: delivery email. Outlook sends both emails. |
| `n8n/5-mock-logistics.json` | Mock warehouse (accept, pick and pack, book delivery, report back) and two mock delivery providers (standard, express). |

### One payment, step by step

1. **Route.** The shop creates the order and calls `payments/route`. n8n chooses the acquirer and, at or above the threshold (100.00, or BRL 500.00), asks the risk tool for a score: `block` (80+), `hold` (50+) or `allow`.
2. **Tokenize.** The browser shows the chosen acquirer's payment UI. Routing has to happen *before* card entry, because a token only works with the acquirer that issued it. Currency is known up front, so currency routing works; BIN-based routing would need a card vault in front of both acquirers.
3. **Authorize.** `payments/pay` creates and confirms a PaymentIntent with `capture_method=manual` (or calls the mock acquirer). The answer is normalized to one vocabulary. A retryable decline loops back with a new idempotency key and goes to the **backup processor** (failover); any other decline stops.
4. **Post-auth.** When the authorization event arrives, *Acquirer events* reads the risk signal (Stripe Radar `risk_level`, or the acquirer's score) and decides:
   - **capture**: no risk signals
   - **hold**: stay authorized for manual review (pre-auth "hold", Radar *elevated*, acquirer score 50+)
   - **cancel**: release the authorization (Radar *highest*, acquirer score 80+)
5. **Status.** The browser polls `payments/status`, which reports one status vocabulary for both acquirers.
6. **Fulfillment.** A *captured* event (Stripe `payment_intent.succeeded`, or a mock processor's CAPTURE notification) is the successful transaction. *Acquirer events* marks the order captured and starts *Order fulfillment* as a sub-workflow, which:
   - sends the order to the warehouse webhook. The warehouse answers `202`, picks and packs (5 s), then calls the **standard** or **express** delivery provider's API,
   - once the warehouse has accepted it, emails the shopper *"Thanks for your order, we're packaging your goods and preparing to send them"*,
   - receives the warehouse's update once the provider approves the booking, and emails the shopper the carrier, tracking number and expected delivery date.

   A payment that was held for review and captured later by hand in Stripe is fulfilled too.

### Orders and exactly-once fulfillment

The `demo_orders` data table is the source of truth: the Payments API writes the order (amount, delivery choice, address) when payment starts and records the result; *Acquirer events* marks it captured; fulfillment reads it from there and records the warehouse order, carrier and tracking number.

Stripe can deliver the same event twice, sometimes at the same moment. Fulfillment must still run once, so it starts by **claiming** the order: one Data Table update that sets `fulfillmentStatus = started` *only where it is still empty*. The update returns the rows it changed, so exactly one execution gets the row back; any other stops at *Claimed?*. The delivery update uses the same pattern (`delivery_booked` is set once), and the warehouse itself rejects an order reference it already has (`409`), like a real idempotent API.

On a Postgres-backed n8n the claim is a single `UPDATE … WHERE … RETURNING`, so it is atomic. n8n Data Tables have no unique constraint, so "check, then insert" would not be safe; the conditional update is. A dedicated database with a unique index would give the same guarantee outside n8n.

### Decline handling

Stripe's decline codes and the mock acquirer's ISO 8583 response codes are mapped onto the same categories:

| Category | Examples | Action |
|---|---|---|
| `retry_same_card` | `processing_error`, `issuer_not_available` (ISO 91), `try_again_later`, API 5xx | Wait 2 s, fail over to the backup processor; retry there, up to 3 attempts in total |
| `fix_card_details` | `incorrect_cvc`, `expired_card` (ISO 54) | Ask the shopper to fix their card details |
| `use_other_method` | `insufficient_funds` (ISO 51) | Ask for another payment method |
| `final` | `stolen_card` (ISO 43), `lost_card`, `fraudulent`, `do_not_honor` (ISO 05), anything unknown | Stop. Lost, stolen and fraud codes show the shopper only a generic message. |

An unknown code is treated as final, so the workflow never retries a decline it doesn't recognize. Only `retry_same_card` declines fail over: an issuer's "insufficient funds" or "stolen card" answer won't change at another processor.

### Failover to the backup processor

- **When:** a retryable decline at the primary (Stripe or the BRL acquirer). By default the primary gets 1 attempt; `primaryAttemptsBeforeFailover` in **Pay: prepare order** raises that, so the primary is retried first.
- **What the shop sees:** the pay response says which processor holds the payment (`acquirer`) and includes a `failover` object (`from`, `to`, `reason`). Status lookups and the capture go to the backup.
- **Risk decisions carry over:** a pre-auth "hold" travels with the request, so the backup's authorization is held as well.
- **Card data:** in this demo the backup accepts a forwarded reference to the original token. In production the backup needs the card in a form it can charge, such as a **network token** or a vault that forwards the card (e.g. Stripe's Vault and Forward). A Stripe `pm_...` token can only be charged by Stripe.
- **Same-processor retries** still exist, and are used when failover is off or the primary gets more than one attempt. A card typed into the Payment Element is single-use at Stripe, so it is never resent to Stripe; it goes straight to the backup, or back to the shopper if failover is off.

## Setup

### 1. n8n (Cloud)

1. Create three credentials:
   - **Stripe test key** (type *Stripe API*): your `sk_test_...` secret key.
   - **Orchestrator API key** (type *Header Auth*): name `X-Orchestrator-Key`, value a long random string.
   - An Outlook credential (type *Microsoft Outlook OAuth2 API*, any name): sign in with the Microsoft account that should send the shopper emails, then select it in the two email nodes of *Order fulfillment*.
2. Import the six files from `n8n/` (*Workflows → Import from File*). In any node that shows a credential warning, select the matching credential.
3. Open **Setup: create data tables** and run it once (*Execute workflow*). It creates the three data tables; the other workflows find them by name. (n8n looks a table up by a *partial* name match, so the names are chosen so that none contains another: a table called `orders` would also match `warehouse_orders`.)
4. In **Acquirer events**, open the node **Order fulfillment (sub-workflow)** and select the *Order fulfillment* workflow. Sub-workflow calls point at a workflow id, which is different in every n8n instance.
5. Publish/activate the five workflows (Setup doesn't need it). Activating *Acquirer events* registers the webhook endpoint in your Stripe account for you; the Stripe Trigger then checks Stripe's signature on every event with the endpoint's signing secret, and rejects anything unsigned with `401`.

The workflows find each other's URLs automatically (from `$execution.resumeUrl`), so there are no hostnames to configure.

### 2. Shop

```bash
cp .env.example .env    # fill in STRIPE_PUBLISHABLE_KEY, N8N_BASE_URL, N8N_API_KEY
npm install
npm start               # http://localhost:4242
```

`N8N_API_KEY` must equal the value of the **Orchestrator API key** credential.

## Test scenarios

**One command:** with the shop running, `npm run scenarios` runs 18 scenarios through the shop API and checks each outcome (`npm run scenarios -- --only failover` runs a subset). A full run uses roughly 150 n8n executions. Its orders use `example.com` addresses, and fulfillment never emails reserved test domains (`example.com/.net/.org`, `.test`, `.invalid`), so it sends no email.

**By hand:** choose these in the form. Everything else is controlled by the amount, currency and email you enter in step 1. Enter your own email address to receive the two order emails, and pick **Standard** or **Express** delivery: every scenario that ends in *captured* also runs fulfillment.

| Input | Expected result |
|---|---|
| USD, *Approved* | authorized → captured |
| *Insufficient funds* / *Stolen card* / *Expired card* | declined after 1 attempt (`use_other_method` / `final` with generic message / `fix_card_details`) |
| *Processing error → fails over to the backup processor* | Stripe `processing_error` → backup processor approves → captured |
| *Radar: elevated risk* | authorized → **held for review** |
| *Radar: highest risk* | blocked by Radar at authorization (`fraudulent`) |
| *3D Secure required* | browser shows the 3DS challenge → captured |
| Amount 150.00, email `review@example.com` | risk **hold** → authorized → held for review |
| Amount 150.00, email `block@example.com` | **blocked** before authorization |
| BRL, *00 Approved* | mock acquirer → notification → captured |
| BRL, *91 Issuer unavailable → fails over* | BRL acquirer `91` → backup processor approves → captured |
| BRL, *Pending* | pending → notification after 6 s → captured |
| BRL, *high risk* | authorized → **cancelled** (acquirer score 88) |
| BRL 600.00, email `review@example.com` | held for review |
| Any captured payment, *Standard* | warehouse accepts → email 1 → ParcelPost (mock) books it → email 2 with a `PPS…` tracking number, about 4 business days |
| Any captured payment, *Express* | warehouse accepts → email 1 → SwiftExpress (mock) books it → email 2 with a `SWX…` tracking number, next business day |
| Held for review | no emails and no shipment until the payment is captured |

All scenarios except the browser-side 3D Secure challenge were run end to end, through the shop API, against a Stripe sandbox and a local n8n 2.49 instance (sending the emails was tested on n8n Cloud, where the Outlook credential lives). For 3D Secure, the server side was checked: the PaymentIntent returns `requires_action` with a `use_stripe_sdk` next action, which Stripe.js handles in the browser.

## Where to change behaviour

| What | Node (workflow) |
|---|---|
| Routing rules, risk thresholds, risk tool URL | **Route: validate & decide** (Payments API) |
| Block/hold scores, fail-open/closed if the risk tool is down | **Risk decision** (Payments API) |
| Max attempts, wait between retries, failover on/off, attempts on the primary before failover | **Pay: prepare order** (Payments API) |
| Decline categories, ISO 8583 mapping | **Normalize result** (Payments API) |
| Post-auth capture/hold/cancel rules | **Post-auth decision** (Acquirer events) |
| Mock acquirer scenarios | **Mock: authorize** (Mock services) |
| Backup processor behaviour (approve all, or answer 91) | **Backup processor: authorize** (Mock services) |
| Email wording | **Order paid: prepare** and **Delivery update: prepare** (Order fulfillment) |
| Pick-and-pack time, warehouse address | **Warehouse: accept order** (Mock logistics) |
| Carrier names, delivery days, reject a booking | **Standard provider: approve** / **Express provider: approve** (Mock logistics) |
| Data table columns | **Setup: create data tables** (and the Data Table nodes that write them) |

## Notes on n8n Cloud

- One captured test payment uses about 10 executions (payment plus fulfillment), so the trial's 1,000 executions cover roughly 100 test payments. The fulfillment sub-workflow doesn't add to that: [n8n only counts the parent execution](https://docs.n8n.io/build/understand-workflows/understand-executions).
- Retry waits are kept short because of the execution time limit.
- **Personal data in execution logs:** the workflows save successful executions (`saveDataSuccessExecution: all`) so every step can be inspected, which means shopper emails and addresses are stored in the execution history. That's fine for a demo with test data. In production, turn on execution data redaction for these workflows or stop saving successful runs, and set a retention period; the `demo_orders` table holds the data the process actually needs.
- Webhooks between the workflows stand in for calls to outside companies (acquirer, warehouse, delivery providers). Calls inside the merchant's own system (Acquirer events → Order fulfillment) are sub-workflow calls instead.

## Next steps toward production

- Replace the mock BRL acquirer with a real one (e.g. Mercado Pago or EBANX, which also support Pix). Only the authorize/capture calls and the two normalizers know the acquirer's format.
- Replace the mock risk API with a real provider (e.g. MaxMind minFraud). The **Risk decision** node expects `{ score, reasons }`.
- Move the shop's own order store from memory to a database (the n8n side already keeps orders in a data table).
- Handle a rejected delivery booking (another provider, or an address check) instead of only logging it.
- Add a review queue for held payments, with an alert before the authorization expires (about 7 days for online card payments).
- For BIN or country-of-card routing, collect cards through a vault that can forward to several acquirers.
