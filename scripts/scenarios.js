#!/usr/bin/env node
// Runs the test scenarios against the shop API and checks each outcome.
//
//   npm run scenarios                     all scenarios against http://localhost:4242
//   npm run scenarios -- --only failover  only scenarios whose name contains "failover"
//   SHOP_URL=http://localhost:4343 npm run scenarios
//
// Needs the shop running (npm start) with the n8n workflows published.
// Cost: each scenario uses n8n executions (a captured one about 10), so a full run
// uses roughly 150. Orders use example.com addresses, which fulfillment never emails.

const SHOP = (process.env.SHOP_URL || 'http://localhost:4242').replace(/\/+$/, '');
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
const FINAL = ['captured', 'canceled', 'held_for_review', 'declined'];

const usd = { currency: 'USD', country: 'US' };
const brl = { currency: 'BRL', country: 'BR' };
// [name, order fields, payment method, expected pay outcome, expected final status]
const SCENARIOS = [
  ['stripe approve', { amount: '19.99', ...usd }, 'pm_card_visa', 'authorized', 'captured'],
  ['stripe approve, express delivery', { amount: '24.99', ...usd, delivery: 'express' }, 'pm_card_visa', 'authorized', 'captured'],
  ['stripe insufficient funds', { amount: '19.99', ...usd }, 'pm_card_visa_chargeDeclinedInsufficientFunds', 'declined'],
  ['stripe stolen card', { amount: '19.99', ...usd }, 'pm_card_visa_chargeDeclinedStolenCard', 'declined'],
  ['stripe expired card', { amount: '19.99', ...usd }, 'pm_card_chargeDeclinedExpiredCard', 'declined'],
  ['stripe processing error → failover', { amount: '19.99', ...usd }, 'pm_card_chargeDeclinedProcessingError', 'authorized', 'captured'],
  ['stripe radar elevated → hold', { amount: '19.99', ...usd }, 'pm_card_riskLevelElevated', 'authorized', 'held_for_review'],
  ['stripe radar highest → blocked', { amount: '19.99', ...usd }, 'pm_card_riskLevelHighest', 'declined'],
  ['stripe 3d secure required', { amount: '19.99', ...usd }, 'pm_card_authenticationRequired', 'requires_action'],
  ['risk hold (review@)', { amount: '150.00', ...usd, email: 'review@example.com' }, 'pm_card_visa', 'authorized', 'held_for_review'],
  ['risk block (block@)', { amount: '150.00', ...usd, email: 'block@example.com' }, null, 'blocked'],
  ['risk allow (high amount)', { amount: '150.00', ...usd }, 'pm_card_visa', 'authorized', 'captured'],
  ['brl approve, express delivery', { amount: '99.90', ...brl, delivery: 'express' }, 'mock_approve', 'authorized', 'captured'],
  ['brl insufficient funds (51)', { amount: '99.90', ...brl }, 'mock_insufficient_funds', 'declined'],
  ['brl stolen card (43)', { amount: '99.90', ...brl }, 'mock_stolen_card', 'declined'],
  ['brl issuer unavailable (91) → failover', { amount: '99.90', ...brl }, 'mock_issuer_unavailable', 'authorized', 'captured'],
  ['brl pending → approved later', { amount: '99.90', ...brl }, 'mock_pending_approve', 'pending', 'captured'],
  ['brl high acquirer risk → cancel', { amount: '99.90', ...brl }, 'mock_high_risk', 'authorized', 'canceled'],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, path, body) {
  const res = await fetch(SHOP + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function run([name, order, pm, expectOutcome, expectFinal]) {
  const o = await api('POST', '/api/orders', {
    name: 'Scenario Runner', email: 'scenarios@example.com', delivery: 'standard',
    line1: '1 Test Street', postalCode: '12345', city: 'Testville', ...order,
  });
  if (o.status !== 200) return { ok: false, detail: `order HTTP ${o.status}: ${o.body.error || ''}` };
  if (!pm) return { ok: (o.body.blocked ? 'blocked' : 'allowed') === expectOutcome, detail: o.body.blocked ? 'blocked' : 'allowed' };

  const p = await api('POST', `/api/orders/${o.body.orderRef}/pay`, { paymentMethod: pm });
  if (p.status !== 200) return { ok: false, detail: `pay HTTP ${p.status}: ${p.body.error || ''}` };
  const path = (p.body.attempts || []).map((a) => `${a.acquirer}:${a.code || a.result}`).join(' → ');
  let detail = `${p.body.outcome} [${path}]`;
  let ok = p.body.outcome === expectOutcome;

  if (ok && expectFinal) {
    let status = {};
    for (let i = 0; i < 15 && !FINAL.includes(status.status); i++) {
      await sleep(2000);
      status = (await api('GET', `/api/orders/${o.body.orderRef}/status`)).body;
    }
    detail += ` → ${status.status}`;
    ok = status.status === expectFinal;
  }
  return { ok, detail };
}

(async () => {
  const list = SCENARIOS.filter(([n]) => !only || n.includes(only));
  if (!list.length) return console.log(`No scenario matches "${only}".`);
  console.log(`Running ${list.length} scenario(s) against ${SHOP}\n`);
  let failed = 0;
  for (const s of list) {
    let r;
    try { r = await run(s); } catch (e) { r = { ok: false, detail: e.message }; }
    if (!r.ok) failed++;
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${s[0].padEnd(40)} ${r.detail}`);
  }
  console.log(`\n${list.length - failed}/${list.length} passed`);
  process.exitCode = failed ? 1 : 0;
})();
