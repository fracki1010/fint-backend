/**
 * @fileoverview KAN-13: an admin can move a sucursal member to another place when editing.
 * Leaving a non-sucursal role clears the place on the server.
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

let mongoServer;
let app;
let adminToken;
let memberId;
let placeA;
let placeB;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "Team Location", plan: "app_base", complements: ["team_10", "multi_location"] });
  placeA = await Location.create({ tenant: tenant._id, name: "Sucursal A", kind: "sucursal" });
  placeB = await Location.create({ tenant: tenant._id, name: "Sucursal B", kind: "sucursal" });
  const admin = await User.create({ tenant: tenant._id, fullName: "Dueño", email: "dueno-kan13@test.local", passwordHash: "x", role: "admin" });
  const member = await User.create({
    tenant: tenant._id,
    fullName: "Vendedora",
    email: "vendedora-kan13@test.local",
    passwordHash: "x",
    role: "sucursal",
    location: placeA._id,
  });
  memberId = member._id.toString();
  adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

describe("KAN-13 cambiar la sucursal de un miembro al editarlo", () => {
  it("el admin mueve al miembro de Sucursal A a Sucursal B", async () => {
    const res = await request(app)
      .patch(`/api/team/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.13.0.1")
      .send({ fullName: "Vendedora", role: "sucursal", locationId: placeB._id.toString() });

    expect(res.status).toBe(200);
    const stored = await User.findById(memberId).lean();
    expect(String(stored.location)).toBe(String(placeB._id));
  });

  it("un lugar inexistente se rechaza y el miembro conserva su sucursal", async () => {
    const res = await request(app)
      .patch(`/api/team/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.13.0.2")
      .send({ locationId: new mongoose.Types.ObjectId().toString() });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_LOCATION");
    const stored = await User.findById(memberId).lean();
    expect(String(stored.location)).toBe(String(placeB._id));
  });
});
