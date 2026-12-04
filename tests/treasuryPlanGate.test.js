/**
 * @fileoverview Treasury belongs to the "Bancos y Tesorería" complement (feature banking).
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

const adminFor = async (name, complements) => {
  const tenant = await Tenant.create({ name, plan: "app_base", complements });
  const admin = await User.create({
    tenant: tenant._id,
    fullName: name,
    email: `${name.replace(/\W/g, "").toLowerCase()}@test.local`,
    passwordHash: "not-used",
    role: "admin",
  });
  return jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
};

describe("treasury plan gate", () => {
  it("refuses the base plan without the bancos complement", async () => {
    const token = await adminFor("Kiosco Base", []);
    const res = await request(app)
      .get("/api/treasury/overview")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", "10.8.0.1");
    expect(res.status).toBe(403);
  }, 30000);

  it("allows the bancos complement", async () => {
    const token = await adminFor("Con Bancos", ["bancos"]);
    const res = await request(app)
      .get("/api/treasury/overview")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", "10.8.0.2");
    expect(res.status).not.toBe(403);
  }, 30000);
});
