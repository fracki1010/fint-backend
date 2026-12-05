const { openCashClosing } = require("./helpers/openCashClosing");
/**
 * @fileoverview A sucursal user can only sell to the generic "Consumidor Final" client.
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

describe("sucursal sales go to Consumidor Final only", () => {
  let tenantId;
  let sucursalToken;
  let genericClientId;
  let otherClientId;
  let productId;

  beforeAll(async () => {
    const tenant = await Tenant.create({ name: "Test Store", plan: "app_base", complements: [] });
    tenantId = tenant._id;
    await openCashClosing(tenantId);

    const place = await Location.create({ tenant: tenantId, name: "Sucursal Norte", kind: "sucursal" });
    const seller = await User.create({
      tenant: tenantId,
      fullName: "Vendedor",
      email: "vendedor@test.local",
      passwordHash: "not-used",
      role: "sucursal",
      location: place._id,
    });
    sucursalToken = jwt.sign({ userId: seller._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

    const generic = await Client.create({ tenant: tenantId, name: "Consumidor Final", phone: "0000000000" });
    const other = await Client.create({ tenant: tenantId, name: "Juan Perez", phone: "1155550000" });
    genericClientId = generic._id.toString();
    otherClientId = other._id.toString();

    const product = await Product.create({ tenant: tenantId, name: "Agua", stock: 1000, price: 100, costPrice: 50 });
    // Build the index before the sale transactions: an index build aborts them.
    await Promise.all([Order, LocationStock].map((model) => model.init().catch(() => {})));
    // Sucursal sales take stock from their own place.
    await LocationStock.create({ tenant: tenantId, location: place._id, product: product._id, stock: 1000 });
    productId = product._id.toString();
  });

  const orderFor = (clientId) => ({
    client: clientId,
    items: [{ product: "Agua", productId, quantity: 1, price: 100 }],
    totalAmount: 100,
  });

  it("rejects a sale to any other client", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", "10.0.0.1")
      .send(orderFor(otherClientId));

    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).toContain("SUCURSAL_CONSUMIDOR_FINAL_ONLY");
  });

  it("accepts a sale to Consumidor Final", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", "10.0.0.2")
      .send(orderFor(genericClientId));

    expect([200, 201]).toContain(res.status);
  });

  it("shows a sucursal user our prices but never the cost", async () => {
    const list = await request(app)
      .get("/api/products")
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", "10.0.0.3");
    expect(list.status).toBe(200);
    const item = list.body.find((p) => p.name === "Agua");
    expect(item).toBeTruthy();
    expect(item.price).toBeDefined();
    for (const field of ["cost", "costPrice"]) {
      expect(item).not.toHaveProperty(field);
    }

    const detail = await request(app)
      .get(`/api/products/${productId}`)
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", "10.0.0.4");
    expect(detail.status).toBe(200);
    expect(detail.body.product).not.toHaveProperty("costPrice");
    expect(detail.body.product.price).toBeDefined();
  });
});
