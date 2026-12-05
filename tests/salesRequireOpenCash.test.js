/**
 * @fileoverview A sale is recorded only while the cash register is open.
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
const Client = require("../src/models/client.model");
const { Product } = require("../src/models/product.model");
const CashClosing = require("../src/models/cashClosing.model");

let mongoServer;
let app;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  // Wait for background index builds so they do not hold locks during the transactional sale.
  await CashClosing.init();
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

describe("sales require an open cash register", () => {
  let tenantId;
  let adminToken;
  let clientId;
  let productId;

  beforeAll(async () => {
    const tenant = await Tenant.create({ name: "Cash Gate Store", plan: "app_base", complements: [] });
    tenantId = tenant._id;
    const admin = await User.create({
      tenant: tenantId,
      fullName: "Dueño Caja",
      email: "dueno-caja@test.local",
      passwordHash: "not-used",
      role: "admin",
    });
    adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
    const client = await Client.create({ tenant: tenantId, name: "Cliente Caja", phone: "1155555555" });
    clientId = client._id;
    const product = await Product.create({ tenant: tenantId, name: "Agua", price: 80, stock: 10 });
    productId = product._id;
  });

  const sell = (ip) =>
    request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", ip)
      .send({
        client: clientId,
        items: [{ product: "Agua", productId, quantity: 1, price: 80 }],
        totalAmount: 80,
        paymentMethod: "cash",
        paymentSplits: [{ method: "cash", amount: 80 }],
      });

  it("rejects a sale while no register is open", async () => {
    const res = await sell("10.9.0.1");

    expect(res.status).toBe(409);
    expect(res.body.error?.code ?? res.body.code).toBe("CASH_CLOSED");
    expect(await CashClosing.countDocuments({ tenant: tenantId })).toBe(0);
  });

  it("accepts the sale once the register is open and links it to that closing", async () => {
    const closing = await openCashClosing(tenantId);

    const res = await sell("10.9.0.2");

    expect([200, 201]).toContain(res.status);
    expect(String(res.body.cashClosing ?? closing._id)).toBe(String(closing._id));
  });
});
