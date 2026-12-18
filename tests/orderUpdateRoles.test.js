/**
 * @fileoverview Only admin and ventas can update an order (mark it delivered, change payment).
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
let tenant;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  tenant = await Tenant.create({ name: "Roles Orders", plan: "app_base" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

const tokenFor = async (role, email) => {
  const user = await User.create({
    tenant: tenant._id,
    fullName: email,
    email,
    passwordHash: "not-used",
    role,
  });
  return jwt.sign({ userId: user._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
};

const putOrder = (token, ip) =>
  request(app)
    .put(`/api/orders/${new mongoose.Types.ObjectId()}`)
    .set("Authorization", `Bearer ${token}`)
    .set("X-Forwarded-For", ip)
    .send({ deliveryStatus: "Entregada" });

describe("order update roles", () => {
  it.each(["lectura", "contabilidad", "deposito", "sucursal"])("refuses %s", async (role) => {
    const token = await tokenFor(role, `${role}-upd@test.local`);
    const res = await putOrder(token, `10.11.0.${role.length}`);
    expect(res.status).toBe(403);
  }, 30000);

  // Only the guard is asserted: the order is missing, so the response is 404 or, under lock contention, 500.
  it.each(["admin", "ventas"])("lets %s past the role guard", async (role) => {
    const token = await tokenFor(role, `${role}-upd@test.local`);
    const res = await putOrder(token, `10.11.1.${role.length}`);
    expect(res.status).not.toBe(403);
  }, 30000);
});
