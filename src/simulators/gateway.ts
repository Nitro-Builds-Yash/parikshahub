import { Router } from "express";
import { randomUUID } from "node:crypto";
import { hmac } from "../shared/crypto.js";
import { config } from "../shared/config.js";
import { log } from "../shared/logger.js";

// Payment gateway simulator. Behaves like a real one in the ways that hurt:
// charge calls can time out after the money has moved, callbacks arrive late
// or twice, and the status API can disagree with callbacks for a while.
type Txn = { txnId: string; orderId: string; status: "SUCCESS" | "FAILED"; amountPaise: number };
type Order = { orderId: string; callbackUrl: string; txns: Txn[]; lastCallback?: object };

const orders = new Map<string, Order>();
const settlementLog: { orderId: string; txnId: string; amountPaise: number }[] = []; // append-only capture report
const refunds = new Map<string, { refundId: string; txnId: string; amountPaise: number }>();
const faults = {
  timeoutNext: 0, // charge calls that hang past the client's timeout (money still moves)
  failNext: 0, // charge calls that are declined
  duplicateCaptureNext: 0, // capture a second txn even if the order is paid
  duplicateCallback: false, // send every callback twice
  dropCallbacks: false, // never send callbacks (only status query works)
  callbackDelayMs: 200,
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sendCallback(order: Order, payload: object) {
  order.lastCallback = payload;
  const body = JSON.stringify(payload);
  try {
    await fetch(order.callbackUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-signature": hmac(config.gateway.secret, body) },
      body,
    });
  } catch (e: any) {
    log.warn({ err: e.message }, "gateway sim: callback delivery failed");
  }
}

export const gatewayRouter = Router();

gatewayRouter.post("/charge", async (req, res) => {
  const { orderId, amountPaise, callbackUrl } = req.body;
  let order = orders.get(orderId);
  if (!order) orders.set(orderId, (order = { orderId, callbackUrl, txns: [] }));
  const paid = order.txns.find((t) => t.status === "SUCCESS");
  // Idempotent by order id, like a real gateway order... unless the fault says otherwise.
  if (paid && faults.duplicateCaptureNext <= 0) return res.json({ status: "SUCCESS", txnId: paid.txnId });
  if (paid) faults.duplicateCaptureNext--;

  const failed = faults.failNext > 0 && faults.failNext-- > 0;
  const txn: Txn = { txnId: `TXN-${randomUUID().slice(0, 8)}`, orderId, status: failed ? "FAILED" : "SUCCESS", amountPaise };
  order.txns.push(txn);
  if (txn.status === "SUCCESS") settlementLog.push({ orderId, txnId: txn.txnId, amountPaise });

  const payload = { orderId, txnId: txn.txnId, status: txn.status };
  if (!faults.dropCallbacks) {
    setTimeout(() => sendCallback(order!, payload), faults.callbackDelayMs);
    if (faults.duplicateCallback) setTimeout(() => sendCallback(order!, payload), faults.callbackDelayMs + 300);
  }
  if (faults.timeoutNext > 0) {
    faults.timeoutNext--;
    await sleep(config.gateway.timeoutMs + 3000); // client gave up long ago
  }
  res.json({ status: txn.status, txnId: txn.txnId });
});

gatewayRouter.get("/orders/:id", (req, res) => {
  const o = orders.get(req.params.id);
  if (!o) return res.status(404).json({ error: "unknown order" });
  const status = o.txns.some((t) => t.status === "SUCCESS") ? "SUCCESS" : o.txns.length ? "FAILED" : "PENDING";
  res.json({ orderId: o.orderId, status, txns: o.txns.map(({ txnId, status }) => ({ txnId, status })) });
});

// Settlement report: every capture, in order. Real gateways publish this daily.
gatewayRouter.get("/settlements", (req, res) => {
  const from = Number(req.query.from ?? 0);
  const captures = settlementLog.slice(from, from + 1000);
  res.json({ captures, next: from + captures.length });
});

gatewayRouter.post("/refunds", (req, res) => {
  const { refundId, txnId, amountPaise } = req.body;
  if (!refunds.has(refundId)) refunds.set(refundId, { refundId, txnId, amountPaise });
  res.json({ status: "REFUNDED", refundId });
});

// --- control plane for scenarios ---
gatewayRouter.post("/control/faults", (req, res) => {
  Object.assign(faults, req.body);
  res.json(faults);
});
// Re-send the last callback for an order: "the second copy arrives an hour late".
gatewayRouter.post("/control/replay-callback", async (req, res) => {
  const o = orders.get(req.body.orderId);
  if (!o?.lastCallback) return res.status(404).json({ error: "no callback to replay" });
  await sendCallback(o, o.lastCallback);
  res.json({ replayed: o.lastCallback });
});
gatewayRouter.get("/control/ledger", (_req, res) => {
  const captures = [...orders.values()].flatMap((o) => o.txns.filter((t) => t.status === "SUCCESS"));
  res.json({ captures, refunds: [...refunds.values()] });
});
gatewayRouter.post("/control/reset", (_req, res) => {
  orders.clear();
  refunds.clear(); // settlement log is append-only and survives resets (cursors point into it)
  Object.assign(faults, { timeoutNext: 0, failNext: 0, duplicateCaptureNext: 0, duplicateCallback: false, dropCallbacks: false, callbackDelayMs: 200 });
  res.json({ ok: true });
});
