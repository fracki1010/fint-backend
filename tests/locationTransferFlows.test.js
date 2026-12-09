/**
 * @fileoverview Transfers between the central deposit and a branch, in both directions. After every
 * step the product total must equal the sum of the stock in every place.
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
const Location = require("../src/models/location.model");
const LocationStock = require("../src/models/locationStock.model");
const { Product } = require("../src/models/product.model");

let mongoServer;
let app;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  // Background index builds hold collection locks; transactions would time out against them.
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

describe("transfers between the central deposit and a branch", () => {
  let tenantId;
  let token;
  let central;
  let branch;
  let product;
  let ip = 20;

  const nextIp = () => `10.9.0.${ip++}`;

  const movement = (body) =>
    request(app)
      .post("/api/stock-movements")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", nextIp())
      .send(body);

  const transfer = (fromLocationId, toLocationId, quantity) =>
    request(app)
      .post("/api/locations/transfers")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", nextIp())
      .send({ fromLocationId: String(fromLocationId), toLocationId: String(toLocationId), productId: String(product._id), quantity });

  const placeStock = async (location) =>
    (await LocationStock.findOne({ tenant: tenantId, location: location._id, product: product._id }).lean())?.stock ?? 0;

  const expectInvariant = async () => {
    const total = (await Product.findById(product._id).lean()).stock;
    const rows = await LocationStock.find({ tenant: tenantId, product: product._id }).lean();
    const sum = rows.reduce((acc, row) => acc + row.stock, 0);
    expect(sum).toBe(total);
    return { total, sum };
  };

  beforeAll(async () => {
    const tenant = await Tenant.create({ name: "Transfer Flows", plan: "app_base", complements: ["multi_location"] });
    tenantId = tenant._id;
    await openCashClosing(tenantId);
    const admin = await User.create({
      tenant: tenantId,
      fullName: "Dueño Transferencias",
      email: "dueno-transfers@test.local",
      passwordHash: "not-used",
      role: "admin",
    });
    token = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

    central = await Location.create({ tenant: tenantId, name: "CENTRAL", kind: "deposito" });
    branch = await Location.create({ tenant: tenantId, name: "AVEIRO", kind: "sucursal" });
    product = await Product.create({ tenant: tenantId, name: "Barrita flujo", price: 10, stock: 0 });

    // Stock enters through the central deposit, like a purchase does.
    const entry = await movement({ product: product._id, type: "ENTRADA", quantity: 20, reason: "Compra" });
    expect([200, 201]).toContain(entry.status);
  });

  it("starts with every unit in the central deposit", async () => {
    expect(await placeStock(central)).toBe(20);
    expect(await placeStock(branch)).toBe(0);
    await expectInvariant();
  });

  it("moves stock from the central deposit to a branch", async () => {
    const res = await transfer(central._id, branch._id, 8);
    expect(res.status).toBe(201);
    expect(await placeStock(central)).toBe(12);
    expect(await placeStock(branch)).toBe(8);
    await expectInvariant();
  });

  it("moves stock back from the branch to the central deposit without duplicating it", async () => {
    const res = await transfer(branch._id, central._id, 5);
    expect(res.status).toBe(201);
    expect(await placeStock(branch)).toBe(3);
    expect(await placeStock(central)).toBe(17);
    const { total, sum } = await expectInvariant();
    expect(total).toBe(20);
    expect(sum).toBe(20);
  });

  it("refuses to move more than the origin holds and changes nothing", async () => {
    const before = { central: await placeStock(central), branch: await placeStock(branch) };
    const res = await transfer(branch._id, central._id, 99);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("INSUFFICIENT_STOCK");
    expect(await placeStock(central)).toBe(before.central);
    expect(await placeStock(branch)).toBe(before.branch);
    await expectInvariant();
  });

  it("keeps the invariant after a merma taken from the central deposit", async () => {
    const res = await movement({ product: product._id, type: "MERMA", quantity: 2, reason: "Se rompió" });
    expect([200, 201]).toContain(res.status);
    expect(await placeStock(central)).toBe(15);
    const { total } = await expectInvariant();
    expect(total).toBe(18);
  });
});
