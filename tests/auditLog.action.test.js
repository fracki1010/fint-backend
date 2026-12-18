const AuditLog = require("../src/models/auditLog.model");

// Actions are built as METHOD_resource from the URL (see auditMiddleware.js).
const mounts = [
  "locations", "cash-closing", "cash-movements", "audit-logs", "banking",
  "bill-of-materials", "cost-centers", "inventory-snapshots", "quotes",
];
const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"];

function actionError(action) {
  const doc = new AuditLog({ action });
  const err = doc.validateSync();
  return err?.errors?.action;
}

describe("audit log action enum (KAN-16)", () => {
  it("accepts GET_LOCATIONS and GET_CASH_CLOSING", () => {
    expect(actionError("GET_LOCATIONS")).toBeUndefined();
    expect(actionError("GET_CASH_CLOSING")).toBeUndefined();
  });

  it("accepts every mounted resource with every method", () => {
    for (const resource of mounts) {
      for (const method of methods) {
        const action = `${method}_${resource.replace(/-/g, "_").toUpperCase()}`;
        expect(actionError(action), action).toBeUndefined();
      }
    }
  });
});
