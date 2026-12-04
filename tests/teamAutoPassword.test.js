/**
 * @fileoverview A team member created with an automatic password gets it by email, never in the response.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import request from "supertest";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { MongoMemoryReplSet } from "mongodb-memory-server";


process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test_jwt_secret_123";
process.env.ADMIN_SETUP_KEY = "test_setup_key_123";
process.env.AUTH_BOOTSTRAP_ENABLED = "true";
process.env.CORS_ORIGINS = "http://localhost:5173";
process.env.FRONTEND_URL = "https://fint-guard.web.app";

// The controller reads sendEmail when it loads, so replace it on the module before the app loads.
const emailService = require("../src/services/emailService");
const sendEmail = vi.fn(async () => ({ success: true, messageId: "test" }));
emailService.sendEmail = sendEmail;

const { createApp } = require("../src/app");
const Tenant = require("../src/models/tenant.model");
const User = require("../src/models/user.model");

let mongoServer;
let app;
let adminToken;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  const tenant = await Tenant.create({ name: "Team Auto", plan: "app_base", complements: ["team_10"] });
  const admin = await User.create({
    tenant: tenant._id,
    fullName: "Dueño Team",
    email: "dueno-team@test.local",
    passwordHash: "not-used",
    role: "admin",
  });
  adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

describe("team member with automatic password", () => {
  it("creates the member, emails the password and does not return it", async () => {
    sendEmail.mockClear();
    const res = await request(app)
      .post("/api/team")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.9.0.1")
      .send({ fullName: "Ana Auto", email: "ana.auto@test.local", role: "lectura", passwordType: "auto" });

    expect(res.status).toBe(201);
    expect(res.body.emailSent).toBe(true);
    expect(JSON.stringify(res.body)).not.toMatch(/password/i);

    expect(sendEmail).toHaveBeenCalledTimes(1);
    const sent = sendEmail.mock.calls[0][0];
    expect(sent.to).toBe("ana.auto@test.local");
    const tempPassword = sent.text.match(/Contraseña temporal: (\S+)/)[1];
    expect(tempPassword.length).toBeGreaterThanOrEqual(12);

    const user = await User.findOne({ email: "ana.auto@test.local" }).lean();
    expect(await bcrypt.compare(tempPassword, user.passwordHash)).toBe(true);
  });

  it("still requires a password of at least 6 characters when it is chosen by the admin", async () => {
    const res = await request(app)
      .post("/api/team")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.9.0.2")
      .send({ fullName: "Bea", email: "bea@test.local", role: "lectura", password: "123" });
    expect(res.status).toBe(400);
  });
});
