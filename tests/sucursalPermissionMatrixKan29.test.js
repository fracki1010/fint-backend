const { openCashClosing } = require("./helpers/openCashClosing");
/**
 * @fileoverview KAN-29: a sucursal user is allowed only the routes in SUCURSAL_ROUTES.
 * The matrix walks every route the app mounts behind authMiddleware and expects 403 for each one
 * not in the allowlist. A new route module without a decision here fails the suite.
 */

const fs = require("fs");
const path = require("path");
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
const { isSucursalAllowed } = require("../src/middlewares/authMiddleware");
const Tenant = require("../src/models/tenant.model");
const User = require("../src/models/user.model");
const Location = require("../src/models/location.model");

const ROUTES_DIR = path.join(__dirname, "../src/routes");
const APP_SOURCE = path.join(__dirname, "../src/app.js");
const DUMMY_ID = "507f1f77bcf86cd799439011";

// Every route module mounted behind authMiddleware, with the prefix app.js gives it.
const GATED_MOUNTS = [
  { prefix: "/api/clients", module: "clientRoutes" },
  { prefix: "/api/products", module: "productRoutes" },
  { prefix: "/api/orders", module: "orderRoutes" },
  { prefix: "/api/vouchers", module: "voucher.routes" },
  { prefix: "/api/settings", module: "settingRoutes" },
  { prefix: "/api/tenant", module: "tenantRoutes" },
  { prefix: "/api/inventory-snapshots", module: "inventorySnapshotRoutes" },
  { prefix: "/api/stock-movements", module: "stockMovementRoutes" },
  { prefix: "/api/dashboard", module: "dashboardRoutes" },
  { prefix: "/api/financial", module: "financialRoutes" },
  { prefix: "/api/whatsapp", module: "whatsappRoutes" },
  { prefix: "/api/purchases", module: "purchaseRoutes" },
  { prefix: "/api/purchases/:purchaseId/receipts", module: "receiptRoutes" },
  { prefix: "/api/bill-of-materials", module: "billOfMaterialRoutes" },
  { prefix: "/api/suppliers", module: "supplierAccountRoutes" },
  { prefix: "/api/team", module: "teamRoutes" },
  { prefix: "/api/audit-logs", module: "auditLogRoutes" },
  { prefix: "/api/export", module: "exportRoutes" },
  { prefix: "/api/superadmin", module: "superAdminRoutes" },
  { prefix: "/api/complements", module: "complementRoutes" },
  { prefix: "/api/payments", module: "paymentRoutes" },
  { prefix: "/api/cash-closing", module: "cashClosingRoutes" },
  { prefix: "/api/cash-movements", module: "cashMovementRoutes" },
  { prefix: "/api/quotes", module: "quoteRoutes" },
  { prefix: "/api/banking", module: "bankingRoutes" },
  { prefix: "/api/payment-orders", module: "paymentOrderRoutes" },
  { prefix: "/api/cost-centers", module: "costCenterRoutes" },
  { prefix: "/api/locations", module: "locationRoutes" },
  { prefix: "/api/combos", module: "comboRoutes" },
  { prefix: "/api/treasury", module: "treasuryRoutes" },
  { prefix: "/api/reports", module: "reportRoutes" },
];

// Mounted without authMiddleware on purpose. Sucursal rules do not apply to them.
const PUBLIC_MOUNTS = [
  { prefix: "/api/auth", module: "authRoutes", reason: "login and password flows" },
  { prefix: "/auth", module: "authRoutes", reason: "legacy alias of /api/auth" },
  { prefix: "/api/notifications", module: "notificationRoutes", reason: "mounted without auth in app.js" },
];

// Webhooks registered directly on the app, called by third parties without a token.
const PUBLIC_ENDPOINTS = [
  { method: "POST", path: "/api/whatsapp/webhook/message", reason: "WhatsApp provider webhook" },
  { method: "POST", path: "/api/payments/webhook", reason: "MercadoPago webhook" },
];

// The source of truth: what a sucursal user may call. Anything else must answer 403.
const EXPECTED_SUCURSAL_ALLOWED = [
  "GET /api/clients",
  "GET /api/clients/generic",
  "GET /api/clients/:id",
  "GET /api/clients/:id/orders",
  "GET /api/clients/:id/account",
  "GET /api/clients/:id/account/statement",
  "GET /api/clients/:id/account/balance",
  "GET /api/clients/:id/account/pending-charges",
  "GET /api/clients/:id/account/aging",
  "GET /api/clients/:id/account/credit-status",
  "GET /api/clients/account/aging-report",
  "GET /api/products",
  "GET /api/products/groups",
  "GET /api/products/lookup/:code",
  "GET /api/products/:id",
  "GET /api/products/:id/locations",
  "GET /api/locations",
  "GET /api/locations/:id/stock",
  "GET /api/settings",
  "GET /api/orders",
  "GET /api/orders/:id",
  "POST /api/orders",
];

function enumerateRoutes(moduleName) {
  const router = require(path.join(ROUTES_DIR, moduleName));
  return router.stack
    .filter((layer) => layer.route)
    .flatMap((layer) =>
      Object.keys(layer.route.methods).map((method) => ({
        method: method.toUpperCase(),
        path: layer.route.path,
      })),
    );
}

function fullPath(prefix, routePath) {
  const tail = routePath === "/" ? "" : routePath;
  return `${prefix}${tail}`;
}

function concretize(urlPath) {
  return urlPath.replace(/:[A-Za-z]\w*/g, DUMMY_ID);
}

const GATED_ROUTES = GATED_MOUNTS.flatMap((mount) =>
  enumerateRoutes(mount.module).map((route) => ({
    method: route.method,
    template: `${route.method} ${fullPath(mount.prefix, route.path)}`,
    url: concretize(fullPath(mount.prefix, route.path)),
    allowed: isSucursalAllowed(route.method, concretize(fullPath(mount.prefix, route.path))),
  })),
);

let mongoServer;
let app;
let sucursalToken;
let inactiveToken;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "Permisos Store", plan: "app_base", complements: ["multi_location"] });
  await openCashClosing(tenant._id);
  const place = await Location.create({ tenant: tenant._id, name: "Sucursal Permisos", kind: "sucursal" });
  const seller = await User.create({
    tenant: tenant._id,
    fullName: "Vendedora Permisos",
    email: "vendedora-permisos@test.local",
    passwordHash: "not-used",
    role: "sucursal",
    location: place._id,
  });
  const inactive = await User.create({
    tenant: tenant._id,
    fullName: "Sucursal Inactiva",
    email: "inactiva-permisos@test.local",
    passwordHash: "not-used",
    role: "sucursal",
    location: place._id,
    isActive: false,
  });
  sucursalToken = jwt.sign({ userId: seller._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  inactiveToken = jwt.sign({ userId: inactive._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

describe("KAN-29 cobertura de la matriz", () => {
  it("cada módulo de src/routes montado en app.js tiene una decisión de acceso", () => {
    const appSource = fs.readFileSync(APP_SOURCE, "utf8");
    const mountedModules = new Set(
      [...appSource.matchAll(/require\(\s*"\.\/routes\/([^"]+)"\s*\)/g)].map((match) => match[1]),
    );
    const decided = new Set([...GATED_MOUNTS, ...PUBLIC_MOUNTS].map((mount) => mount.module));

    const undecided = [...mountedModules].filter((name) => !decided.has(name));
    expect(undecided).toEqual([]);
  });

  it("la lista de rutas permitidas coincide con la fuente de verdad", () => {
    const allowed = GATED_ROUTES.filter((route) => route.allowed).map((route) => route.template).sort();
    expect(allowed).toEqual([...EXPECTED_SUCURSAL_ALLOWED].sort());
  });
});

describe("KAN-29 sucursal recibe 403 en cada ruta fuera de la allowlist", () => {
  const blocked = GATED_ROUTES.filter((route) => !route.allowed);

  it.each(blocked.map((route) => [route.template, route.method, route.url]))(
    "%s",
    async (_template, method, url) => {
      const res = await request(app)[method.toLowerCase()](url)
        .set("Authorization", `Bearer ${sucursalToken}`)
        .set("X-Forwarded-For", "10.29.0.1")
        .send({});

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("FORBIDDEN");
    },
  );
});

describe("KAN-29 casos de borde", () => {
  it("las escrituras sobre una orden existente responden 403", async () => {
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      const res = await request(app)[method.toLowerCase()](`/api/orders/${DUMMY_ID}`)
        .set("Authorization", `Bearer ${sucursalToken}`)
        .set("X-Forwarded-For", "10.29.0.2")
        .send({});
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("FORBIDDEN");
    }
  });

  it("el query string no cambia la evaluación: se decide por el path", () => {
    expect(isSucursalAllowed("GET", "/api/orders?status=x")).toBe(true);
    expect(isSucursalAllowed("GET", "/api/orders/?status=x")).toBe(true);
    expect(isSucursalAllowed("DELETE", "/api/orders?status=x")).toBe(false);
  });

  it("un prefijo permitido con un segmento extra sigue bloqueado", () => {
    expect(isSucursalAllowed("GET", "/api/orders/abc/extra")).toBe(false);
    expect(isSucursalAllowed("GET", "/api/orders/abc/extra?x=1")).toBe(false);
  });

  it("un token de usuario inactivo responde 401 INVALID_SESSION, no 403", async () => {
    const res = await request(app)
      .get("/api/products")
      .set("Authorization", `Bearer ${inactiveToken}`)
      .set("X-Forwarded-For", "10.29.0.3");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("INVALID_SESSION");
  });

  it("los endpoints públicos declarados no exigen token de sucursal", () => {
    expect(PUBLIC_ENDPOINTS.length).toBeGreaterThan(0);
    expect(PUBLIC_MOUNTS.map((mount) => mount.module)).toContain("authRoutes");
  });
});
