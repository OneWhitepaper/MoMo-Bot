import assert from "node:assert/strict";
import test from "node:test";
import { renderRechargeCheckout } from "../src/recharge-checkout.ts";

const fixture = {
  now: new Date("2026-11-22T08:00:00.000Z"),
  consoleOrigin: "https://console.example.test",
  cashierOrigin: "https://cashier.example.test",
  callbackOrigin: "https://gateway.example.test",
  accountId: "11111111-1111-4111-8111-111111111111",
  receiptId: "22222222-2222-4222-8222-222222222222",
};
const origins = new Map([[fixture.cashierOrigin, fixture.callbackOrigin]]);
const binding = { accountId: fixture.accountId, receiptId: fixture.receiptId, consoleOrigin: fixture.consoleOrigin, method: "alipay" as const, amountMinor: "6800" };
const data = {
  action: fixture.cashierOrigin + "/submit.php",
  expiresAt: "2026-11-22T08:04:00.000000123Z",
  fields: {
    pid: "synthetic-merchant", type: "alipay", out_trade_no: "1234567890",
    notify_url: fixture.callbackOrigin + "/api/momo/payments/zpay/notify",
    return_url: `${fixture.consoleOrigin}/billing/recharge/return/${fixture.accountId}/${fixture.receiptId}`,
    name: 'MoMo "<测试充值>"', money: "68.00", param: fixture.receiptId, sign: "1".repeat(32), sign_type: "MD5",
  },
};

function render(value: unknown = data, expected = binding) {
  return renderRechargeCheckout(value, origins, expected, fixture.now);
}

test("produces a manual, isolated POST form for the original purchase", async () => {
  const response = render();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("content-security-policy"), "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action https://cashier.example.test");
  const body = await response.text();
  assert.match(body, /<form method="post" action="https:\/\/cashier\.example\.test\/submit\.php">/);
  assert.match(body, /name="out_trade_no" value="1234567890"/);
  assert.match(body, /name="name" value="MoMo &quot;&lt;测试充值&gt;&quot;"/);
  assert.match(body, /<button type="submit">前往支付<\/button>/);
  assert.doesNotMatch(body, /<script|onload=|http-equiv|<iframe|<link/i);
});

test("declines destinations that do not exactly match the configured cashier and callbacks", () => {
  for (const action of ["https://outside.example.test/submit.php", `${data.action}?account=unexpected`, `${data.action}#ignored`, "https://cashier.example.test:443/submit.php", "https://@cashier.example.test/submit.php", "https://cashier.example.test/sub/../submit.php"]) {
    assert.throws(() => render({ ...data, action }), { code: "recharge_checkout_unavailable" });
  }
  for (const fields of [
    { ...data.fields, notify_url: "https://outside.example.test/api/momo/payments/zpay/notify" },
    { ...data.fields, return_url: `${data.fields.return_url}?status=paid` },
    { ...data.fields, return_url: data.fields.return_url.replace(fixture.accountId, "33333333-3333-4333-8333-333333333333") },
    { ...data.fields, param: fixture.accountId },
    { ...data.fields, return_url: data.fields.return_url.replace(fixture.receiptId, encodeURIComponent(fixture.receiptId + "/")) },
  ]) assert.throws(() => render({ ...data, fields }), { code: "recharge_checkout_unavailable" });
});

test("refuses stale, mismatched and unexpected fields without returning private input", () => {
  for (const value of [
    { ...data, expiresAt: "2026-11-22T08:00:00.000Z" },
    { ...data, expiresAt: "2026-11-22T08:06:00Z" },
    { ...data, expiresAt: "2026-02-30T08:03:00Z" },
    { ...data, fields: { ...data.fields, money: "67.99" } },
    { ...data, fields: { ...data.fields, money: "068.00" } },
    { ...data, fields: { ...data.fields, type: "wxpay" } },
    { ...data, fields: { ...data.fields, sign: "fixture-private-value" } },
    { ...data, fields: { ...data.fields, HTML: "fixture-private-value" } },
  ]) assert.throws(() => render(value), { code: "recharge_checkout_unavailable", message: "暂时无法继续此订单的付款。" });
});
