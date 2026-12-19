/**
 * @fileoverview Combo ABM and plan gate (feature "combos"). Sales expansion is not covered here.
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
let ip = 0;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

const tenantWithAdmin = async (name, complements) => {
  const tenant = await Tenant.create({ name, plan: "app_base", complements });
  const admin = await User.create({
    tenant: tenant._id,
    fullName: name,
    email: `${name.replace(/\W/g, "").toLowerCase()}@test.local`,
    passwordHash: "not-used",
    role: "admin",
  });
  const token = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  const product = (label, price) =>
    Product.create({ tenant: tenant._id, name: `${label}`, price, costPrice: 1, stock: 10 });
  return { tenant, token, product };
};

const call = (method, path, token, body) => {
  ip += 1;
  const req = request(app)[method](path)
    .set("Authorization", `Bearer ${token}`)
    .set("X-Forwarded-For", `10.20.0.${ip}`);
  return body ? req.send(body) : req;
};

describe("combos plan gate", () => {
  it("refuses tenants without the combos complement", async () => {
    const { token } = await tenantWithAdmin("Sin Combos", []);
    const res = await call("get", "/api/combos", token);
    expect(res.status).toBe(403);
  }, 30000);
});

describe("combos ABM", () => {
  it("creates a combo and lists it", async () => {
    const { token, product } = await tenantWithAdmin("Con Combos", ["combos"]);
    const a = await product("Proteina", 5000);
    const b = await product("Creatina", 3000);

    const created = await call("post", "/api/combos", token, {
      name: "Pack Mañana",
      price: 7000,
      components: [
        { productId: a._id.toString(), quantity: 1 },
        { productId: b._id.toString(), quantity: 2 },
      ],
    });
    expect(created.status).toBe(201);
    expect(created.body.components).toHaveLength(2);

    const list = await call("get", "/api/combos", token);
    expect(list.body.map((c) => c.name)).toEqual(["Pack Mañana"]);
  }, 30000);

  it("rejects fewer than two components, repeated products and unknown products", async () => {
    const { token, product } = await tenantWithAdmin("Validaciones", ["combos"]);
    const a = await product("Uno", 100);
    const base = { name: "Combo", price: 150 };

    const single = await call("post", "/api/combos", token, {
      ...base,
      components: [{ productId: a._id.toString(), quantity: 1 }],
    });
    expect(single.status).toBe(400);

    const repeated = await call("post", "/api/combos", token, {
      ...base,
      components: [
        { productId: a._id.toString(), quantity: 1 },
        { productId: a._id.toString(), quantity: 2 },
      ],
    });
    expect(repeated.status).toBe(400);

    const unknown = await call("post", "/api/combos", token, {
      ...base,
      components: [
        { productId: a._id.toString(), quantity: 1 },
        { productId: new mongoose.Types.ObjectId().toString(), quantity: 1 },
      ],
    });
    expect(unknown.status).toBe(400);
  }, 30000);

  it("rejects a zero quantity and a negative price", async () => {
    const { token, product } = await tenantWithAdmin("Montos", ["combos"]);
    const a = await product("A", 100);
    const b = await product("B", 100);
    const components = [
      { productId: a._id.toString(), quantity: 0 },
      { productId: b._id.toString(), quantity: 1 },
    ];
    const zeroQty = await call("post", "/api/combos", token, { name: "X", price: 10, components });
    expect(zeroQty.status).toBe(400);

    const negative = await call("post", "/api/combos", token, {
      name: "X",
      price: -1,
      components: [
        { productId: a._id.toString(), quantity: 1 },
        { productId: b._id.toString(), quantity: 1 },
      ],
    });
    expect(negative.status).toBe(400);
  }, 30000);

  it("updates and deactivates a combo", async () => {
    const { token, product } = await tenantWithAdmin("Editar", ["combos"]);
    const a = await product("A", 100);
    const b = await product("B", 100);
    const created = await call("post", "/api/combos", token, {
      name: "Viejo",
      price: 150,
      components: [
        { productId: a._id.toString(), quantity: 1 },
        { productId: b._id.toString(), quantity: 1 },
      ],
    });

    const updated = await call("put", `/api/combos/${created.body._id}`, token, { name: "Nuevo", price: 180 });
    expect(updated.status).toBe(200);
    expect(updated.body.name).toBe("Nuevo");

    const removed = await call("delete", `/api/combos/${created.body._id}`, token);
    expect(removed.status).toBe(200);
    const list = await call("get", "/api/combos", token);
    expect(list.body).toHaveLength(0);
  }, 30000);
});
