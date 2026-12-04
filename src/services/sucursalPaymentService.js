const { HttpError } = require("../utils/http");

const toCents = (value) => Math.round((Number(value) || 0) * 100) / 100;

// A sucursal sale can record its payment at once. The total comes from our catalog, so the
// payment is checked against it: it must be complete or absent (sucursal sales never touch a client account).
function resolveSucursalPayment({ totalAmount, paymentMethod, paymentSplits }) {
  const splits = Array.isArray(paymentSplits) ? paymentSplits : [];

  for (const split of splits) {
    const amount = Number(split?.amount);
    if (!split?.method || !Number.isFinite(amount) || amount <= 0) {
      throw new HttpError(400, "INVALID_PAYMENT_SPLIT", "Cada pago necesita un método y un monto mayor a 0.");
    }
  }

  const paid = toCents(splits.reduce((sum, split) => sum + Number(split.amount), 0));
  const total = toCents(totalAmount);

  if (paid > total + 0.005) {
    throw new HttpError(400, "PAYMENT_EXCEEDS_TOTAL", "El pago supera el total de la venta.");
  }
  if (paid > 0 && paid < total - 0.005) {
    throw new HttpError(400, "PAYMENT_INCOMPLETE", "Un pago de sucursal debe cubrir el total de la venta.");
  }

  return {
    paymentStatus: paid > 0 ? "Pagado" : "Pendiente",
    paymentMethod: String(paymentMethod || splits[0]?.method || "").trim(),
    paymentSplits: splits.map((split) => ({ method: String(split.method).trim(), amount: toCents(split.amount) })),
  };
}

module.exports = { resolveSucursalPayment };
