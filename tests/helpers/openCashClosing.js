/**
 * @fileoverview Opens a cash register for a tenant. Sales are rejected while no register is open.
 */

const mongoose = require("mongoose");
const CashClosing = require("../../src/models/cashClosing.model");

async function openCashClosing(tenantId) {
  return CashClosing.create({
    tenant: tenantId,
    closingNumber: "TEST-OPEN",
    openedAt: new Date(),
    status: "open",
    openedBy: new mongoose.Types.ObjectId(),
  });
}

module.exports = { openCashClosing };
