/**
 * @fileoverview Products of the same family (group) keep their own stock and share a total per group.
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
const { Product } = require("../src/models/product.model");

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

describe("product groups", () => {
  let tenantId;
  let adminToken;
  let sucursalToken;
  let limonId;

  beforeAll(async () => {
    const tenant = await Tenant.create({ name: "Groups Store", plan: "app_base", complements: [] });
    tenantId = tenant._id;
    const admin = await User.create({
      tenant: tenantId, fullName: "Dueño Grupos", email: "dueno-grupos@test.local", passwordHash: "x", role: "admin",
    });
    const sucursal = await User.create({
      tenant: tenantId, fullName: "Sucursal Grupos", email: "sucursal-grupos@test.local", passwordHash: "x", role: "sucursal",
    });
    adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
    sucursalToken = jwt.sign({ userId: sucursal._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
    await Product.create({ tenant: tenantId, name: "Creatina 300 g Naranja", group: "Creatina 300 g", stock: 10, price: 1 });
    await Product.create({ tenant: tenantId, name: "Creatina 300 g Frutilla", group: "Creatina 300 g", stock: 4, price: 1 });
    await Product.create({ tenant: tenantId, name: "Agua sin grupo", stock: 99, price: 1 });
  });

  it("sums stock per group and leaves products without a group out", async () => {
    const res = await request(app).get("/api/products/groups").set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.groups).toEqual([{ group: "Creatina 300 g", products: 2, totalStock: 14 }]);
  });

  it("keeps each flavor's own stock in the product list", async () => {
    const res = await request(app).get("/api/products").set("Authorization", `Bearer ${adminToken}`);
    const list = Array.isArray(res.body) ? res.body : res.body.products;
    const naranja = list.find((p) => p.name === "Creatina 300 g Naranja");

    expect(naranja.stock).toBe(10);
    expect(naranja.group).toBe("Creatina 300 g");
  });

  it("does not show group totals to sucursal users", async () => {
    const res = await request(app).get("/api/products/groups").set("Authorization", `Bearer ${sucursalToken}`);

    expect(res.status).toBe(403);
  });

  it("assigns and clears a group on edit", async () => {
    const limon = await Product.create({ tenant: tenantId, name: "Creatina Limón", stock: 2, price: 1 });
    limonId = limon._id;

    const assign = await request(app)
      .put(`/api/products/${limonId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ group: "Creatina 300 g" });
    expect(assign.status).toBe(200);
    const grouped = await Product.findById(limonId).lean();
    expect(grouped.group).toBe("Creatina 300 g");

    const clear = await request(app)
      .put(`/api/products/${limonId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ group: null });
    expect(clear.status).toBe(200);
    const cleared = await Product.findById(limonId).lean();
    expect(cleared.group).toBeFalsy();
  });
});
