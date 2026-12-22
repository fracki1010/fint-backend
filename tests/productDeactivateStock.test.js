/**
 * @fileoverview Deactivating a product holds no stock: the product total and every place row go to zero,
 * and the units that were there are recorded as a SALIDA.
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
const Location = require("../src/models/location.model");
const LocationStock = require("../src/models/locationStock.model");
const StockMovement = require("../src/models/stockMovement.model");
const { Product } = require("../src/models/product.model");

let mongoServer;
let app;
let tenantId;
let token;
let ip = 60;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  // Background index builds hold collection locks; transactions would time out against them.
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "Deactivate Store", plan: "app_base", complements: ["multi_location"] });
  tenantId = tenant._id;
  const admin = await User.create({
    tenant: tenantId,
    fullName: "Dueño Bajas",
    email: "dueno-bajas@test.local",
    passwordHash: "not-used",
    role: "admin",
  });
  token = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

const remove = (id) =>
  request(app)
    .delete(`/api/products/${id}`)
    .set("Authorization", `Bearer ${token}`)
    .set("X-Forwarded-For", `10.10.0.${++ip}`);

describe("deactivating a product zeroes its stock", () => {
  it("clears the total and every place, and records the units as SALIDAs per place", async () => {
    const central = await Location.create({ tenant: tenantId, name: "CENTRAL", kind: "deposito" });
    const branch = await Location.create({ tenant: tenantId, name: "AVEIRO", kind: "sucursal" });
    const product = await Product.create({ tenant: tenantId, name: "Baja con stock", price: 10, stock: 12 });
    await LocationStock.create({ tenant: tenantId, location: central._id, product: product._id, stock: 7 });
    await LocationStock.create({ tenant: tenantId, location: branch._id, product: product._id, stock: 5 });

    const res = await remove(product._id);
    expect(res.status).toBe(200);

    const updated = await Product.findById(product._id).lean();
    expect(updated.isActive).toBe(false);
    expect(updated.stock).toBe(0);
    const rows = await LocationStock.find({ product: product._id }).lean();
    expect(rows.every((row) => row.stock === 0)).toBe(true);
    const losses = await StockMovement.find({ product: product._id, type: "SALIDA" }).lean();
    expect(losses.reduce((sum, m) => sum + m.quantity, 0)).toBe(12);
    expect(losses.map((m) => String(m.fromLocation)).sort()).toEqual(
      [String(central._id), String(branch._id)].sort(),
    );
  });

  it("lists only the deactivated products with ?status=inactive", async () => {
    const gone = await Product.create({ tenant: tenantId, name: "Listado desactivado", price: 10, stock: 0 });
    await Product.create({ tenant: tenantId, name: "Listado activo", price: 10, stock: 0 });
    await remove(gone._id);

    const res = await request(app)
      .get("/api/products?status=inactive&page=1&limit=50")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", `10.10.0.${++ip}`);
    expect(res.status).toBe(200);
    const names = res.body.products.map((p) => p.name);
    expect(names).toContain("Listado desactivado");
    expect(names).not.toContain("Listado activo");
  });

  it("deactivates a product with no stock without recording a movement", async () => {
    const product = await Product.create({ tenant: tenantId, name: "Baja sin stock", price: 10, stock: 0 });

    const res = await remove(product._id);
    expect(res.status).toBe(200);

    const movements = await StockMovement.countDocuments({ product: product._id });
    expect(movements).toBe(0);
  });
});
