require("./helpers/openCashClosing");
/**
 * @fileoverview An admin picks the place a sale is made from. The sale takes stock from that place only.
 * A user tied to a place keeps selling from their own place whatever the request says.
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
let sellerToken;
let central;
let branch;
let client;
let product;
let ip = 80;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  // Background index builds hold collection locks; transactions would time out against them.
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "Sale Place Store", plan: "app_base", complements: ["multi_location"] });
  tenantId = tenant._id;
  await openCashClosing(tenantId);

  const admin = await User.create({ tenant: tenantId, fullName: "Dueño Ventas", email: "dueno-ventas@test.local", passwordHash: "not-used", role: "admin" });
  adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

  central = await Location.create({ tenant: tenantId, name: "CENTRAL", kind: "deposito" });
  branch = await Location.create({ tenant: tenantId, name: "AVEIRO", kind: "sucursal" });
  const seller = await User.create({ tenant: tenantId, fullName: "Vendedor Aveiro", email: "vendedor-aveiro@test.local", passwordHash: "not-used", role: "sucursal", location: branch._id });
  sellerToken = jwt.sign({ userId: seller._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

  // Sucursal users sell only to the generic "Consumidor Final" client.
  client = await Client.create({ tenant: tenantId, name: "Consumidor Final", phone: "3511234567" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

beforeEach(async () => {
  await Promise.all([Product.deleteMany({ tenant: tenantId }), LocationStock.deleteMany({ tenant: tenantId })]);
  product = await Product.create({ tenant: tenantId, name: `Venta lugar ${++ip}`, price: 100, costPrice: 50, stock: 10 });
  await LocationStock.create({ tenant: tenantId, location: central._id, product: product._id, stock: 5 });
  await LocationStock.create({ tenant: tenantId, location: branch._id, product: product._id, stock: 5 });
});

const sell = (token, quantity, location, { delivered = true } = {}) => {
  const body = {
    client: client._id.toString(),
    items: [{ product: product.name, productId: product._id.toString(), quantity, price: 100 }],
    totalAmount: quantity * 100,
    salesStatus: "Confirmada",
    // A delivered sale must be paid; delivered sales move stock whichever moment the tenant deducts it on.
    paymentStatus: "Pagado",
    paymentMethod: "Efectivo",
    ...(delivered ? { deliveryStatus: "Entregada" } : {}),
  };
  // "" asks for the central deposit explicitly; null or undefined leaves the field out.
  if (location !== undefined && location !== null) body.location = location.toString();
  return request(app)
    .post("/api/orders")
    .set("Authorization", `Bearer ${token}`)
    .set("X-Forwarded-For", `10.11.0.${++ip}`)
    .send(body);
};

const stockAt = async (location) =>
  (await LocationStock.findOne({ tenant: tenantId, location: location._id, product: product._id }).lean())?.stock ?? 0;

describe("admin chooses the place a sale is made from", () => {
  it("a sale for a sucursal takes stock from that sucursal only", async () => {
    const res = await sell(adminToken, 2, branch._id);
    expect(res.status).toBe(201);
    expect(String(res.body.location)).toBe(String(branch._id));
    expect(await stockAt(branch)).toBe(3);
    expect(await stockAt(central)).toBe(5);
    expect((await Product.findById(product._id).lean()).stock).toBe(8);
  });

  it("a sale without a place is made from the central deposit", async () => {
    const res = await sell(adminToken, 1);
    expect(res.status).toBe(201);
    expect(res.body.location).toBeFalsy();
    expect(await stockAt(central)).toBe(4);
    expect(await stockAt(branch)).toBe(5);
  });

  it("a place that does not exist is rejected and changes nothing", async () => {
    const before = { central: await stockAt(central), branch: await stockAt(branch) };
    const res = await sell(adminToken, 1, new mongoose.Types.ObjectId());
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("LOCATION_NOT_FOUND");
    expect(await stockAt(central)).toBe(before.central);
    expect(await stockAt(branch)).toBe(before.branch);
  });

  it("a user tied to a sucursal keeps selling from it, whatever place the request names", async () => {
    const res = await sell(sellerToken, 1, central._id, { delivered: false });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(String(res.body.location)).toBe(String(branch._id));
    expect(await stockAt(branch)).toBe(4);
    expect(await stockAt(central)).toBe(5);
  });
});

describe("a sale whose product cannot be found", () => {
  it("is rejected instead of being saved without taking stock", async () => {
    const before = { central: await stockAt(central), branch: await stockAt(branch) };
    const ghost = new mongoose.Types.ObjectId();
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", `10.11.1.${++ip}`)
      .send({
        client: client._id.toString(),
        items: [{ product: "Producto que no existe", productId: ghost.toString(), quantity: 1, price: 100 }],
        totalAmount: 100,
        salesStatus: "Confirmada",
        paymentStatus: "Pagado",
        paymentMethod: "Efectivo",
        deliveryStatus: "Entregada",
        location: branch._id.toString(),
      });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(JSON.stringify(res.body)).toContain("PRODUCT_NOT_FOUND");
    expect(await stockAt(central)).toBe(before.central);
    expect(await stockAt(branch)).toBe(before.branch);
  });
});

describe("an admin tied to a sucursal can still pick the place per sale", () => {
  let tiedAdminToken;

  beforeAll(async () => {
    const tiedAdmin = await User.create({
      tenant: tenantId,
      fullName: "Admin Aveiro",
      email: "admin-aveiro@test.local",
      passwordHash: "not-used",
      role: "admin",
      location: branch._id,
    });
    tiedAdminToken = jwt.sign({ userId: tiedAdmin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  });

  it("without a choice, the sale is made from the admin's own sucursal", async () => {
    const res = await sell(tiedAdminToken, 1, null);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(String(res.body.location)).toBe(String(branch._id));
    expect(await stockAt(branch)).toBe(4);
    expect(await stockAt(central)).toBe(5);
  });

  it("an empty place is the central deposit", async () => {
    const res = await sell(tiedAdminToken, 2, "");
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.location).toBeFalsy();
    expect(await stockAt(central)).toBe(3);
    expect(await stockAt(branch)).toBe(5);
  });
});

describe("admin records the sale under a member of its place", () => {
  const member = async (location) =>
    User.create({ tenant: tenantId, fullName: "Miembro", email: `miembro-${++ip}@test.local`, passwordHash: "not-used", role: "sucursal", location: location._id });

  const sellAs = (seller, location) => {
    const body = {
      client: client._id.toString(),
      items: [{ product: product.name, productId: product._id.toString(), quantity: 1, price: 100 }],
      totalAmount: 100,
      salesStatus: "Confirmada",
      paymentStatus: "Pagado",
      paymentMethod: "Efectivo",
      deliveryStatus: "Entregada",
      location: location._id.toString(),
      seller: seller.toString(),
    };
    return request(app).post("/api/orders").set("Authorization", `Bearer ${adminToken}`).set("X-Forwarded-For", `10.11.1.${++ip}`).send(body);
  };

  it("a member who works at the place is recorded as the seller", async () => {
    const inBranch = await member(branch);
    const res = await sellAs(inBranch._id, branch);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(String(res.body.seller._id ?? res.body.seller)).toBe(String(inBranch._id));
  });

  it("the seller earns the commission the sale would give them", async () => {
    const seller = await User.create({ tenant: tenantId, fullName: "Vendedora comision", email: `comision-${++ip}@test.local`, passwordHash: "not-used", role: "sucursal", location: branch._id, commissionPercent: 10 });
    const res = await sellAs(seller._id, branch);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    // Margin 50 (price 100, cost 50) at 10%.
    expect(res.body.commissionPercent).toBe(10);
    expect(res.body.commission).toBe(5);
  });

  it("a member from another place is rejected and changes nothing", async () => {
    const elsewhere = await member(central);
    const before = await stockAt(branch);
    const res = await sellAs(elsewhere._id, branch);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("SELLER_NOT_IN_PLACE");
    expect(await stockAt(branch)).toBe(before);
  });

  it("an unknown seller is rejected", async () => {
    const res = await sellAs(new mongoose.Types.ObjectId(), branch);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("SELLER_NOT_FOUND");
  });
});
