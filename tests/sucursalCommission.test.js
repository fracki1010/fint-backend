const { openCashClosing } = require("./helpers/openCashClosing");
/**
 * @fileoverview Sucursal sales earn a commission on the margin (catalog price minus unit cost).
 * The percent and amount are snapshotted on the order. The seller never sees them; the admin does.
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
const Client = require("../src/models/client.model");
const Location = require("../src/models/location.model");
const { Product } = require("../src/models/product.model");
const LocationStock = require("../src/models/locationStock.model");
const Order = require("../src/models/order.model");

let mongoServer;
let app;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

describe("sucursal sale commission", () => {
  let sellerId;
  let sucursalToken;
  let adminToken;
  let genericClientId;
  let productId;

  beforeAll(async () => {
    const tenant = await Tenant.create({ name: "Commission Store", plan: "app_base", complements: [] });
    const tenantId = tenant._id;
    await openCashClosing(tenantId);

    const place = await Location.create({ tenant: tenantId, name: "Sucursal Norte", kind: "sucursal" });
    const seller = await User.create({
      tenant: tenantId,
      fullName: "Vendedora",
      email: "vendedora-commission@test.local",
      passwordHash: "not-used",
      role: "sucursal",
      location: place._id,
      commissionPercent: 10,
    });
    const admin = await User.create({
      tenant: tenantId,
      fullName: "Dueño",
      email: "dueno-commission@test.local",
      passwordHash: "not-used",
      role: "admin",
    });
    sellerId = seller._id.toString();
    sucursalToken = jwt.sign({ userId: sellerId }, process.env.JWT_SECRET, { expiresIn: "1h" });
    adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

    const generic = await Client.create({ tenant: tenantId, name: "Consumidor Final", phone: "0000000000" });
    genericClientId = generic._id.toString();

    // Catalog price 100, cost 50: margin per unit is 50.
    const product = await Product.create({ tenant: tenantId, name: "Jugo", stock: 1000, price: 100, costPrice: 50 });
    await Promise.all([Order, LocationStock].map((model) => model.init().catch(() => {})));
    await LocationStock.create({ tenant: tenantId, location: place._id, product: product._id, stock: 1000 });
    productId = product._id.toString();
  });

  it("commission is 10% of the margin: 2 units x 50 margin x 10% = 10", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", "10.2.0.1")
      .send({
        client: genericClientId,
        items: [{ product: "Jugo", productId, quantity: 2, price: 1 }],
        totalAmount: 200,
        paymentMethod: "cash",
        paymentSplits: [{ method: "cash", amount: 200 }],
      });

    expect([200, 201]).toContain(res.status);
    const stored = await Order.findById(res.body._id).lean();
    expect(stored.commissionPercent).toBe(10);
    expect(stored.commission).toBe(10);
  });

  it("the seller does not see the commission; the admin does", async () => {
    const created = await Order.findOne({ seller: sellerId, commission: 10 }).lean();

    const asSeller = await request(app)
      .get(`/api/orders/${created._id}`)
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", "10.2.0.2");
    expect(asSeller.status).toBe(200);
    expect(asSeller.body.order).not.toHaveProperty("commission");
    expect(asSeller.body.order).not.toHaveProperty("commissionPercent");

    const asAdmin = await request(app)
      .get(`/api/orders/${created._id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.2.0.3");
    expect(asAdmin.status).toBe(200);
    expect(asAdmin.body.order.commission).toBe(10);
    expect(asAdmin.body.order.commissionPercent).toBe(10);
  });

  it("keeps the percent of the sale when the seller's percent changes later", async () => {
    const created = await Order.findOne({ seller: sellerId, commission: 10 }).lean();
    await User.updateOne({ _id: sellerId }, { commissionPercent: 25 });

    const after = await Order.findById(created._id).lean();
    expect(after.commissionPercent).toBe(10);
    expect(after.commission).toBe(10);
  });

  it("a sale by an admin carries no commission", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.2.0.4")
      .send({
        client: genericClientId,
        items: [{ product: "Jugo", productId, quantity: 1, price: 100, unitCostAtSale: 50 }],
        totalAmount: 100,
        paymentMethod: "cash",
        paymentSplits: [{ method: "cash", amount: 100 }],
      });

    expect([200, 201]).toContain(res.status);
    const stored = await Order.findById(res.body._id).lean();
    expect(stored.commission).toBe(0);
  });
});
