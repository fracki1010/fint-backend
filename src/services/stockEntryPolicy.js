const Tenant = require("../models/tenant.model");
const { tenantFeatures } = require("../config/complementConfig");
const { sendError } = require("../utils/http");

// With the "Proveedores y Compras" complement (feature supplier_account), stock enters only through purchases.
// Manual increases are refused; decreases (merma, salida, count corrections that lower stock) stay allowed.
const PURCHASE_FEATURE = "supplier_account";
const STOCK_ENTRY_CODE = "STOCK_ENTRY_ONLY_FROM_PURCHASES";
const STOCK_ENTRY_MESSAGE =
  "El stock entra solo por compras, porque tenés activo el complemento Proveedores y Compras.";

const STOCK_ENTRY_TYPES = new Set(["ENTRADA", "AJUSTE"]);

async function purchasesOwnStock(tenantId) {
  if (!tenantId) return false;
  const tenant = await Tenant.findById(tenantId).select("complements legacyFeatures").lean();
  return Boolean(tenant) && tenantFeatures(tenant).includes(PURCHASE_FEATURE);
}

const sendStockEntryError = (res) =>
  sendError(res, { status: 403, code: STOCK_ENTRY_CODE, message: STOCK_ENTRY_MESSAGE });

// Route guard for endpoints that always increase stock.
function refuseStockEntry(req, res, next) {
  purchasesOwnStock(req.user?.tenant)
    .then((blocked) => (blocked ? sendStockEntryError(res) : next()))
    .catch(next);
}

// Route guard for stock movements: only the increasing types are refused.
function refuseStockEntryMovement(req, res, next) {
  if (!STOCK_ENTRY_TYPES.has(req.body?.type)) return next();
  return refuseStockEntry(req, res, next);
}

module.exports = {
  purchasesOwnStock,
  refuseStockEntry,
  refuseStockEntryMovement,
  STOCK_ENTRY_CODE,
  STOCK_ENTRY_MESSAGE,
};
