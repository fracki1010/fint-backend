const jwt = require("jsonwebtoken");

const User = require("../models/user.model");
const { getRequiredEnv } = require("../config/runtime");
const { sendError } = require("../utils/http");

const resolveUserByToken = async (token) => {
  if (!token) return null;

  const jwtSecret = getRequiredEnv("JWT_SECRET");
  const payload = jwt.verify(token, jwtSecret);
  const user = await User.findById(payload.userId).select("-passwordHash");

  if (!user || !user.isActive) return null;
  return user;
};

// A sucursal user sells and sees stock: read the catalog and its own place, list and open
// its orders, create sales. Payments, comprobantes and any other order change stay with the owner.
const SUCURSAL_ROUTES = [
  { method: "GET", path: /^\/api\/(products|locations|settings)(\/|$|\?)/ },
  // Clients: the list, the generic client and one client's basic record. Accounts, aging and a client's orders stay with the owner.
  { method: "GET", path: /^\/api\/clients(\/generic|\/[^/]+)?\/?(\?|$)/ },
  { method: "GET", path: /^\/api\/orders\/?(\?|$)/ },
  { method: "GET", path: /^\/api\/orders\/[^/]+$/ },
  { method: "POST", path: /^\/api\/orders\/?$/ },
];
const isSucursalAllowed = (method, url) => {
  const path = String(url || "").split("?")[0];
  return SUCURSAL_ROUTES.some((rule) => rule.method === method && rule.path.test(path));
};

const authMiddleware = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7)
      : null;

    if (!token) {
      return sendError(res, {
        status: 401,
        code: "AUTH_REQUIRED",
        message: "No autenticado",
      });
    }

    const user = await resolveUserByToken(token);
    if (!user) {
      return sendError(res, {
        status: 401,
        code: "INVALID_SESSION",
        message: "Sesion invalida",
      });
    }

    req.user = user;
    if (user.role === "sucursal" && !isSucursalAllowed(req.method, req.originalUrl)) {
      return sendError(res, {
        status: 403,
        code: "FORBIDDEN",
        message: "Tu usuario de sucursal solo puede vender y ver stock.",
      });
    }
    return next();
  } catch {
    return sendError(res, {
      status: 401,
      code: "INVALID_TOKEN",
      message: "Token invalido o expirado",
    });
  }
};

module.exports = authMiddleware;
module.exports.resolveUserByToken = resolveUserByToken;
module.exports.isSucursalAllowed = isSucursalAllowed;
