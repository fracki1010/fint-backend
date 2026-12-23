const mongoose = require("mongoose");
const Order = require("../models/order.model");
const SalesReturn = require("../models/salesReturn.model");
const { Product } = require("../models/product.model");
const StockMovement = require("../models/stockMovement.model");
const IdempotencyKey = require("../models/idempotencyKey.model");
const ClientAccountEntry = require("../models/clientAccountEntry.model");
const CashMovement = require("../models/cashMovement.model");
const { findCentralDepositId, adjustLocationStock } = require("../services/stockLocationService");
const {
  buildReturnLines,
  returnTotal,
  splitReturn,
  commissionAfterReturn,
} = require("../services/salesReturnService");
const { HttpError, sendError, handleServerError } = require("../utils/http");

const IDEMPOTENCY_SCOPE = "order:return";
const DEFAULT_REFUND_METHOD = "efectivo";

const roundMoney = (value) => Math.round(value * 100) / 100;
const todayISO = () => new Date().toISOString().slice(0, 10);

const getIdempotencyKey = (req) => {
  const raw = req.headers?.["idempotency-key"];
  if (!raw || typeof raw !== "string") return null;
  return raw.trim() || null;
};

// A user tied to one place only sees sales of that place, same rule as the order list.
const isOutsideUserPlace = (req, order) =>
  Boolean(req.user?.location) && String(order.location) !== String(req.user.location);

// productId -> quantity already returned, summed over every earlier return of the sale.
const returnedQuantities = (returns) => {
  const map = new Map();
  for (const ret of returns) {
    for (const item of ret.items) {
      const key = String(item.productId);
      map.set(key, (map.get(key) || 0) + item.quantity);
    }
  }
  return map;
};

// Puts the returned units back into stock, both the product total and the place that sold them.
const returnStockForLines = async ({ order, lines, session, tenantId }) => {
  for (const line of lines) {
    const product = await Product.findOne({ _id: line.productId, tenant: tenantId }).session(session);
    if (!product) {
      throw new HttpError(409, "PRODUCT_NOT_FOUND", `No se encontró el producto ${line.product}`);
    }

    let qty = line.quantity;
    let presentationName;
    if (line.presentationId) {
      const presentation = product.presentations.id(line.presentationId);
      if (presentation) {
        qty = line.quantity * presentation.equivalentQty;
        presentationName = presentation.name;
      }
    }

    const stockBefore = product.stock;
    const stockAfter = stockBefore + qty;
    product.stock = stockAfter;
    await product.save({ session });

    const placeId = order.location || (await findCentralDepositId(tenantId));
    if (placeId) {
      await adjustLocationStock({ tenantId, locationId: placeId, productId: product._id, delta: qty, session });
    }

    await new StockMovement({
      tenant: tenantId,
      product: product._id,
      type: "ENTRADA",
      quantity: qty,
      stockBefore,
      stockAfter,
      reason: `Devolución de venta #${order._id}`,
      order: order._id,
      source: order.source || "Dashboard",
      presentationName,
    }).save({ session });
  }
};

// Registers a partial return of a delivered sale. Stock, client account, cash, commission and the
// order's returnedAmount change together or not at all.
exports.createSalesReturn = async (req, res) => {
  const session = await mongoose.startSession();
  let sessionClosed = false;
  const tenantId = req.user?.tenant;
  const actorUserId = req.user?._id;
  const orderId = req.params.id;
  const idempotencyKey = getIdempotencyKey(req);

  try {
    if (idempotencyKey) {
      const existingKey = await IdempotencyKey.findOne({
        tenant: tenantId,
        scope: IDEMPOTENCY_SCOPE,
        key: idempotencyKey,
      }).lean();

      if (existingKey) {
        const replay = await SalesReturn.findOne({ _id: existingKey.resourceId, tenant: tenantId }).lean();
        if (!replay || String(replay.order) !== String(orderId)) {
          return sendError(res, {
            status: 409,
            code: "IDEMPOTENCY_KEY_REUSED",
            message: "La clave de idempotencia ya fue usada para otra devolución",
          });
        }

        res.setHeader("Idempotent-Replayed", "true");
        return res.json(replay);
      }
    }

    session.startTransaction();

    const order = await Order.findOne({ _id: orderId, tenant: tenantId }).session(session);
    if (!order) throw new HttpError(404, "ORDER_NOT_FOUND", "Orden no encontrada");
    // Returns are per product and cannot split a combo yet; a combo sale is returned as a whole later.
    if (order.items.some((item) => item.comboId)) {
      throw new HttpError(409, "COMBO_RETURN_NOT_SUPPORTED", "Las ventas con combos no admiten devoluciones todavía.");
    }
    if (isOutsideUserPlace(req, order)) throw new HttpError(404, "ORDER_NOT_FOUND", "Orden no encontrada");
    if (order.salesStatus === "Cancelada") {
      throw new HttpError(409, "ORDER_CANCELLED", "Una venta cancelada no admite devoluciones");
    }
    if (order.deliveryStatus !== "Entregada") {
      throw new HttpError(409, "ORDER_NOT_DELIVERED", "Solo se pueden devolver productos de una venta entregada");
    }

    const previousReturns = await SalesReturn.find({ tenant: tenantId, order: order._id }).session(session).lean();
    const returnedBefore = returnedQuantities(previousReturns);

    const built = buildReturnLines(order, returnedBefore, req.body.items);
    if (built.error) throw new HttpError(400, "INVALID_RETURN", built.error);

    const amount = returnTotal(built.lines);
    const paidAmount = roundMoney((order.paymentSplits || []).reduce((sum, split) => sum + Number(split.amount || 0), 0));
    const { creditAmount, refundAmount } = splitReturn({
      orderTotal: order.totalAmount,
      returnedAmount: order.returnedAmount || 0,
      paidAmount,
      amount,
    });
    if (refundAmount > 0 && refundAmount < 1) {
      throw new HttpError(400, "INVALID_RETURN", "El reintegro en efectivo debe ser de al menos $1");
    }

    const refundMethod = req.body.refundMethod || DEFAULT_REFUND_METHOD;
    // The order keeps its original commission; only the net owed after earlier returns is scaled.
    const netBefore = roundMoney((order.commission || 0) - (order.commissionReturned || 0));
    const netAfter = commissionAfterReturn({ commission: netBefore, items: order.items }, returnedBefore, built.lines);
    const commissionAdjustment = roundMoney(netBefore - netAfter);

    const [salesReturn] = await SalesReturn.create([{
      tenant: tenantId,
      order: order._id,
      location: order.location || null,
      items: built.lines,
      totalAmount: amount,
      creditAmount,
      refundAmount,
      commissionAdjustment,
      refundMethod,
      notes: req.body.notes || "",
      createdBy: actorUserId || null,
    }], { session });

    if (order.stockApplied) {
      await returnStockForLines({ order, lines: built.lines, session, tenantId });
    }

    order.returnedAmount = roundMoney((order.returnedAmount || 0) + amount);
    order.commissionReturned = roundMoney((order.commissionReturned || 0) + commissionAdjustment);
    await order.save({ session });

    if (creditAmount > 0 && order.client) {
      await ClientAccountEntry.create([{
        tenant: tenantId,
        client: order.client,
        date: todayISO(),
        type: "CREDIT_NOTE",
        amount: creditAmount,
        sign: -1,
        order: order._id,
        notes: "Devolución de productos",
        createdBy: actorUserId || null,
      }], { session });
    }

    if (refundAmount > 0) {
      await CashMovement.create([{
        tenant: tenantId,
        date: todayISO(),
        type: "expense",
        category: "devolucion_venta",
        amount: refundAmount,
        description: `Devolución de venta #${order.orderNumber || order._id} (${refundMethod})`,
        createdBy: actorUserId || null,
      }], { session });
    }

    if (idempotencyKey) {
      await IdempotencyKey.create([{
        tenant: tenantId,
        scope: IDEMPOTENCY_SCOPE,
        key: idempotencyKey,
        resourceType: "salesReturn",
        resourceId: salesReturn._id,
      }], { session });
    }

    await session.commitTransaction();
    session.endSession();
    sessionClosed = true;

    return res.status(201).json(salesReturn);
  } catch (error) {
    if (!sessionClosed) {
      await session.abortTransaction().catch(() => {});
      session.endSession();
    }
    if (error instanceof HttpError) {
      return sendError(res, { status: error.status, code: error.code, message: error.message });
    }
    return handleServerError(res, error, "Error al registrar la devolución");
  }
};

exports.listSalesReturns = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const order = await Order.findOne({ _id: req.params.id, tenant: tenantId }).select("location").lean();
    if (!order || isOutsideUserPlace(req, order)) {
      return sendError(res, { status: 404, code: "ORDER_NOT_FOUND", message: "Orden no encontrada" });
    }

    const returns = await SalesReturn.find({ tenant: tenantId, order: order._id })
      .sort({ createdAt: -1 })
      .lean();
    return res.json(returns);
  } catch (error) {
    return handleServerError(res, error, "Error al obtener devoluciones");
  }
};
