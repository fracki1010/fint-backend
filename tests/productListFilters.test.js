/**
 * @fileoverview The product list filters on the server, across the whole catalog and not only the current page.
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

describe("product list filters", () => {
  let token;

  beforeAll(async () => {
    const tenant = await Tenant.create({ name: "Filters Store", plan: "app_base", complements: [] });
    const admin = await User.create({
      tenant: tenant._id, fullName: "Dueño Filtros", email: "dueno-filtros@test.local", passwordHash: "x", role: "admin",
    });
    token = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
    const t = tenant._id;
    await Product.create({ tenant: t, name: "Creatina Naranja", group: "Creatina 300 g", categories: ["Suplementos"], stock: 10, minStock: 4, price: 1 });
    await Product.create({ tenant: t, name: "Creatina Frutilla", group: "Creatina 300 g", categories: ["Suplementos"], stock: 2, minStock: 4, price: 1 });
    await Product.create({ tenant: t, name: "Agua", categories: ["Bebidas"], stock: 0, minStock: 5, price: 1 });
    await Product.create({ tenant: t, name: "Galletita", categories: ["Almacén"], stock: 50, price: 1 });
  });

  const list = (query) =>
    request(app).get(`/api/products?page=1&limit=10${query}`.replace("&limit=10&limit=", "&limit=")).set("Authorization", `Bearer ${token}`);

  it("search reaches the server and narrows the list", async () => {
    const res = await list("&search=creatina");

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.products.map((p) => p.name).sort()).toEqual(["Creatina Frutilla", "Creatina Naranja"]);
  });

  it("category filters the whole catalog, not only the current page", async () => {
    const res = await list("&limit=1&category=Suplementos");

    expect(res.body.total).toBe(2);
    expect(res.body.products).toHaveLength(1);
  });

  it("group keeps only the flavors of that family", async () => {
    const res = await list("&group=Creatina%20300%20g");

    expect(res.body.total).toBe(2);
    expect(res.body.products.every((p) => p.group === "Creatina 300 g")).toBe(true);
  });

  it("lowStock keeps products at or below their minimum, and ignores products without a minimum", async () => {
    const res = await list("&lowStock=true");

    expect(res.body.products.map((p) => p.name).sort()).toEqual(["Agua", "Creatina Frutilla"]);
  });

  it("returns the categories of the whole catalog for the chips", async () => {
    const res = await list("&limit=1");

    expect(res.body.categories).toEqual(["Almacén", "Bebidas", "Suplementos"]);
  });
});
