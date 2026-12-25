require("./helpers/openCashClosing");
/**
 * @fileoverview GET /api/orders narrows the list to one seller with ?seller=<id>.
 * The filter only narrows inside the caller's tenant; an invalid id is ignored like ?location.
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
const Location = require("../src/models/location.model");
const LocationStock = require("../src/models/locationStock.model");
const { Product } = require("../src/models/product.model");

let mongoServer;
let app;
let tenantId;
let adminId;
let adminToken;
let sellerId;
let sellerToken;
let central;
let branch;
let client;
let product;
let ip = 120;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "Seller Filter Store", plan: "app_base", complements: ["multi_location"] });
  tenantId = tenant._id;
  await openCashClosing(tenantId);

  const admin = await User.create({ tenant: tenantId, fullName: "Dueño Vendedor", email: "dueno-vendedor@test.local", passwordHash: "not-used", role: "admin" });
  adminId = admin._id.toString();
  adminToken = jwt.sign({ userId: adminId }, process.env.JWT_SECRET, { expiresIn: "1h" });

  central = await Location.create({ tenant: tenantId, name: "CENTRAL", kind: "deposito" });
  branch = await Location.create({ tenant: tenantId, name: "AVEIRO", kind: "sucursal" });
  const seller = await User.create({ tenant: tenantId, fullName: "Vendedor Filtro", email: "vendedor-filtro@test.local", passwordHash: "not-used", role: "sucursal", location: branch._id });
  sellerId = seller._id.toString();
  sellerToken = jwt.sign({ userId: sellerId }, process.env.JWT_SECRET, { expiresIn: "1h" });

  client = await Client.create({ tenant: tenantId, name: "Consumidor Final", phone: "3511234568" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

beforeEach(async () => {
  await Promise.all([Product.deleteMany({ tenant: tenantId }), LocationStock.deleteMany({ tenant: tenantId })]);
  product = await Product.create({ tenant: tenantId, name: `Venta vendedor ${++ip}`, price: 100, costPrice: 50, stock: 50 });
  await LocationStock.create({ tenant: tenantId, location: central._id, product: product._id, stock: 20 });
  await LocationStock.create({ tenant: tenantId, location: branch._id, product: product._id, stock: 20 });
});

const sell = (token, location) => {
  const body = {
    client: client._id.toString(),
    items: [{ product: product.name, productId: product._id.toString(), quantity: 1, price: 100 }],
    totalAmount: 100,
    salesStatus: "Confirmada",
    paymentStatus: "Pendiente",
    paymentMethod: "Efectivo",
  };
  if (location) body.location = location.toString();
  return request(app)
    .post("/api/orders")
    .set("Authorization", `Bearer ${token}`)
    .set("X-Forwarded-For", `10.12.0.${++ip}`)
    .send(body);
};

const listFor = (token, query = "") =>
  request(app).get(`/api/orders${query}`).set("Authorization", `Bearer ${token}`);

describe("GET /api/orders?seller=<id>", () => {
  it("returns only the orders sold by that seller", async () => {
    expect((await sell(adminToken, central._id)).status).toBe(201);
    expect((await sell(adminToken, central._id)).status).toBe(201);
    expect((await sell(sellerToken)).status).toBe(201);

    const res = await listFor(adminToken, `?seller=${sellerId}`);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(String(res.body[0].seller._id)).toBe(sellerId);
  });

  it("without the parameter the admin still sees every seller's orders", async () => {
    await sell(adminToken, central._id);
    await sell(sellerToken);

    const res = await listFor(adminToken);
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThanOrEqual(2);
  });

  it("ignores a malformed seller id like an unknown place", async () => {
    await sell(adminToken, central._id);
    await sell(sellerToken);

    const res = await listFor(adminToken, "?seller=not-an-id");
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThanOrEqual(2);
  });

  it("does not widen a sucursal user beyond their own place", async () => {
    await sell(adminToken, central._id);
    await sell(sellerToken);

    const res = await listFor(sellerToken, `?seller=${adminId}`);
    expect(res.status).toBe(200);
    expect(res.body.every((o) => String(o.location?._id ?? o.location) === String(branch._id))).toBe(true);
  });
});
