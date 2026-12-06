/**
 * @fileoverview A user can reset their own password from an emailed one-time link.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose from "mongoose";
import request from "supertest";
import bcrypt from "bcryptjs";
import { MongoMemoryReplSet } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test_jwt_secret_123";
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
let tenant;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  tenant = await Tenant.create({ name: "Reset Co", plan: "app_base" });
  await User.create({
    tenant: tenant._id,
    fullName: "Rita Reset",
    email: "rita.reset@test.local",
    passwordHash: await bcrypt.hash("clave-vieja", 10),
    role: "admin",
  });
  await User.create({
    tenant: tenant._id,
    fullName: "Ines Inactiva",
    email: "ines.inactiva@test.local",
    passwordHash: await bcrypt.hash("clave-vieja", 10),
    role: "admin",
    isActive: false,
  });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

beforeEach(() => sendEmail.mockClear());

const tokenFromLastEmail = () => {
  const link = sendEmail.mock.calls[0][0].text.match(/https?:\/\/\S+/)[0];
  return new URL(link).searchParams.get("token");
};

describe("password reset by email", () => {
  it("answers the same for unknown emails and sends nothing", async () => {
    const res = await request(app)
      .post("/api/auth/forgot-password")
      .set("X-Forwarded-For", "10.20.0.1")
      .send({ email: "nadie@test.local" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("does not send a reset to inactive users", async () => {
    const res = await request(app)
      .post("/api/auth/forgot-password")
      .set("X-Forwarded-For", "10.20.0.2")
      .send({ email: "ines.inactiva@test.local" });

    expect(res.status).toBe(200);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("emails a one-time link that replaces the password", async () => {
    const res = await request(app)
      .post("/api/auth/forgot-password")
      .set("X-Forwarded-For", "10.20.0.3")
      .send({ email: "Rita.Reset@test.local" });

    expect(res.status).toBe(200);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const sent = sendEmail.mock.calls[0][0];
    expect(sent.to).toBe("rita.reset@test.local");
    expect(sent.text).toContain("https://fint-guard.web.app/activar?token=");
    expect(sent.text).toContain("mode=reset");

    const token = tokenFromLastEmail();
    const activation = await request(app)
      .post("/api/auth/activate")
      .set("X-Forwarded-For", "10.20.0.4")
      .send({ token, password: "clave-nueva" });
    expect(activation.status).toBe(200);

    const login = await request(app)
      .post("/api/auth/login")
      .set("X-Forwarded-For", "10.20.0.5")
      .send({ email: "rita.reset@test.local", password: "clave-nueva" });
    expect(login.status).toBe(200);

    const reused = await request(app)
      .post("/api/auth/activate")
      .set("X-Forwarded-For", "10.20.0.6")
      .send({ token, password: "otra-clave" });
    expect(reused.status).toBe(400);
  });

  it("rejects a malformed email", async () => {
    const res = await request(app)
      .post("/api/auth/forgot-password")
      .set("X-Forwarded-For", "10.20.0.7")
      .send({ email: "no-es-email" });

    expect(res.status).toBe(400);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});
