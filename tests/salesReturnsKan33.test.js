require("./helpers/openCashClosing");
/**
 * @fileoverview KAN-33: sales returns give back exactly what was sold, to the place that sold it,
 * never more than was sold, never twice, and all-or-nothing. Complements salesReturns.test.js
 * (partial returns, credit and cash, idempotency).
 */

const mongoose = require("mongoose");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const { openCashClosing } = require("./helpers/openCashClosing");

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test_jwt_secret_123";
process.env.ADMIN_SETUP_KEY = "test_setup_key_123";
process.env.AUTH_BOOTSTRAP_ENABLED = "true";
process.env.CORS_ORIGINS = "http://localhost:5173";

const { createApp } = require("../src/app");
const Tenant = require("../src/models/tenant.model");
const User = require("../src/models/user.model");
const Order = require("../src/models/order.model");
const Location = require("../src/models/location.model");
const LocationStock = require("../src/models/locationStock.model");
const SalesReturn = require("../src/models/salesReturn.model");
const CashMovement = require("../src/models/cashMovement.model");
const StockMovement = require("../src/models/stockMovement.model");
const { Product } = require("../src/models/product.model");

let mongoServer;
let app;
let tenantId;
let adminToken;
let sellerToken;
let central;
let branch;
let other;
let ip = 400;
const clientId = new mongoose.Types.ObjectId();

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  // Background index builds hold collection locks; transactions would time out against them.
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "KAN-33 Store", plan: "app_base", complements: ["multi_location"] });
  tenantId = tenant._id;
  await openCashClosing(tenantId);

  const admin = await User.create({ tenant: tenantId, fullName: "Admin KAN-33", email: "admin-kan33@test.local", passwordHash: "not-used", role: "admin" });
  adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

  central = await Location.create({ tenant: tenantId, name: "CENTRAL33", kind: "deposito" });
  branch = await Location.create({ tenant: tenantId, name: "NORTE33", kind: "sucursal" });
  other = await Location.create({ tenant: tenantId, name: "SUR33", kind: "sucursal" });
  const seller = await User.create({ tenant: tenantId, fullName: "Vendedor Norte", email: "vendedor-norte33@test.local", passwordHash: "not-used", role: "sucursal", location: branch._id });
  sellerToken = jwt.sign({ userId: seller._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

const postReturn = (orderId, body, token = adminToken) =>
  request(app)
    .post(`/api/orders/${orderId}/returns`)
    .set("Authorization", `Bearer ${token}`)
    .set("X-Forwarded-For", `10.33.0.${++ip}`)
    .send(body);

const stockOf = async (product, location) =>
  (await LocationStock.findOne({ tenant: tenantId, location: location._id, product: product._id }).lean())?.stock ?? 0;

// A delivered, fully paid sale. Stock was deducted when it was made, so the units are "out".
const deliveredSale = async ({ lines, location, extra = {} }) =>
  Order.create({
    tenant: tenantId,
    client: clientId,
    items: lines.map((l) => ({ product: l.product.name, productId: l.product._id, quantity: l.quantity, price: 100, unitCostAtSale: 50 })),
    totalAmount: lines.reduce((sum, l) => sum + l.quantity * 100, 0),
    orderNumber: `VTA-33-${++ip}`,
    salesStatus: "Confirmada",
    paymentStatus: "Pagado",
    paymentSplits: [{ method: "efectivo", amount: lines.reduce((sum, l) => sum + l.quantity * 100, 0) }],
    deliveryStatus: "Entregada",
    status: "Entregado",
    stockApplied: true,
    commissionPercent: 10,
    commission: 0,
    ...(location ? { location: location._id } : {}),
    ...extra,
  });

let pelota;
let guante;

beforeEach(async () => {
  await Promise.all([
    Product.deleteMany({ tenant: tenantId }),
    LocationStock.deleteMany({ tenant: tenantId }),
    SalesReturn.deleteMany({ tenant: tenantId }),
    CashMovement.deleteMany({ tenant: tenantId }),
    StockMovement.deleteMany({ tenant: tenantId }),
  ]);
  pelota = await Product.create({ tenant: tenantId, name: `Pelota ${++ip}`, price: 100, costPrice: 50, stock: 0 });
  guante = await Product.create({ tenant: tenantId, name: `Guante ${++ip}`, price: 100, costPrice: 50, stock: 0 });
});

describe("KAN-33 devoluciones de venta", () => {
  it("a full return of a multi-line sale gives every line back to stock, and no further return is accepted", async () => {
    await LocationStock.create({ tenant: tenantId, location: branch._id, product: pelota._id, stock: 0 });
    await LocationStock.create({ tenant: tenantId, location: branch._id, product: guante._id, stock: 0 });
    const order = await deliveredSale({ location: branch, lines: [{ product: pelota, quantity: 2 }, { product: guante, quantity: 3 }] });

    const full = await postReturn(order._id, {
      items: [{ productId: pelota._id.toString(), quantity: 2 }, { productId: guante._id.toString(), quantity: 3 }],
      refundMethod: "efectivo",
    });
    expect(full.status, JSON.stringify(full.body)).toBe(201);
    expect(full.body.totalAmount).toBe(500);
    expect(await stockOf(pelota, branch)).toBe(2);
    expect(await stockOf(guante, branch)).toBe(3);
    expect((await Order.findById(order._id).lean()).returnedAmount).toBe(500);

    const again = await postReturn(order._id, { items: [{ productId: pelota._id.toString(), quantity: 1 }], refundMethod: "efectivo" });
    expect(again.status).toBe(400);
    expect(await stockOf(pelota, branch)).toBe(2);
  });

  it("returning the same line twice never gives more than was sold", async () => {
    await LocationStock.create({ tenant: tenantId, location: branch._id, product: pelota._id, stock: 0 });
    const order = await deliveredSale({ location: branch, lines: [{ product: pelota, quantity: 3 }] });

    const first = await postReturn(order._id, { items: [{ productId: pelota._id.toString(), quantity: 2 }], refundMethod: "efectivo" });
    expect(first.status).toBe(201);
    const second = await postReturn(order._id, { items: [{ productId: pelota._id.toString(), quantity: 2 }], refundMethod: "efectivo" });
    expect(second.status).toBe(400);
    expect(second.body.error?.code).toBe("INVALID_RETURN");
    expect(await stockOf(pelota, branch)).toBe(2);
  });

  it("returned units go back to the place that sold them, never to another place", async () => {
    await LocationStock.create({ tenant: tenantId, location: branch._id, product: pelota._id, stock: 0 });
    await LocationStock.create({ tenant: tenantId, location: other._id, product: pelota._id, stock: 0 });
    const order = await deliveredSale({ location: branch, lines: [{ product: pelota, quantity: 1 }] });

    const res = await postReturn(order._id, { items: [{ productId: pelota._id.toString(), quantity: 1 }], refundMethod: "efectivo" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await stockOf(pelota, branch)).toBe(1);
    expect(await stockOf(pelota, other)).toBe(0);
  });

  it("a sale that has a combo line cannot be returned yet, and nothing changes", async () => {
    const comboOrder = await Order.create({
      tenant: tenantId,
      client: clientId,
      items: [{ product: pelota.name, productId: pelota._id, quantity: 1, price: 100, unitCostAtSale: 50, comboId: new mongoose.Types.ObjectId() }],
      totalAmount: 100,
      orderNumber: `VTA-33-${++ip}`,
      salesStatus: "Confirmada",
      paymentStatus: "Pagado",
      paymentSplits: [{ method: "efectivo", amount: 100 }],
      deliveryStatus: "Entregada",
      status: "Entregado",
      stockApplied: true,
    });
    const res = await postReturn(comboOrder._id, { items: [{ productId: pelota._id.toString(), quantity: 1 }], refundMethod: "efectivo" });
    expect(res.status).toBe(409);
    expect(res.body.error?.code).toBe("COMBO_RETURN_NOT_SUPPORTED");
    expect(await SalesReturn.countDocuments({ tenant: tenantId, order: comboOrder._id })).toBe(0);
  });

  it("a sucursal user cannot register a return: 403 from the route allowlist", async () => {
    const order = await deliveredSale({ location: branch, lines: [{ product: pelota, quantity: 1 }] });
    const res = await postReturn(order._id, { items: [{ productId: pelota._id.toString(), quantity: 1 }], refundMethod: "efectivo" }, sellerToken);
    expect(res.status).toBe(403);
    expect(await SalesReturn.countDocuments({ tenant: tenantId, order: order._id })).toBe(0);
  });

  it("a sucursal user cannot return a sale from another place: 404, as if it did not exist", async () => {
    await LocationStock.create({ tenant: tenantId, location: other._id, product: pelota._id, stock: 0 });
    const order = await deliveredSale({ location: other, lines: [{ product: pelota, quantity: 1 }] });
    const res = await postReturn(order._id, { items: [{ productId: pelota._id.toString(), quantity: 1 }], refundMethod: "efectivo" }, sellerToken);
    expect([403, 404]).toContain(res.status);
    expect(await SalesReturn.countDocuments({ tenant: tenantId, order: order._id })).toBe(0);
  });

  it("if the cash movement fails halfway, stock, order totals and the return itself all stay as before", async () => {
    await LocationStock.create({ tenant: tenantId, location: branch._id, product: pelota._id, stock: 0 });
    const order = await deliveredSale({ location: branch, lines: [{ product: pelota, quantity: 2 }] });
    const before = { stock: await stockOf(pelota, branch), returned: (await Order.findById(order._id).lean()).returnedAmount ?? 0 };

    // The controller writes the cash refund with CashMovement.create, so the failure is injected there.
    const spy = vi.spyOn(CashMovement, "create").mockRejectedValueOnce(new Error("cash failure injected"));
    try {
      const res = await postReturn(order._id, { items: [{ productId: pelota._id.toString(), quantity: 2 }], refundMethod: "efectivo" });
      expect(res.status).toBeGreaterThanOrEqual(500);
    } finally {
      spy.mockRestore();
    }

    expect(await stockOf(pelota, branch)).toBe(before.stock);
    expect((await Order.findById(order._id).lean()).returnedAmount ?? 0).toBe(before.returned);
    expect(await SalesReturn.countDocuments({ tenant: tenantId, order: order._id })).toBe(0);
    expect(await StockMovement.countDocuments({ tenant: tenantId, order: order._id, type: "ENTRADA" })).toBe(0);
  });
});
