/**
 * @fileoverview Partial sales returns: stock, client account, cash, order totals and the access and
 * idempotency rules of POST /api/orders/:id/returns.
 */

const mongoose = require("mongoose");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test_jwt_secret_123";
process.env.ADMIN_SETUP_KEY = "test_setup_key_123";
process.env.AUTH_BOOTSTRAP_ENABLED = "true";
process.env.CORS_ORIGINS = "http://localhost:5173";

const { createApp } = require("../src/app");
const Tenant = require("../src/models/tenant.model");
const User = require("../src/models/user.model");
const Order = require("../src/models/order.model");
const SalesReturn = require("../src/models/salesReturn.model");
const ClientAccountEntry = require("../src/models/clientAccountEntry.model");
const CashMovement = require("../src/models/cashMovement.model");
const { Product } = require("../src/models/product.model");

let mongoServer;
let app;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  // Background index builds hold collection locks; transactions would time out against them.
  // Product's partial index is not supported by the test MongoDB build; its failure is ignored here.
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

const tokenFor = (user) => jwt.sign({ userId: user._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

describe("partial sales returns", () => {
  let tenantId;
  let token;
  let product;
  let order;
  let lateOrder;
  let unappliedOrder;
  const clientId = new mongoose.Types.ObjectId();

  beforeAll(async () => {
    const tenant = await Tenant.create({ name: "Returns Store", plan: "app_base" });
    tenantId = tenant._id;

    const admin = await User.create({
      tenant: tenantId,
      fullName: "Admin Devoluciones",
      email: "admin-returns@test.local",
      passwordHash: "not-used-in-tests",
      role: "admin",
    });
    token = tokenFor(admin);

    // 10 units in stock, 3 already sold (stock was deducted at sale time)
    product = await Product.create({ tenant: tenantId, name: "Pelota", stock: 7, price: 100 });

    order = await Order.create({
      tenant: tenantId,
      client: clientId,
      items: [{ product: "Pelota", productId: product._id, quantity: 3, price: 100, unitCostAtSale: 60 }],
      totalAmount: 300,
      orderNumber: "VTA-RET-1",
      salesStatus: "Confirmada",
      paymentStatus: "Parcial",
      deliveryStatus: "Entregada",
      status: "Entregado",
      stockApplied: true,
      paymentSplits: [{ method: "efectivo", amount: 250 }],
      commissionPercent: 10,
      commission: 6,
    });

    lateOrder = await Order.create({
      tenant: tenantId,
      client: clientId,
      items: [{ product: "Pelota", productId: product._id, quantity: 1, price: 100, unitCostAtSale: 60 }],
      totalAmount: 100,
      salesStatus: "Confirmada",
      deliveryStatus: "Pendiente",
      status: "Confirmada",
      stockApplied: true,
    });

    unappliedOrder = await Order.create({
      tenant: tenantId,
      client: clientId,
      items: [{ product: "Pelota", productId: product._id, quantity: 1, price: 100, unitCostAtSale: 60 }],
      totalAmount: 100,
      salesStatus: "Confirmada",
      deliveryStatus: "Entregada",
      status: "Entregado",
      stockApplied: false,
    });
  });

  const postReturn = (orderId, body, headers = {}) => {
    const req = request(app).post(`/api/orders/${orderId}/returns`).set("Authorization", `Bearer ${token}`);
    for (const [key, value] of Object.entries(headers)) req.set(key, value);
    return req.send(body);
  };

  it("restores stock, credits the debt first and refunds the rest in cash", async () => {
    const res = await postReturn(order._id, {
      items: [{ productId: product._id.toString(), quantity: 2 }],
      refundMethod: "efectivo",
    });

    expect(res.status).toBe(201);
    expect(res.body.totalAmount).toBe(200);
    // debt is 300 - 250 paid = 50: that part reduces the debt, the other 150 goes back in cash
    expect(res.body.creditAmount).toBe(50);
    expect(res.body.refundAmount).toBe(150);

    const updatedProduct = await Product.findById(product._id).lean();
    expect(updatedProduct.stock).toBe(9);

    const updatedOrder = await Order.findById(order._id).lean();
    expect(updatedOrder.returnedAmount).toBe(200);
    // margin 120 before, 40 left after returning 2 units (40 each): 6 x 40/120 = 2
    // The original snapshot stays; the returned part is recorded separately.
    expect(updatedOrder.commission).toBe(6);
    expect(updatedOrder.commissionReturned).toBe(4);

    const credit = await ClientAccountEntry.findOne({ order: order._id, type: "CREDIT_NOTE" }).lean();
    expect(credit.amount).toBe(50);
    expect(credit.sign).toBe(-1);

    const cash = await CashMovement.findOne({ tenant: tenantId, category: "devolucion_venta" }).lean();
    expect(cash.type).toBe("expense");
    expect(cash.amount).toBe(150);
  });

  it("rejects more units than remain to return", async () => {
    // 3 sold, 2 already returned: only 1 left
    const res = await postReturn(order._id, {
      items: [{ productId: product._id.toString(), quantity: 2 }],
    });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("INVALID_RETURN");
  });

  it("does not register a return for an order that was not delivered", async () => {
    const res = await postReturn(lateOrder._id, {
      items: [{ productId: product._id.toString(), quantity: 1 }],
    });

    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain("ORDER_NOT_DELIVERED");
  });

  it("does not move stock when the sale never deducted it", async () => {
    const before = (await Product.findById(product._id).lean()).stock;

    const res = await postReturn(unappliedOrder._id, {
      items: [{ productId: product._id.toString(), quantity: 1 }],
    });

    expect(res.status).toBe(201);
    const after = (await Product.findById(product._id).lean()).stock;
    expect(after).toBe(before);
  });

  it("replays the same return for a repeated Idempotency-Key without writing twice", async () => {
    const payload = { items: [{ productId: product._id.toString(), quantity: 1 }] };
    const headers = { "Idempotency-Key": "return-key-1" };

    const first = await postReturn(order._id, payload, headers);
    const replay = await postReturn(order._id, payload, headers);

    expect(first.status).toBe(201);
    expect(replay.status).toBe(200);
    expect(replay.body._id).toBe(first.body._id);

    const count = await SalesReturn.countDocuments({ order: order._id });
    expect(count).toBe(2);
  });

  it("a second partial return gives back only the commission still owed, never twice", async () => {
    // Own order: the shared fixture is already returned by the cases above.
    const fresh = await Order.create({
      tenant: tenantId,
      client: clientId,
      items: [{ product: "Pelota", productId: product._id, quantity: 3, price: 100, unitCostAtSale: 60 }],
      totalAmount: 300,
      salesStatus: "Confirmada",
      paymentStatus: "Parcial",
      deliveryStatus: "Entregada",
      status: "Entregado",
      stockApplied: true,
      paymentSplits: [{ method: "efectivo", amount: 250 }],
      commissionPercent: 10,
      commission: 6,
    });
    await postReturn(fresh._id, { items: [{ productId: product._id.toString(), quantity: 2 }], refundMethod: "efectivo" });
    const res = await postReturn(fresh._id, { items: [{ productId: product._id.toString(), quantity: 1 }], refundMethod: "efectivo" });
    expect(res.status).toBe(201);

    const updatedOrder = await Order.findById(fresh._id).lean();
    // All 3 units are back: the whole commission snapshot is given back, nothing more.
    expect(updatedOrder.commission).toBe(6);
    expect(updatedOrder.commissionReturned).toBe(6);
    expect(res.body.commissionAdjustment).toBe(2);
  });
});
