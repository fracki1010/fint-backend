const { openCashClosing } = require("./helpers/openCashClosing");
/**
 * @fileoverview A sucursal user sees its sales without any amount, cost or client balance.
 * Admin responses keep the full order.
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

describe("sucursal never sees order amounts", () => {
  let sucursalToken;
  let adminToken;
  let genericClientId;
  let productId;
  let orderId;

  beforeAll(async () => {
    const tenant = await Tenant.create({ name: "Money Store", plan: "app_base", complements: [] });
    const tenantId = tenant._id;
    await openCashClosing(tenantId);

    const place = await Location.create({ tenant: tenantId, name: "Sucursal Sur", kind: "sucursal" });
    const seller = await User.create({
      tenant: tenantId,
      fullName: "Vendedor",
      email: "vendedor-money@test.local",
      passwordHash: "not-used",
      role: "sucursal",
      location: place._id,
    });
    const admin = await User.create({
      tenant: tenantId,
      fullName: "Dueño",
      email: "dueno-money@test.local",
      passwordHash: "not-used",
      role: "admin",
    });
    sucursalToken = jwt.sign({ userId: seller._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
    adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

    const generic = await Client.create({
      tenant: tenantId,
      name: "Consumidor Final",
      phone: "0000000000",
      debt: 500,
      creditLimit: 900,
    });
    genericClientId = generic._id.toString();

    const product = await Product.create({ tenant: tenantId, name: "Agua", stock: 1000, price: 100, costPrice: 50 });
    // Build the index before the sale transactions: an index build aborts them.
    await Promise.all([Order, LocationStock].map((model) => model.init().catch(() => {})));
    // Sucursal sales take stock from their own place.
    await LocationStock.create({ tenant: tenantId, location: place._id, product: product._id, stock: 1000 });
    productId = product._id.toString();
  });

  it("creates a sale as sucursal and returns no amounts or costs", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", "10.1.0.1")
      .send({
        client: genericClientId,
        items: [{ product: "Agua", productId, quantity: 2, price: 80 }],
        totalAmount: 160,
        notes: "Pago rápido - Efectivo recibido: $200",
        paymentMethod: "cash",
        // Catalog total is 100 x 2 = 200; a sucursal payment must cover it.
        paymentSplits: [{ method: "cash", amount: 200 }],
      });

    expect([200, 201]).toContain(res.status);
    orderId = res.body._id;
    expect(res.body).not.toHaveProperty("totalAmount");
    expect(res.body).not.toHaveProperty("notes");
    expect(res.body.items[0]).not.toHaveProperty("price");
    expect(res.body.items[0]).not.toHaveProperty("unitCostAtSale");
    expect(res.body.client).not.toHaveProperty("debt");
    expect(res.body.client).not.toHaveProperty("creditLimit");
  });

  it("refuses a presentation that does not belong to the product (400, no sale)", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", "10.1.0.9")
      .send({
        client: genericClientId,
        items: [{ product: "Agua", productId, presentationId: new mongoose.Types.ObjectId().toString(), quantity: 1, price: 1 }],
        totalAmount: 1,
      });
    expect(res.status).toBe(400);
    expect(res.body.error?.code ?? res.body.code).toBe("PRESENTATION_NOT_FOUND");
  });

  it("lists and reads orders without amounts for sucursal", async () => {
    await Order.updateOne({ _id: orderId }, { paymentSplits: [{ method: "cash", amount: 160 }] });

    const list = await request(app)
      .get("/api/orders")
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", "10.1.0.2");
    expect(list.status).toBe(200);
    const order = list.body.find((o) => o._id === orderId);
    expect(order).toBeTruthy();
    expect(order).not.toHaveProperty("totalAmount");
    expect(order.items[0]).not.toHaveProperty("price");
    expect(order.client).not.toHaveProperty("debt");
    expect(order.paymentSplits[0]).toHaveProperty("method", "cash");
    expect(order.paymentSplits[0]).not.toHaveProperty("amount");

    const paged = await request(app)
      .get("/api/orders?page=1&limit=20")
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", "10.1.0.3");
    expect(paged.status).toBe(200);
    expect(paged.body.orders[0]).not.toHaveProperty("totalAmount");

    const detail = await request(app)
      .get(`/api/orders/${orderId}`)
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", "10.1.0.4");
    expect(detail.status).toBe(200);
    expect(detail.body.order).not.toHaveProperty("totalAmount");
    expect(detail.body.order.items[0]).toHaveProperty("quantity", 2);
    expect(detail.body.order.items[0]).not.toHaveProperty("unitCostAtSale");
    expect(detail.body.order.paymentSplits[0]).not.toHaveProperty("amount");
  });

  it("keeps full amounts for admin", async () => {
    const list = await request(app)
      .get("/api/orders")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.1.0.5");
    expect(list.status).toBe(200);
    const order = list.body.find((o) => o._id === orderId);
    // Priced by the server at our catalog price (100 x 2), not the 80 the request sent.
    expect(order.totalAmount).toBe(200);
    expect(order.items[0].price).toBe(100);
    // The admin sees who sold it.
    expect(order.seller.fullName).toBe("Vendedor");
    expect(order.items[0].unitCostAtSale).toBeDefined();
  });
});
