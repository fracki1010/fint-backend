const COMPLEMENTS = {
  expansion: {
    id: "expansion",
    name: "Expansión de Límites",
    price: 4000,
    features: ["unlimited_products", "unlimited_orders"],
    limits: { maxProducts: -1, maxOrdersPerMonth: -1 },
  },
  team_10: {
    id: "team_10",
    name: "Team 10",
    price: 4000,
    features: ["team_management"],
    limits: { maxUsers: 10 },
  },
  team_unlimited: {
    id: "team_unlimited",
    name: "Team ∞",
    price: 8000,
    features: ["team_management"],
    limits: { maxUsers: -1 },
  },
  financiero: {
    id: "financiero",
    name: "Panel Financiero",
    price: 2000,
    features: ["financial_center"],
  },
  contabilidad: {
    id: "contabilidad",
    name: "Contabilidad",
    price: 2000,
    features: ["accounting"],
  },
  bom: {
    id: "bom",
    name: "Lista de Materiales",
    price: 2000,
    features: ["bill_of_materials"],
  },
  produccion: {
    id: "produccion",
    name: "Módulo de Producción",
    price: 2000,
    features: ["recipes"],
  },
  api: {
    id: "api",
    name: "API Access",
    price: 4000,
    features: ["api_access"],
  },
  reportes: {
    id: "reportes",
    name: "Reportes Avanzados",
    price: 2000,
    features: ["advanced_reports"],
  },
  listas_precios: {
    id: "listas_precios",
    name: "Múltiples Listas de Precios",
    price: 2000,
    features: [],
  },
  combos: {
    id: "combos",
    name: "Combos",
    price: 2000,
    features: ["combos"],
  },
  multi_location: {
    id: "multi_location",
    name: "Múltiples Lugares",
    price: 2000,
    features: ["multi_location"],
  },
  centros_costo: {
    id: "centros_costo",
    name: "Centros de Costo",
    price: 2000,
    features: ["cost_centers"],
  },
  conciliacion: {
    id: "conciliacion",
    name: "Conciliación Bancaria",
    price: 2000,
    // Reconciliation runs on the banking routes, so it brings banking with it.
    features: ["bank_reconciliation", "banking"],
  },
  whatsapp: {
    id: "whatsapp",
    name: "Asistente por WhatsApp",
    price: 2000,
    features: ["whatsapp"],
  },
  proveedores: {
    id: "proveedores",
    name: "Proveedores y Compras",
    price: 2000,
    features: ["supplier_account"],
  },
  presupuestos: {
    id: "presupuestos",
    name: "Presupuestos",
    price: 2000,
    features: ["quotes"],
  },
  bancos: {
    id: "bancos",
    name: "Bancos y Tesorería",
    price: 2000,
    features: ["banking"],
  },
};

const APP_BASE = {
  price: 8000,
  features: [
    "client_account",
    "cash_management",
  ],
  limits: {
    maxUsers: 1,
    maxProducts: 200,
    maxOrdersPerMonth: 500,
  },
};

/**
 * Derive enabled features from app base + active complements.
 * @param {string[]} complements - Array of complement IDs
 * @returns {string[]} Deduped feature list
 */
function deriveEnabledFeatures(complements = []) {
  const set = new Set(APP_BASE.features);
  for (const compId of complements) {
    const comp = COMPLEMENTS[compId];
    if (comp && comp.features) {
      for (const f of comp.features) set.add(f);
    }
  }
  return [...set];
}

/**
 * Derive limits from app base + active complements.
 * Later complements override earlier ones.
 * @param {string[]} complements - Array of complement IDs
 * @returns {Object} Merged limits
 */
function deriveLimits(complements = []) {
  const limits = { ...APP_BASE.limits };
  for (const compId of complements) {
    const comp = COMPLEMENTS[compId];
    if (comp && comp.limits) {
      Object.assign(limits, comp.limits);
    }
  }
  return limits;
}

/**
 * Compute total monthly price from app base + active complements.
 * @param {string[]} complements - Array of complement IDs
 * @returns {number} Total price in cents
 */
function computeTotalPrice(complements = []) {
  let total = APP_BASE.price;
  for (const compId of complements) {
    const comp = COMPLEMENTS[compId];
    if (comp && comp.price) {
      total += comp.price;
    }
  }
  return total;
}

// Features a tenant has, derived from the base and its complements. The stored
// enabledFeatures field is not used for access, so it cannot drift from the plan.
// Tenants created before the reduced base keep these features (set by scripts/grandfather-legacy-features.js).
const LEGACY_FEATURES = ["supplier_account", "quotes", "banking"];

const tenantFeatures = (tenant) => {
  const features = deriveEnabledFeatures(tenant?.complements || []);
  if (tenant?.legacyFeatures !== true) return features;
  return [...new Set([...features, ...LEGACY_FEATURES])];
};

// Effective limits: complement limits, with superadmin overrides on top (null = no override).
const tenantLimits = (tenant) => {
  const limits = { ...deriveLimits(tenant?.complements || []) };
  const overrides = tenant?.limitOverrides?.toObject?.() ?? tenant?.limitOverrides ?? {};
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== null && value !== undefined) limits[key] = value;
  }
  return limits;
};

module.exports = {
  COMPLEMENTS,
  APP_BASE,
  LEGACY_FEATURES,
  deriveEnabledFeatures,
  tenantFeatures,
  tenantLimits,
  deriveLimits,
  computeTotalPrice,
};
