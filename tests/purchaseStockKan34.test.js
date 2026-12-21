/**
 * @fileoverview KAN-34: stock entries from purchases. A receipt adds exactly what was really
 * received, once, to the central deposit; presentations convert to base units; the average cost
 * (AVCO) follows the weighted formula; a cancelled purchase reverses its debt and its stock.
 * Known defect covered as it.fails: POST /receive marks the whole purchase RECEIVED even when only
 * some lines were sent, so the rest of the order is never received.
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
const Location = require("../src/models/location.model");
const LocationStock = require("../src/models/locationStock.model");
const StockMovement = require("../src/models/stockMovement.model");
const SupplierAccountEntry = require("../src/models/supplierAccountEntry.model");
const Purchase = require("../src/models/purchase.model");
const CashClosing = require("../src/models/cashClosing.model");
const { Product } = require("../src/models/product.model");

let mongoServer;
let app;
let tenantId;
let token;
let supplierId;
let central;
let ip = 500;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  await CashClosing.init();
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "KAN-34 Compras", legacyFeatures: true, complements: [] });
  tenantId = tenant._id;
  await openCashClosing(tenantId);
  const admin = await User.create({ tenant: tenantId, fullName: "Dueño KAN-34", email: "dueno-kan34@test.local", passwordHash: "not-used", role: "admin" });
  token = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

  const supplier = await request(app).post("/api/suppliers").set("Authorization", `Bearer ${token}`).send({ name: "Proveedor KAN-34" });
  supplierId = supplier.body._id;
  central = await Location.findOne({ tenant: tenantId, kind: "deposito" }).lean()
    ?? (await Location.create({ tenant: tenantId, name: "CENTRAL34", kind: "deposito" }));
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

const centralStock = async (product) =>
  (await LocationStock.findOne({ tenant: tenantId, location: central._id, product: product._id }).lean())?.stock ?? 0;

const productNow = (product) => Product.findById(product._id).lean();

// Creates and confirms a purchase with the given lines: [{ product, quantity, unitCost }].
const confirmedPurchase = async (lines) => {
  const created = await request(app)
    .post("/api/purchases")
    .set("Authorization", `Bearer ${token}`)
    .send({
      supplierId,
      date: new Date().toISOString().slice(0, 10),
      paymentCondition: "CASH",
      subtotal: lines.reduce((s, l) => s + l.quantity * l.unitCost, 0),
      tax: 0,
      total: lines.reduce((s, l) => s + l.quantity * l.unitCost, 0),
      items: lines.map((l) => ({ productItemId: l.product._id, quantity: l.quantity, unitCost: l.unitCost, lineTotal: l.quantity * l.unitCost })),
    });
  expect([200, 201]).toContain(created.status);
  const id = created.body._id || created.body.data?._id;
  const confirmed = await request(app).post(`/api/purchases/${id}/confirm`).set("Authorization", `Bearer ${token}`).send({});
  expect(confirmed.status).toBe(200);
  return id;
};

const remit = (purchaseId, items) =>
  request(app)
    .post(`/api/purchases/${purchaseId}/receipts`)
    .set("Authorization", `Bearer ${token}`)
    .set("X-Forwarded-For", `10.34.0.${++ip}`)
    .send({ items });

let product;
beforeEach(async () => {
  await Promise.all([
    Product.deleteMany({ tenant: tenantId }),
    LocationStock.deleteMany({ tenant: tenantId }),
    StockMovement.deleteMany({ tenant: tenantId }),
    SupplierAccountEntry.deleteMany({ tenant: tenantId }),
  ]);
  product = await Product.create({ tenant: tenantId, name: `Insumo ${++ip}`, price: 10, costPrice: 0, stock: 0 });
});

describe("KAN-34 entradas de stock por compra", () => {
  it("a full receipt adds exactly the received units to the central deposit and writes one ENTRADA", async () => {
    const purchaseId = await confirmedPurchase([{ product, quantity: 10, unitCost: 10 }]);
    const res = await remit(purchaseId, [{ product: String(product._id), quantity: 10, unitCost: 10 }]);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await centralStock(product)).toBe(10);
    expect((await productNow(product)).stock).toBe(10);

    const moves = await StockMovement.find({ tenant: tenantId, purchase: purchaseId, type: "ENTRADA" }).lean();
    expect(moves.reduce((s, m) => s + m.quantity, 0)).toBe(10);
  });

  it("two partial receipts add up to the ordered quantity, never more", async () => {
    const purchaseId = await confirmedPurchase([{ product, quantity: 10, unitCost: 10 }]);
    expect((await remit(purchaseId, [{ product: String(product._id), quantity: 4, unitCost: 10 }])).status).toBe(201);
    expect(await centralStock(product)).toBe(4);
    expect((await remit(purchaseId, [{ product: String(product._id), quantity: 6, unitCost: 10 }])).status).toBe(201);
    expect(await centralStock(product)).toBe(10);
  });

  it("a receipt above the ordered quantity is refused and changes nothing", async () => {
    const purchaseId = await confirmedPurchase([{ product, quantity: 5, unitCost: 10 }]);
    const res = await remit(purchaseId, [{ product: String(product._id), quantity: 9, unitCost: 10 }]);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await centralStock(product)).toBe(0);
  });

  it("a receipt of a product that is not in the purchase is refused and changes nothing", async () => {
    const other = await Product.create({ tenant: tenantId, name: `Ajeno ${++ip}`, price: 10, stock: 0 });
    const purchaseId = await confirmedPurchase([{ product, quantity: 5, unitCost: 10 }]);
    const res = await remit(purchaseId, [{ product: String(other._id), quantity: 1, unitCost: 10 }]);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await centralStock(other)).toBe(0);
    expect(await centralStock(product)).toBe(0);
  });

  // Known defect (KAN-34): receipts validate each remit against the ordered quantity, not against
  // what was already received, and a receipt never changes the purchase status. A second full
  // receipt is therefore accepted and duplicates the stock. When fixed, this starts failing: turn it into it().
  it.fails("a receipt that would take the total above the ordered quantity is refused, and no stock is added twice", async () => {
    const purchaseId = await confirmedPurchase([{ product, quantity: 3, unitCost: 10 }]);
    expect((await remit(purchaseId, [{ product: String(product._id), quantity: 3, unitCost: 10 }])).status).toBe(201);
    const again = await remit(purchaseId, [{ product: String(product._id), quantity: 3, unitCost: 10 }]);
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(await centralStock(product)).toBe(3);
  });

  it("a zero or negative received quantity is refused and changes nothing", async () => {
    const purchaseId = await confirmedPurchase([{ product, quantity: 5, unitCost: 10 }]);
    expect((await remit(purchaseId, [{ product: String(product._id), quantity: 0, unitCost: 10 }])).status).toBeGreaterThanOrEqual(400);
    expect((await remit(purchaseId, [{ product: String(product._id), quantity: -2, unitCost: 10 }])).status).toBeGreaterThanOrEqual(400);
    expect(await centralStock(product)).toBe(0);
  });

  it("a presentation converts to base units with its equivalent quantity (2 bags of 20 = 40 units)", async () => {
    await Product.updateOne({ _id: product._id }, { purchaseEquivalentQty: 20 });
    const purchaseId = await confirmedPurchase([{ product, quantity: 2, unitCost: 50 }]);
    const res = await remit(purchaseId, [{ product: String(product._id), quantity: 2, unitCost: 50 }]);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await centralStock(product)).toBe(40);
  });

  it("average cost: 10 units at 100 plus 10 more at 200 gives an average of 150", async () => {
    await Product.updateOne({ _id: product._id }, { stock: 10, costPrice: 100 });
    await LocationStock.create({ tenant: tenantId, location: central._id, product: product._id, stock: 10 });
    const purchaseId = await confirmedPurchase([{ product, quantity: 10, unitCost: 200 }]);
    expect((await remit(purchaseId, [{ product: String(product._id), quantity: 10, unitCost: 200 }])).status).toBe(201);
    expect((await productNow(product)).costPrice).toBe(150);
    expect((await productNow(product)).stock).toBe(20);
  });

  it("average cost starts from the new unit cost when there was no stock", async () => {
    const purchaseId = await confirmedPurchase([{ product, quantity: 4, unitCost: 80 }]);
    expect((await remit(purchaseId, [{ product: String(product._id), quantity: 4, unitCost: 80 }])).status).toBe(201);
    expect((await productNow(product)).costPrice).toBe(80);
  });

  it("cancelling a confirmed (not received) purchase reverses the debt and does not touch stock", async () => {
    const purchaseId = await confirmedPurchase([{ product, quantity: 5, unitCost: 10 }]);
    const res = await request(app).post(`/api/purchases/${purchaseId}/cancel`).set("Authorization", `Bearer ${token}`).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await centralStock(product)).toBe(0);
    const reversal = await SupplierAccountEntry.findOne({ tenant: tenantId, purchase: purchaseId, type: "CREDIT_NOTE" }).lean();
    expect(reversal).toBeTruthy();
    expect(reversal.sign).toBe(-1);
  });

  it("cancelling the same purchase twice is refused and reverses nothing twice", async () => {
    const purchaseId = await confirmedPurchase([{ product, quantity: 5, unitCost: 10 }]);
    await request(app).post(`/api/purchases/${purchaseId}/cancel`).set("Authorization", `Bearer ${token}`).send({});
    const again = await request(app).post(`/api/purchases/${purchaseId}/cancel`).set("Authorization", `Bearer ${token}`).send({});
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(await SupplierAccountEntry.countDocuments({ tenant: tenantId, purchase: purchaseId, type: "CREDIT_NOTE" })).toBe(1);
  });

  // Known defect (KAN-34): /receive with only some lines marks the purchase RECEIVED and the other
  // lines can never be received afterwards. When fixed, this test starts failing and must be turned into it().
  it.fails("receiving only some lines through /receive keeps the purchase open for the rest", async () => {
    const other = await Product.create({ tenant: tenantId, name: `Resto ${++ip}`, price: 10, stock: 0 });
    const purchaseId = await confirmedPurchase([
      { product, quantity: 5, unitCost: 10 },
      { product: other, quantity: 5, unitCost: 10 },
    ]);
    const res = await request(app)
      .post(`/api/purchases/${purchaseId}/receive`)
      .set("Authorization", `Bearer ${token}`)
      .send({ items: [{ product: String(product._id), quantity: 5, unitCost: 10 }] });
    expect(res.status).toBe(200);
    // Read the database, not the response: the response is built outside the transaction and can be stale.
    const stored = await Purchase.findById(purchaseId).lean();
    expect(stored.status).not.toBe("RECEIVED");
  });
});
