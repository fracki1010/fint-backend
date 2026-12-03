/**
 * @fileoverview HTTP route for transfers: a transfer only moves stock (never touches orders or payments),
 * sucursal to sucursal is allowed, and only admins can move stock. Real replica set, real app.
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

const { createApp } = require("../../src/app");
const Tenant = require("../../src/models/tenant.model");
const User = require("../../src/models/user.model");
const Location = require("../../src/models/location.model");
const LocationStock = require("../../src/models/locationStock.model");
const Order = require("../../src/models/order.model");
const { Product } = require("../../src/models/product.model");

let replSet;
let app;
let adminToken;
let sellerToken;
let deposit;
let branch;
let otherBranch;
let product;
let tenantId;
let ip = 0;
const nextIp = () => `10.4.0.${++ip}`;

const stockAt = async (location) =>
  (await LocationStock.findOne({ location: location._id, product: product._id }).lean())?.stock ?? 0;

describe("POST /api/locations/transfers", () => {
  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replSet.getUri());
    await Order.init().catch(() => {});
    app = createApp({ allowedOrigins: ["http://localhost:5173"] });

    const tenant = await Tenant.create({ name: "Route Store", plan: "app_base", complements: ["multi_location"] });
    tenantId = tenant._id;
    const admin = await User.create({ tenant: tenantId, fullName: "Dueño", email: "dueno-route@test.local", passwordHash: "x", role: "admin" });
    deposit = await Location.create({ tenant: tenantId, name: "Depósito central", kind: "deposito" });
    branch = await Location.create({ tenant: tenantId, name: "Sucursal Route", kind: "sucursal" });
    otherBranch = await Location.create({ tenant: tenantId, name: "Sucursal Sur", kind: "sucursal" });
    const seller = await User.create({ tenant: tenantId, fullName: "Vendedor", email: "vendedor-route@test.local", passwordHash: "x", role: "sucursal", location: branch._id });
    adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
    sellerToken = jwt.sign({ userId: seller._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  });

  afterAll(async () => {
    await mongoose.disconnect();
    if (replSet) await replSet.stop();
  });

  beforeEach(async () => {
    await Promise.all([Order.deleteMany({}), LocationStock.deleteMany({}), Product.deleteMany({})]);
    product = await Product.create({ tenant: tenantId, name: "Lapicera", stock: 10, price: 100, costPrice: 50 });
    await LocationStock.create({ tenant: tenantId, location: branch._id, product: product._id, stock: 5 });
    await LocationStock.create({ tenant: tenantId, location: deposit._id, product: product._id, stock: 5 });
    await Order.create({
      tenant: tenantId,
      client: new mongoose.Types.ObjectId(),
      location: branch._id,
      items: [{ product: product.name, productId: product._id, quantity: 2, price: 100 }],
      totalAmount: 200,
      salesStatus: "Confirmada",
      paymentStatus: "Pendiente",
    });
  });

  const post = (token, body) =>
    request(app)
      .post("/api/locations/transfers")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", nextIp())
      .send(body);

  const body = (extra = {}) => ({
    fromLocationId: branch._id.toString(),
    toLocationId: deposit._id.toString(),
    productId: product._id.toString(),
    quantity: 1,
    ...extra,
  });

  it("moves stock back to the deposit without asking about payments", async () => {
    const res = await post(adminToken, body());
    expect(res.status).toBe(201);
    expect(await stockAt(branch)).toBe(4);
    expect(await stockAt(deposit)).toBe(6);
  });

  it("does not touch the pending sales of the sucursal", async () => {
    await post(adminToken, body({ quantity: 2 }));
    const order = await Order.findOne({ location: branch._id }).lean();
    expect(order.paymentStatus).toBe("Pendiente");
    expect(order.items[0].quantity).toBe(2);
    expect(order.totalAmount).toBe(200);
  });

  it("moves stock from one sucursal to another", async () => {
    const res = await post(adminToken, body({ toLocationId: otherBranch._id.toString() }));
    expect(res.status).toBe(201);
    expect(await stockAt(branch)).toBe(4);
    const sur = await LocationStock.findOne({ location: otherBranch._id, product: product._id }).lean();
    expect(sur.stock).toBe(1);
  });

  it("still rejects a transfer from the deposit to the deposit (400, nothing moves)", async () => {
    const second = await Location.create({ tenant: tenantId, name: "Depósito 2", kind: "deposito" });
    const res = await post(adminToken, body({ fromLocationId: deposit._id.toString(), toLocationId: second._id.toString() }));
    expect(res.status).toBe(400);
    expect(res.body.error?.code ?? res.body.code).toBe("INVALID_DIRECTION");
    expect(await stockAt(deposit)).toBe(5);
  });

  it("a sucursal user cannot move stock (403)", async () => {
    const res = await post(sellerToken, body());
    expect(res.status).toBe(403);
    expect(await stockAt(branch)).toBe(5);
  });
});
