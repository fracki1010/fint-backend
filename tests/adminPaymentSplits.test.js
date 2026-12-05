const { openCashClosing } = require("./helpers/openCashClosing");
/**
 * @fileoverview An admin sale keeps every payment split it was sent. Reports still count the primary method.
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

describe("admin sale payment splits", () => {
  let adminToken;
  let clientId;
  let productId;

  beforeAll(async () => {
    const tenant = await Tenant.create({ name: "Splits Store", plan: "app_base", complements: [] });
    const tenantId = tenant._id;
    await openCashClosing(tenantId);
    const deposit = await Location.create({ tenant: tenantId, name: "Deposito", kind: "deposito" });
    const admin = await User.create({
      tenant: tenantId,
      fullName: "Dueño Splits",
      email: "dueno-splits@test.local",
      passwordHash: "not-used",
      role: "admin",
    });
    adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

    const client = await Client.create({ tenant: tenantId, name: "Consumidor Final", phone: "0000000000" });
    clientId = client._id.toString();

    const product = await Product.create({ tenant: tenantId, name: "Pan", stock: 100, price: 100, costPrice: 50 });
    productId = product._id.toString();
    await Order.init().catch(() => {});
    await LocationStock.create({ tenant: tenantId, location: deposit._id, product: product._id, stock: 100 });
  });

  it("stores every split as sent and keeps the primary method", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.6.0.1")
      .send({
        client: clientId,
        items: [{ product: "Pan", productId, quantity: 2, price: 100 }],
        totalAmount: 200,
        paymentMethod: "cash",
        paymentSplits: [
          { method: "cash", amount: 120 },
          { method: "transfer", amount: 80 },
        ],
      });

    expect([200, 201]).toContain(res.status);
    const order = await Order.findById(res.body.order?._id || res.body._id).lean();
    expect(order.paymentMethod).toBe("cash");
    expect(order.paymentSplits.map((s) => [s.method, s.amount])).toEqual([
      ["cash", 120],
      ["transfer", 80],
    ]);
  });
});
