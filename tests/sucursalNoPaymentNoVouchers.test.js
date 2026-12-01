/**
 * @fileoverview A sucursal user only sells. It cannot record a payment method or splits,
 * cannot generate comprobantes, and cannot read or create vouchers. Admin keeps both abilities.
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
const Order = require("../src/models/order.model");
const LocationStock = require("../src/models/locationStock.model");
const Voucher = require("../src/models/voucher.model");
const VoucherCounter = require("../src/models/voucherCounter.model");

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

describe("sucursal only sells: no payment method, no comprobantes", () => {
  let sucursalToken;
  let adminToken;
  let genericClientId;
  let productId;
  let placeId;
  let ip = 0;

  const nextIp = () => `10.3.0.${++ip}`;

  const sellBody = (extra = {}) => ({
    client: genericClientId,
    items: [{ product: "Agua", productId, quantity: 1, price: 80 }],
    totalAmount: 80,
    paymentMethod: "cash",
    paymentSplits: [{ method: "cash", amount: 80 }],
    ...extra,
  });

  beforeAll(async () => {
    // Build the order and voucher indexes before the sale transactions: index builds change the catalog and abort them.
    // The in-memory server rejects some duplicate index definitions; the indexes still build.
    await Promise.all([Order, Voucher, VoucherCounter].map((model) => model.init().catch(() => {})));

    const tenant = await Tenant.create({ name: "Only Sell Store", plan: "app_base", complements: [] });
    const tenantId = tenant._id;

    const place = await Location.create({ tenant: tenantId, name: "Sucursal Norte", kind: "sucursal" });
    const seller = await User.create({
      tenant: tenantId,
      fullName: "Vendedor Norte",
      email: "vendedor-norte@test.local",
      passwordHash: "not-used",
      role: "sucursal",
      location: place._id,
    });
    const admin = await User.create({
      tenant: tenantId,
      fullName: "Dueño Norte",
      email: "dueno-norte@test.local",
      passwordHash: "not-used",
      role: "admin",
    });
    sucursalToken = jwt.sign({ userId: seller._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
    adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

    const generic = await Client.create({ tenant: tenantId, name: "Consumidor Final", phone: "0000000000" });
    genericClientId = generic._id.toString();

    const product = await Product.create({ tenant: tenantId, name: "Agua", stock: 1000, price: 100, costPrice: 50 });
    productId = product._id.toString();
    // A sucursal sells from its own place stock.
    await LocationStock.create({ tenant: tenantId, location: place._id, product: product._id, stock: 1000 });
    placeId = place._id.toString();
  });

  it("sucursal sale is stored Pendiente with no method or splits, even if the body sends them", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", nextIp())
      .send(sellBody());

    expect([200, 201]).toContain(res.status);
    const stored = await Order.findById(res.body._id).lean();
    expect(stored.paymentStatus).toBe("Pendiente");
    expect(stored.paymentMethod || "").toBe("");
    expect(stored.paymentSplits).toEqual([]);
  });

  it("sucursal sale creates no vouchers, even if vouchersToGenerate is sent", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", nextIp())
      .send(sellBody({ vouchersToGenerate: ["receipt"] }));

    expect([200, 201]).toContain(res.status);
    const list = await request(app)
      .get(`/api/orders/${res.body._id}/vouchers`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", nextIp());
    expect(list.status).toBe(200);
    const vouchers = Array.isArray(list.body) ? list.body : list.body.vouchers || [];
    expect(vouchers).toHaveLength(0);
  });

  it("sucursal cannot read vouchers of an order", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", nextIp())
      .send(sellBody({ paymentStatus: "Pagado" }));
    expect([200, 201]).toContain(res.status);

    const read = await request(app)
      .get(`/api/orders/${res.body._id}/vouchers`)
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", nextIp());
    expect(read.status).toBe(403);
  });

  it("sucursal cannot create vouchers on an order", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", nextIp())
      .send(sellBody());
    expect([200, 201]).toContain(res.status);

    const create = await request(app)
      .post(`/api/orders/${res.body._id}/vouchers`)
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", nextIp())
      .send({ vouchersToGenerate: ["receipt"] });
    expect(create.status).toBe(403);
  });

  it("admin can list orders of one place with ?location", async () => {
    const res = await request(app)
      .get(`/api/orders?location=${placeId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", nextIp());
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThan(0);
    expect(res.body.every((o) => String(o.location) === placeId)).toBe(true);
  });

  it("sucursal sees its own place stock, admin sees the tenant total", async () => {
    await LocationStock.updateOne({ location: placeId, product: productId }, { $set: { stock: 7 } });
    const sucursal = await request(app)
      .get("/api/products")
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", nextIp());
    expect(sucursal.status).toBe(200);
    const seen = sucursal.body.find((p) => p._id === productId);
    expect(seen.stock).toBe(7);

    const admin = await request(app)
      .get("/api/products")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", nextIp());
    const total = await Product.findById(productId).lean();
    expect(admin.body.find((p) => p._id === productId).stock).toBe(total.stock);
  });

  it("sucursal sale is confirmed and takes its quantity from stock at once", async () => {
    const before = await LocationStock.findOne({ location: placeId, product: productId }).lean();
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", nextIp())
      .send(sellBody({ items: [{ product: "Agua", productId, quantity: 2, price: 1 }], totalAmount: 2 }));
    expect([200, 201]).toContain(res.status);

    const stored = await Order.findById(res.body._id).lean();
    expect(stored.salesStatus).toBe("Confirmada");
    expect(stored.stockApplied).toBe(true);
    const after = await LocationStock.findOne({ location: placeId, product: productId }).lean();
    expect(after.stock).toBe(before.stock - 2);
  });

  it("sucursal sale does not charge any client account", async () => {
    const before = await Client.findById(genericClientId).lean();
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", nextIp())
      .send(sellBody());
    expect([200, 201]).toContain(res.status);

    const after = await Client.findById(genericClientId).lean();
    expect(after.debt).toBe(before.debt);
  });

  it("admin keeps the payment method on the same kind of sale", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", nextIp())
      .send(sellBody({ paymentStatus: "Pagado" }));

    expect([200, 201]).toContain(res.status);
    const stored = await Order.findById(res.body._id).lean();
    expect(stored.paymentStatus).toBe("Pagado");
    expect(stored.paymentMethod).toBe("cash");
  });
});
