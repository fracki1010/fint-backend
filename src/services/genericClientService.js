const Client = require("../models/client.model");

// The generic client every company has: sales to unnamed buyers, and the only client a sucursal may sell to.
const GENERIC_CLIENT_NAME = "Consumidor Final";
const GENERIC_CLIENT_PHONE = "0000000000";

const findGenericClient = (tenantId, session) =>
  Client.findOne({ tenant: tenantId, name: GENERIC_CLIENT_NAME, isActive: { $ne: false } }).session(session || null);

// Idempotent: returns the company's active "Consumidor Final", creating it when missing.
const ensureGenericClient = async (tenantId, { session } = {}) => {
  const existing = await findGenericClient(tenantId, session);
  if (existing) return existing;

  try {
    const created = new Client({
      tenant: tenantId,
      name: GENERIC_CLIENT_NAME,
      phone: GENERIC_CLIENT_PHONE,
      taxId: "",
      isActive: true,
      debt: 0,
    });
    await created.save({ session });
    return created;
  } catch (error) {
    // Concurrent creation (or a phone clash): if the client exists now, use it.
    if (error.code !== 11000) throw error;
    const raced = await findGenericClient(tenantId, session);
    if (raced) return raced;
    throw error;
  }
};

module.exports = { ensureGenericClient, GENERIC_CLIENT_NAME };
