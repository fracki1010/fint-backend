// Pure rules for partial sales returns. No database access here: the controller loads and writes.
const roundMoney = (value) => Math.round(value * 100) / 100;

// Margin of a line, floored at zero, same rule as commissionService.
const lineMargin = (item, quantity) =>
  Math.max(0, (Number(item.price) - Number(item.unitCostAtSale || 0)) * Number(quantity));

// Validates the requested lines against the order and the quantities already returned.
// returnedByProduct: Map productId -> quantity already returned.
const buildReturnLines = (order, returnedByProduct, requested) => {
  if (!Array.isArray(requested) || requested.length === 0) {
    return { error: "Debés indicar al menos un producto a devolver." };
  }

  const seen = new Set();
  const lines = [];
  for (const req of requested) {
    const productId = String(req?.productId ?? "");
    const quantity = Number(req?.quantity);
    if (!Number.isInteger(quantity) || quantity < 1) {
      return { error: "La cantidad a devolver debe ser un entero mayor a cero." };
    }
    if (seen.has(productId)) return { error: "Un producto no puede aparecer dos veces en la devolución." };
    seen.add(productId);

    const item = (order.items || []).find((line) => String(line.productId) === productId);
    if (!item) return { error: "Un producto de la devolución no pertenece a la venta." };

    const alreadyReturned = returnedByProduct.get(productId) || 0;
    const available = Number(item.quantity) - alreadyReturned;
    if (quantity > available) {
      return { error: `Solo quedan ${available} unidades disponibles para devolver de ${item.product}.` };
    }

    lines.push({
      product: item.product,
      productId: item.productId,
      presentationId: item.presentationId ?? null,
      quantity,
      price: Number(item.price),
      unitCostAtSale: Number(item.unitCostAtSale || 0),
    });
  }

  return { lines };
};

// Value of the returned lines at sale price.
const returnTotal = (lines) => roundMoney(lines.reduce((sum, line) => sum + line.price * line.quantity, 0));

// Splits the returned value between debt reduction (credit) and cash back to the client (refund).
// The client's open debt is what the sale still owes after earlier returns and payments.
const splitReturn = ({ orderTotal, returnedAmount, paidAmount, amount }) => {
  const debt = Math.max(0, roundMoney(orderTotal - returnedAmount - paidAmount));
  const creditAmount = roundMoney(Math.min(amount, debt));
  const refundAmount = roundMoney(amount - creditAmount);
  return { creditAmount, refundAmount };
};

// Margin still sold once the given returned quantities (productId -> qty) are taken out.
const remainingMargin = (order, returnedByProduct) =>
  (order.items || []).reduce((sum, item) => {
    const returned = returnedByProduct.get(String(item.productId)) || 0;
    return sum + lineMargin(item, Number(item.quantity) - returned);
  }, 0);

// Commission after a new return. The stored commission is scaled by the share of margin that
// remains after this return, relative to the margin that remained before it, so earlier returns
// are not applied twice. Per-product rates are not stored on the order, so the share is taken over
// the margin as a whole.
// shortcut: uniform rate across lines, per-product overrides are not re-applied, upgrade by snapshotting rates on the order.
const commissionAfterReturn = (order, previousReturned, newLines) => {
  const current = Number(order.commission) || 0;
  const before = remainingMargin(order, previousReturned);
  if (before <= 0) return roundMoney(current);

  const after = new Map(previousReturned);
  for (const line of newLines) {
    const key = String(line.productId);
    after.set(key, (after.get(key) || 0) + line.quantity);
  }
  const share = Math.max(0, remainingMargin(order, after)) / before;
  return roundMoney(current * share);
};

module.exports = {
  buildReturnLines,
  returnTotal,
  splitReturn,
  commissionAfterReturn,
};
