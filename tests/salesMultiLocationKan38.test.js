/**
 * @fileoverview KAN-38: with several sucursales, each sale takes stock only from the place it is made
 * from, the stock a sucursal sees is its own place, and a sale never falls back to another place.
 * Known gap is it.fails: a sucursal user without a place sees the tenant total stock.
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
let adminToken;
let sellerXToken;
let sellerXId;
let sellerYId;
let central;
let placeX;
let placeY;
let placeZ;
let client;
let product;
let ip = 380;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  // Background index builds hold collection locks; transactions would time out against them.
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "KAN-38 Multisucursal", plan: "app_base", complements: ["multi_location"] });
  tenantId = tenant._id;
  await openCashClosing(tenantId);

  const admin = await User.create({ tenant: tenantId, fullName: "Dueño KAN-38", email: "dueno-kan38@test.local", passwordHash: "not-used", role: "admin" });
  adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

  central = await Location.create({ tenant: tenantId, name: "CENTRAL", kind: "deposito" });
  placeX = await Location.create({ tenant: tenantId, name: "X AVEIRO", kind: "sucursal" });
  placeY = await Location.create({ tenant: tenantId, name: "Y BELÉM", kind: "sucursal" });
  placeZ = await Location.create({ tenant: tenantId, name: "Z CENTRO", kind: "sucursal" });

  const sellerX = await User.create({ tenant: tenantId, fullName: "Vendedor X", email: "vendedor-x-kan38@test.local", passwordHash: "not-used", role: "sucursal", location: placeX._id });
  sellerXId = sellerX._id.toString();
  sellerXToken = jwt.sign({ userId: sellerXId }, process.env.JWT_SECRET, { expiresIn: "1h" });
  const sellerY = await User.create({ tenant: tenantId, fullName: "Vendedor Y", email: "vendedor-y-kan38@test.local", passwordHash: "not-used", role: "sucursal", location: placeY._id });
  sellerYId = sellerY._id.toString();

  // Sucursal users sell only to the generic "Consumidor Final" client.
  client = await Client.create({ tenant: tenantId, name: "Consumidor Final", phone: "3511234567" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

beforeEach(async () => {
  await Promise.all([Product.deleteMany({ tenant: tenantId }), LocationStock.deleteMany({ tenant: tenantId })]);
  product = await Product.create({ tenant: tenantId, name: `Producto KAN-38 ${++ip}`, price: 100, costPrice: 50, stock: 15 });
  // Same product in three places: X 5, Y 6, Z 4 (the deposit holds nothing).
  await LocationStock.create({ tenant: tenantId, location: placeX._id, product: product._id, stock: 5 });
  await LocationStock.create({ tenant: tenantId, location: placeY._id, product: product._id, stock: 6 });
  await LocationStock.create({ tenant: tenantId, location: placeZ._id, product: product._id, stock: 4 });
});

const sell = (token, quantity, { location, seller } = {}) => {
  const body = {
    client: client._id.toString(),
    items: [{ product: product.name, productId: product._id.toString(), quantity, price: 100 }],
    totalAmount: quantity * 100,
    salesStatus: "Confirmada",
    paymentMethod: "Efectivo",
  };
  // A sucursal sale is confirmed at once and its payment is resolved by the server; an admin sale is
  // delivered and paid here so the stock moves at once.
  if (token !== sellerXToken) {
    body.paymentStatus = "Pagado";
    body.deliveryStatus = "Entregada";
  }
  if (location !== undefined && location !== null) body.location = location.toString();
  if (seller) body.seller = seller;
  return request(app)
    .post("/api/orders")
    .set("Authorization", `Bearer ${token}`)
    .set("X-Forwarded-For", `10.38.0.${++ip}`)
    .send(body);
};

const stockAt = async (location) =>
  (await LocationStock.findOne({ tenant: tenantId, location: location._id, product: product._id }).lean())?.stock ?? 0;

const totalOf = async () => (await Product.findById(product._id).lean()).stock;

describe("KAN-38 ventas con varias sucursales", () => {
  it("a sale made at X takes stock from X only: Y and Z do not change", async () => {
    const res = await sell(sellerXToken, 2);
    expect(res.status).toBe(201);
    expect(await stockAt(placeX)).toBe(3);
    expect(await stockAt(placeY)).toBe(6);
    expect(await stockAt(placeZ)).toBe(4);
    expect(await totalOf()).toBe(13);
  });

  it("a sucursal X that names place Y in the body still sells from X", async () => {
    const res = await sell(sellerXToken, 2, { location: placeY._id });
    expect(res.status).toBe(201);
    expect(String(res.body.location)).toBe(String(placeX._id));
    expect(await stockAt(placeX)).toBe(3);
    expect(await stockAt(placeY)).toBe(6);
  });

  it("an admin selling at X under a seller of Y is refused and nothing changes", async () => {
    const res = await sell(adminToken, 2, { location: placeX._id, seller: sellerYId });
    expect(res.status).toBe(400);
    expect(await stockAt(placeX)).toBe(5);
    expect(await stockAt(placeY)).toBe(6);
    expect(await totalOf()).toBe(15);
  });

  it("a product with no stock at X but stock at Y is refused at X and does not take from Y", async () => {
    await LocationStock.updateOne({ tenant: tenantId, location: placeX._id, product: product._id }, { stock: 0 });
    const res = await sell(sellerXToken, 1);
    expect(res.status).toBe(409);
    expect(await stockAt(placeX)).toBe(0);
    expect(await stockAt(placeY)).toBe(6);
    expect(await stockAt(placeZ)).toBe(4);
  });

  it("with the same product in three places, a sale in one changes that one only", async () => {
    const res = await sell(adminToken, 3, { location: placeZ._id });
    expect(res.status).toBe(201);
    expect(await stockAt(placeZ)).toBe(1);
    expect(await stockAt(placeX)).toBe(5);
    expect(await stockAt(placeY)).toBe(6);
  });

  it("the product list shows a sucursal only the stock of its own place", async () => {
    const res = await request(app)
      .get("/api/products")
      .set("Authorization", `Bearer ${sellerXToken}`)
      .set("X-Forwarded-For", `10.38.0.${++ip}`);
    expect(res.status).toBe(200);
    const row = res.body.find((p) => String(p._id) === String(product._id));
    expect(row).toBeTruthy();
    expect(row.stock).toBe(5);
  });

  it("a tenant with one place (the central deposit) sells from it without naming it", async () => {
    const solo = await Tenant.create({ name: "KAN-38 Un lugar", plan: "app_base", complements: [] });
    await openCashClosing(solo._id);
    const soloAdmin = await User.create({ tenant: solo._id, fullName: "Dueño Solo", email: "dueno-solo-kan38@test.local", passwordHash: "not-used", role: "admin" });
    const token = jwt.sign({ userId: soloAdmin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
    const soloDeposit = await Location.create({ tenant: solo._id, name: "CENTRAL", kind: "deposito" });
    const soloClient = await Client.create({ tenant: solo._id, name: "Consumidor Final", phone: "3511234568" });
    const soloProduct = await Product.create({ tenant: solo._id, name: "Solo KAN-38", price: 100, costPrice: 50, stock: 7 });
    await LocationStock.create({ tenant: solo._id, location: soloDeposit._id, product: soloProduct._id, stock: 7 });

    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", `10.38.0.${++ip}`)
      .send({
        client: soloClient._id.toString(),
        items: [{ product: soloProduct.name, productId: soloProduct._id.toString(), quantity: 2, price: 100 }],
        totalAmount: 200,
        salesStatus: "Confirmada",
        paymentStatus: "Pagado",
        paymentMethod: "Efectivo",
        deliveryStatus: "Entregada",
      });
    expect(res.status).toBe(201);
    const left = await LocationStock.findOne({ tenant: solo._id, location: soloDeposit._id, product: soloProduct._id }).lean();
    expect(left.stock).toBe(5);
  });

  it("a sucursal without a place cannot sell", async () => {
    const orphan = await User.create({ tenant: tenantId, fullName: "Sin lugar", email: "sin-lugar-kan38@test.local", passwordHash: "not-used", role: "sucursal", location: null });
    const token = jwt.sign({ userId: orphan._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
    const res = await sell(token, 1);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await totalOf()).toBe(15);
    expect(await stockAt(placeX)).toBe(5);
  });

  // Known gap (KAN-38): a sucursal user without a place gets the tenant total from the product list.
  // Expected by the checklist: it sees no place stock at all.
  it.fails("a sucursal without a place does not see the tenant total stock", async () => {
    const orphan = await User.create({ tenant: tenantId, fullName: "Sin lugar lista", email: "sin-lugar-lista-kan38@test.local", passwordHash: "not-used", role: "sucursal", location: null });
    const token = jwt.sign({ userId: orphan._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
    const res = await request(app)
      .get("/api/products")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", `10.38.0.${++ip}`);
    const row = res.body.find((p) => String(p._id) === String(product._id));
    expect(row.stock).toBe(0);
  });
});
