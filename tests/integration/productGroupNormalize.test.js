/**
 * @fileoverview Group names are free text. A new product reuses the spelling an active product of the
 * tenant already has (case and extra spaces ignored), so variants of one family share one group.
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
const { Product } = require("../../src/models/product.model");

let replSet;
let app;
let adminToken;
let tenantId;
let ip = 0;
const nextIp = () => `10.6.0.${++ip}`;

describe("product group normalization", () => {
  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replSet.getUri());
    await Product.init().catch(() => {});
    app = createApp({ allowedOrigins: ["http://localhost:5173"] });

    const tenant = await Tenant.create({ name: "Group Store", plan: "app_base", complements: [] });
    tenantId = tenant._id;
    const admin = await User.create({ tenant: tenantId, fullName: "Dueño Group", email: "dueno-group@test.local", passwordHash: "x", role: "admin" });
    adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  });

  afterAll(async () => {
    await mongoose.disconnect();
    if (replSet) await replSet.stop();
  });

  beforeEach(async () => {
    await Product.deleteMany({});
  });

  const create = (name, group) =>
    request(app)
      .post("/api/products")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", nextIp())
      .send({ name, group, price: 100, costPrice: 50, stock: 1 });

  it("a new flavor reuses the existing group spelling, ignoring case and extra spaces", async () => {
    const first = await create("Creatina 300 g Chocolate", "Creatina 300 g");
    expect([200, 201]).toContain(first.status);
    const second = await create("Creatina 300 g Vainilla", "  creatina   300 G ");
    expect([200, 201]).toContain(second.status);

    const groups = await Product.distinct("group", { tenant: tenantId });
    expect(groups).toEqual(["Creatina 300 g"]);
  });

  it("a genuinely new group keeps the text as typed (trimmed, single spaces)", async () => {
    const res = await create("Proteína whey", "  Proteína   whey  ");
    expect([200, 201]).toContain(res.status);
    expect((await Product.findById(res.body._id).lean()).group).toBe("Proteína whey");
  });

  it("the groups endpoint shows one family with all its flavors", async () => {
    await create("Creatina 300 g Chocolate", "Creatina 300 g");
    await create("Creatina 300 g Vainilla", "creatina 300 g");

    const res = await request(app)
      .get("/api/products/groups")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", nextIp());
    expect(res.status).toBe(200);
    const family = res.body.groups.find((g) => g.group === "Creatina 300 g");
    expect(family.products).toBe(2);
    expect(res.body.groups).toHaveLength(1);
  });
});
