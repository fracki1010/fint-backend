/**
 * @fileoverview Stock bought from suppliers lands in the central deposit, and a cancelled purchase takes it back.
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
const CashClosing = require("../src/models/cashClosing.model");
const { Product } = require("../src/models/product.model");
const { adjustLocationStock } = require("../src/services/stockLocationService");

let mongoServer;
let app;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  await CashClosing.init();
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

describe("purchases place stock in the central deposit", () => {
  let tenantId;
  let token;
  let supplierId;

  beforeAll(async () => {
    const tenant = await Tenant.create({ name: "Purchase Store", legacyFeatures: true, complements: [] });
    tenantId = tenant._id;
    await openCashClosing(tenantId);
    const admin = await User.create({
      tenant: tenantId,
      fullName: "Dueño Compras",
      email: "dueno-compras@test.local",
      passwordHash: "not-used",
      role: "admin",
    });
    token = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
    const supplier = await request(app)
      .post("/api/suppliers")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "Proveedor Central" });
    supplierId = supplier.body._id;
  });

  const centralStock = async (productId) => {
    const deposit = await Location.findOne({ tenant: tenantId, kind: "deposito" }).lean();
    const row = await LocationStock.findOne({ tenant: tenantId, location: deposit._id, product: productId }).lean();
    return row?.stock ?? 0;
  };

  const newConfirmedPurchase = async (product, quantity) => {
    const created = await request(app)
      .post("/api/purchases")
      .set("Authorization", `Bearer ${token}`)
      .send({
        supplierId,
        date: new Date().toISOString().slice(0, 10),
        paymentCondition: "CASH",
        subtotal: 100,
        tax: 0,
        total: 100,
        items: [{ productItemId: product._id, quantity, unitCost: 100 / quantity, lineTotal: 100 }],
      });
    expect([200, 201]).toContain(created.status);
    const id = created.body._id || created.body.data?._id;
    const confirmed = await request(app).post(`/api/purchases/${id}/confirm`).set("Authorization", `Bearer ${token}`).send({});
    expect(confirmed.status).toBe(200);
    return id;
  };

  it("a receipt places the received units in the central deposit", async () => {
    const product = await Product.create({ tenant: tenantId, name: "Remito item", price: 10, stock: 0 });
    const purchaseId = await newConfirmedPurchase(product, 10);

    const res = await request(app)
      .post(`/api/purchases/${purchaseId}/receipts`)
      .set("Authorization", `Bearer ${token}`)
      .send({ items: [{ product: String(product._id), quantity: 10, unitCost: 10 }] });

    expect(res.status).toBe(201);
    expect(await centralStock(product._id)).toBe(10);
  });

  it("cancelling a received purchase takes its stock back out of the central deposit", async () => {
    const product = await Product.create({ tenant: tenantId, name: "Recibido item", price: 10, stock: 0 });
    const purchaseId = await newConfirmedPurchase(product, 4);
    const received = await request(app).post(`/api/purchases/${purchaseId}/receive`).set("Authorization", `Bearer ${token}`).send({});
    expect(received.status).toBe(200);
    expect(await centralStock(product._id)).toBe(4);

    const cancelled = await request(app).post(`/api/purchases/${purchaseId}/cancel`).set("Authorization", `Bearer ${token}`).send({});

    expect(cancelled.status).toBe(200);
    expect(await centralStock(product._id)).toBe(0);
  });

  it("the purchases dashboard values raw material products without touching the legacy supplies", async () => {
    await Product.create({ tenant: tenantId, name: "Manteca test", type: "raw_material", price: 0, stock: 5, costPrice: 100, minStock: 10 });

    const res = await request(app).get("/api/purchases/dashboard").set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.inventoryValue).toBeGreaterThanOrEqual(500);
    expect(res.body.lowStockCount).toBeGreaterThanOrEqual(1);
  });

  it("refuses to cancel when the stock already left the central deposit", async () => {
    const product = await Product.create({ tenant: tenantId, name: "Movido item", price: 10, stock: 0 });
    const purchaseId = await newConfirmedPurchase(product, 3);
    await request(app).post(`/api/purchases/${purchaseId}/receive`).set("Authorization", `Bearer ${token}`).send({});
    const deposit = await Location.findOne({ tenant: tenantId, kind: "deposito" }).lean();
    await adjustLocationStock({ tenantId, locationId: deposit._id, productId: product._id, delta: -3 });

    const res = await request(app).post(`/api/purchases/${purchaseId}/cancel`).set("Authorization", `Bearer ${token}`).send({});

    expect(res.status).toBe(409);
    expect(res.body.error?.code ?? res.body.code).toBe("INSUFFICIENT_LOCATION_STOCK");
  });
});
