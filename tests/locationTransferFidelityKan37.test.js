/**
 * @fileoverview KAN-37: a transfer between places moves stock exactly: what leaves the origin arrives
 * at the destination, nothing is duplicated or lost, and the product total never changes. Each transfer
 * writes two movements (OUT at the origin, IN at the destination) sharing a transferId, and a repeated
 * Idempotency-Key replays the first transfer instead of moving stock again.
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
const StockMovement = require("../src/models/stockMovement.model");
const { Product } = require("../src/models/product.model");

let mongoServer;
let app;
let tenantId;
let adminToken;
let sellerToken;
let central;
let branchA;
let branchB;
let ip = 370;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  // Background index builds hold collection locks; transactions would time out against them.
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "KAN-37 Transferencias", plan: "app_base", complements: ["multi_location"] });
  tenantId = tenant._id;
  await openCashClosing(tenantId);
  const admin = await User.create({ tenant: tenantId, fullName: "Dueño KAN-37", email: "dueno-kan37@test.local", passwordHash: "not-used", role: "admin" });
  adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  const seller = await User.create({ tenant: tenantId, fullName: "Sucursal KAN-37", email: "sucursal-kan37@test.local", passwordHash: "not-used", role: "sucursal", location: null });
  sellerToken = jwt.sign({ userId: seller._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

  central = await Location.create({ tenant: tenantId, name: "CENTRAL", kind: "deposito" });
  branchA = await Location.create({ tenant: tenantId, name: "AVEIRO", kind: "sucursal" });
  branchB = await Location.create({ tenant: tenantId, name: "BELÉM", kind: "sucursal" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

let product;

beforeEach(async () => {
  await Promise.all([
    Product.deleteMany({ tenant: tenantId }),
    LocationStock.deleteMany({ tenant: tenantId }),
    StockMovement.deleteMany({ tenant: tenantId }),
  ]);
  // Stock starts entirely in the central deposit: 20 units, total 20.
  product = await Product.create({ tenant: tenantId, name: `Harina transfer ${++ip}`, price: 10, costPrice: 2, stock: 20 });
  await LocationStock.create({ tenant: tenantId, location: central._id, product: product._id, stock: 20 });
});

const transfer = (fromLocationId, toLocationId, quantity, { token = adminToken, headers = {} } = {}) => {
  const req = request(app)
    .post("/api/locations/transfers")
    .set("Authorization", `Bearer ${token}`)
    .set("X-Forwarded-For", `10.37.0.${++ip}`);
  for (const [key, value] of Object.entries(headers)) req.set(key, value);
  return req.send({
    fromLocationId: String(fromLocationId),
    toLocationId: String(toLocationId),
    productId: String(product._id),
    quantity,
  });
};

const placeStock = async (location) =>
  (await LocationStock.findOne({ tenant: tenantId, location: location._id, product: product._id }).lean())?.stock ?? 0;

const sumAllPlaces = async () => {
  const rows = await LocationStock.find({ tenant: tenantId, product: product._id }).lean();
  return rows.reduce((acc, row) => acc + row.stock, 0);
};

const totalOf = async () => (await Product.findById(product._id).lean()).stock;

describe("KAN-37 transferencias entre lugares: fidelidad", () => {
  it("a simple transfer from A to B moves N out of A into B and keeps the product total", async () => {
    await transfer(central._id, branchA._id, 5).expect(201);
    expect(await placeStock(central)).toBe(15);
    expect(await placeStock(branchA)).toBe(5);
    expect(await totalOf()).toBe(20);
    expect(await sumAllPlaces()).toBe(20);
  });

  it("a fractional quantity is exact at the origin and at the destination", async () => {
    await transfer(central._id, branchA._id, 2.25).expect(201);
    expect(await placeStock(central)).toBe(17.75);
    expect(await placeStock(branchA)).toBe(2.25);
    expect(await sumAllPlaces()).toBe(20);
  });

  it("insufficient stock at the origin is refused and neither place changes", async () => {
    const res = await transfer(central._id, branchA._id, 21);
    expect(res.status).toBe(400);
    expect(res.body.error?.code ?? res.body.code).toBe("INSUFFICIENT_STOCK");
    expect(await placeStock(central)).toBe(20);
    expect(await placeStock(branchA)).toBe(0);
    expect(await sumAllPlaces()).toBe(20);
  });

  it("a failure while adding to the destination rolls back the subtraction from the origin", async () => {
    const original = LocationStock.findOneAndUpdate.bind(LocationStock);
    let call = 0;
    const spy = vi.spyOn(LocationStock, "findOneAndUpdate").mockImplementation((...args) => {
      call += 1;
      // First call is the origin decrement; the second is the destination increment: make it fail.
      if (call === 2) return Promise.reject(new Error("fallo simulado en destino"));
      return original(...args);
    });
    try {
      const res = await transfer(central._id, branchA._id, 4);
      expect(res.status).toBeGreaterThanOrEqual(500);
    } finally {
      spy.mockRestore();
    }
    expect(await placeStock(central)).toBe(20);
    expect(await placeStock(branchA)).toBe(0);
    expect(await sumAllPlaces()).toBe(20);
  });

  it("a transfer from a place to itself is refused", async () => {
    const res = await transfer(central._id, central._id, 3);
    expect(res.status).toBe(400);
    expect(res.body.error?.code ?? res.body.code).toBe("SAME_LOCATION");
    expect(await placeStock(central)).toBe(20);
  });

  it("a zero or negative quantity is refused and changes nothing", async () => {
    for (const quantity of [0, -3]) {
      const res = await transfer(central._id, branchA._id, quantity);
      expect(res.status).toBe(400);
    }
    expect(await placeStock(central)).toBe(20);
    expect(await placeStock(branchA)).toBe(0);
    expect(await sumAllPlaces()).toBe(20);
  });

  it("two simultaneous transfers that together exceed the stock: only one succeeds and nothing goes negative", async () => {
    const [first, second] = await Promise.all([
      transfer(central._id, branchA._id, 15),
      transfer(central._id, branchB._id, 15),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([201, 400]);
    expect(await placeStock(central)).toBe(5);
    expect(await placeStock(central)).toBeGreaterThanOrEqual(0);
    expect(await sumAllPlaces()).toBe(20);
  });

  it("a sucursal user cannot transfer: 403", async () => {
    const res = await transfer(central._id, branchA._id, 1, { token: sellerToken });
    expect(res.status).toBe(403);
    expect(await placeStock(central)).toBe(20);
  });

  it("after many random transfers the sum per product across all places equals the starting stock", async () => {
    // Deterministic pseudo-random sequence so a failure can be replayed.
    let seed = 37;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const places = [central, branchA, branchB];
    await transfer(central._id, branchA._id, 6).expect(201);
    await transfer(central._id, branchB._id, 4).expect(201);

    for (let step = 0; step < 30; step += 1) {
      const from = places[Math.floor(next() * places.length)];
      let to = places[Math.floor(next() * places.length)];
      if (String(to._id) === String(from._id)) to = places[(places.indexOf(from) + 1) % places.length];
      const quantity = Math.round((next() * 4 + 0.25) * 4) / 4;
      await transfer(from._id, to._id, quantity);
      expect(await sumAllPlaces()).toBe(20);
    }
    expect(await totalOf()).toBe(20);
  });

  it("each transfer records one OUT movement at the origin and one IN movement at the destination, sharing a transferId", async () => {
    await transfer(central._id, branchA._id, 3).expect(201);
    const moves = await StockMovement.find({ tenant: tenantId, product: product._id, type: "TRANSFERENCIA" }).lean();
    expect(moves).toHaveLength(2);
    const out = moves.find((m) => m.transferRole === "OUT");
    const incoming = moves.find((m) => m.transferRole === "IN");
    expect(out && incoming).toBeTruthy();
    expect(String(out.transferId)).toBe(String(incoming.transferId));
    expect(out.quantity).toBe(3);
    expect(incoming.quantity).toBe(3);
    expect(String(out.fromLocation)).toBe(String(central._id));
    expect(String(incoming.toLocation)).toBe(String(branchA._id));
  });

  it("the same Idempotency-Key sent twice moves the stock once and the replay is marked", async () => {
    const headers = { "Idempotency-Key": `kan37-${ip}` };
    await transfer(central._id, branchA._id, 4, { headers }).expect(201);
    const replay = await transfer(central._id, branchA._id, 4, { headers });
    expect(replay.status).toBe(200);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(await placeStock(branchA)).toBe(4);
    expect(await placeStock(central)).toBe(16);
    expect(await sumAllPlaces()).toBe(20);
    expect(await StockMovement.countDocuments({ tenant: tenantId, product: product._id, type: "TRANSFERENCIA" })).toBe(2);
  });
});
