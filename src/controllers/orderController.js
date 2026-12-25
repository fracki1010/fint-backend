const mongoose = require("mongoose");
const Order = require("../models/order.model");
const { Product } = require("../models/product.model");
const Client = require("../models/client.model");
const Setting = require("../models/setting.model");
const StockMovement = require("../models/stockMovement.model");
const IdempotencyKey = require("../models/idempotencyKey.model");
const ClientAccountEntry = require("../models/clientAccountEntry.model");
const { checkCreditLimit } = require("../services/accountService");
const {
  createAndDispatchNotification,
} = require("../services/notificationService");
const voucherService = require("../services/voucherService");
const cashClosingService = require("../services/cashClosingService");
const { createHash } = require("crypto");
const { HttpError, sendError, handleServerError } = require("../utils/http");
const { findUncoveredItem, expandItemsForStock } = require("../utils/stockDemand");
const Combo = require("../models/combo.model");
const { assertCanBeInvoiced } = require("../utils/clientFiscal");
const { GENERIC_CLIENT_NAME } = require("../services/genericClientService");
const Location = require("../models/location.model");
const { findCentralDepositId, adjustLocationStock } = require("../services/stockLocationService");
const { sellerCommission, toProductRates } = require("../services/commissionService");
const { resolveSucursalPayment } = require("../services/sucursalPaymentService");
const User = require("../models/user.model");
const CashMovement = require("../models/cashMovement.model");
const { splitReturn } = require("../services/salesReturnService");

// Valid price tier values
const VALID_PRICE_TIERS = ["retail", "wholesale", "distributor"];

/**
 * Resolves the appropriate price for a product based on the client's price list tier.
 * Price resolution priority: tier price → retail tier → legacy price → 0
 *
 * @param {Object} product - The product document with priceTiers
 * @param {String} clientPriceList - The client's price list tier (retail/wholesale/distributor)
 * @returns {Number} The resolved price
 */
const resolveProductPrice = (product, clientPriceList = "retail") => {
  if (!product) return 0;

  // Validate the price tier, fallback to retail if invalid
  const tier = VALID_PRICE_TIERS.includes(clientPriceList) ? clientPriceList : "retail";

  // Try to get the tier-specific price
  const tierPrice = product.priceTiers?.[tier];
  if (tierPrice !== null && tierPrice !== undefined && !Number.isNaN(tierPrice)) {
    return Number(tierPrice);
  }

  // Fallback to retail tier price
  const retailPrice = product.priceTiers?.retail;
  if (retailPrice !== null && retailPrice !== undefined && !Number.isNaN(retailPrice)) {
    return Number(retailPrice);
  }

  // Fallback to legacy price field
  if (product.price !== null && product.price !== undefined && !Number.isNaN(product.price)) {
    return Number(product.price);
  }

  // Final fallback
  return 0;
};

/**
 * Gets the client's price list tier. Returns 'retail' as default if client not found
 * or has no priceList assigned.
 *
 * @param {String} clientId - The client ObjectId
 * @param {mongoose.ClientSession} session - Mongoose session for transaction
 * @returns {Promise<String>} The price list tier
 */
const getClientPriceList = async (clientId, session) => {
  if (!clientId) return "retail";

  try {
    const client = await Client.findById(clientId).select("priceList").session(session).lean();
    return client?.priceList || "retail";
  } catch (error) {
    // Log but don't fail - return default
    console.warn("Failed to get client price list, using default", { clientId, error: error.message });
    return "retail";
  }
};

const todayISO = () => new Date().toISOString().slice(0, 10);

const REVERSAL_TYPE = { CHARGE: "CREDIT_NOTE", PAYMENT: "DEBIT_NOTE", CREDIT_NOTE: "CHARGE", DEBIT_NOTE: "PAYMENT" };
const REVERSAL_SIGN = { CHARGE: -1, PAYMENT: 1, CREDIT_NOTE: 1, DEBIT_NOTE: -1 };

const createAccountCharge = async ({ tenantId, clientId, orderId, amount, actorUserId, session }) => {
  if (!clientId || !amount) return;

  // Calculate due date: created date + 30 days
  const today = new Date();
  const dueDate = new Date(today);
  dueDate.setDate(dueDate.getDate() + 30);

  await ClientAccountEntry.create([{
    tenant: tenantId,
    client: clientId,
    date: todayISO(),
    type: "CHARGE",
    amount,
    sign: 1,
    order: orderId,
    notes: "Cargo automático por venta",
    createdBy: actorUserId || null,
    dueDate,
    remainingAmount: amount,
    status: "pending",
  }], { session });
};

const createAccountPayment = async ({ tenantId, clientId, orderId, amount, paymentMethod, actorUserId, session }) => {
  if (!clientId || !amount) return;
  const existing = await ClientAccountEntry.findOne({ tenant: tenantId, order: orderId, type: "PAYMENT" }).session(session);
  if (existing) return;
  await ClientAccountEntry.create([{
    tenant: tenantId,
    client: clientId,
    date: todayISO(),
    type: "PAYMENT",
    amount,
    sign: -1,
    paymentMethod: paymentMethod || "",
    order: orderId,
    notes: "Cobro automático por venta pagada",
    createdBy: actorUserId || null,
  }], { session });
};

const reverseOrderAccountEntries = async ({ tenantId, orderId, actorUserId, session }) => {
  const entries = await ClientAccountEntry.find({ tenant: tenantId, order: orderId }).session(session);
  if (!entries.length) return;
  const reversals = entries.map((e) => ({
    tenant: tenantId,
    client: e.client,
    date: todayISO(),
    type: REVERSAL_TYPE[e.type] || "CREDIT_NOTE",
    amount: e.amount,
    sign: REVERSAL_SIGN[e.type] ?? -1,
    order: orderId,
    notes: `Reversión automática por cancelación`,
    createdBy: actorUserId || null,
  }));
  await ClientAccountEntry.create(reversals, { session, ordered: true });
};

const deriveLegacyStatus = ({
  salesStatus,
  paymentStatus,
  deliveryStatus,
}) => {
  if (salesStatus === "Cancelada") return "Cancelada";
  if (deliveryStatus === "Entregada") return "Entregado";
  if (paymentStatus === "Pagado") return "Pagado";
  if (salesStatus === "Confirmada") return "Confirmada";
  return "Pendiente";
};

const buildStatePatch = (payload, currentOrder) => {
  const nextSalesStatus = payload.salesStatus || currentOrder?.salesStatus || "Pendiente";
  const nextPaymentStatus =
    payload.paymentStatus || currentOrder?.paymentStatus || "Pendiente";
  const nextDeliveryStatus =
    payload.deliveryStatus || currentOrder?.deliveryStatus || "Pendiente";

  const patch = {
    salesStatus: nextSalesStatus,
    paymentStatus: nextPaymentStatus,
    deliveryStatus: nextDeliveryStatus,
    status: deriveLegacyStatus({
      salesStatus: nextSalesStatus,
      paymentStatus: nextPaymentStatus,
      deliveryStatus: nextDeliveryStatus,
    }),
  };

  if (payload.notes !== undefined) patch.notes = payload.notes;

  if (
    nextSalesStatus === "Confirmada" &&
    !currentOrder?.confirmedAt &&
    !payload.confirmedAt
  ) {
    patch.confirmedAt = new Date();
  }

  if (
    nextPaymentStatus === "Pagado" &&
    !currentOrder?.paidAt &&
    !payload.paidAt
  ) {
    patch.paidAt = new Date();
  }

  if (
    nextDeliveryStatus === "Entregada" &&
    !currentOrder?.deliveredAt &&
    !payload.deliveredAt
  ) {
    patch.deliveredAt = new Date();
  }

  if (
    nextSalesStatus === "Cancelada" &&
    !currentOrder?.cancelledAt &&
    !payload.cancelledAt
  ) {
    patch.cancelledAt = new Date();
  }

  return patch;
};

// Sucursal sales are priced by the server at our catalog price (the retail price, or the presentation's).
const catalogPriceFor = (product, presentationId) => {
  if (!presentationId) return resolveProductPrice(product, "retail");
  const presentation = product.presentations?.id(presentationId);
  if (!presentation) {
    throw new HttpError(400, "PRESENTATION_NOT_FOUND", "La presentación no pertenece al producto.");
  }
  return Number(presentation.price) || 0;
};

// A combo sells as one line. Its components and their costs are snapshotted so later edits to the
// combo or to product costs do not change this sale.
const resolveComboItem = async (rawItem, tenantId, session, catalogPriceOnly) => {
  const combo = await Combo.findOne({ _id: rawItem.comboId, tenant: tenantId, isActive: true })
    .session(session)
    .lean();
  if (!combo) throw new HttpError(404, "COMBO_NOT_FOUND", "Combo no encontrado.");

  const products = await Product.find({
    _id: { $in: combo.components.map((c) => c.productId) },
    tenant: tenantId,
  })
    .select("name costPrice presentations")
    .session(session)
    .lean();
  const productsById = new Map(products.map((p) => [String(p._id), p]));

  const components = combo.components.map((c) => {
    const product = productsById.get(String(c.productId));
    if (!product) {
      throw new HttpError(409, "PRODUCT_NOT_FOUND", "Un producto del combo ya no existe.");
    }
    if (!c.presentationId) {
      return { productId: c.productId, name: product.name, quantity: c.quantity, unitCost: Number(product.costPrice) || 0 };
    }
    const presentation = (product.presentations || []).find(
      (p) => String(p._id) === String(c.presentationId),
    );
    if (!presentation) {
      throw new HttpError(409, "PRESENTATION_NOT_FOUND", "La presentación de un producto del combo ya no existe.");
    }
    return {
      productId: c.productId,
      presentationId: c.presentationId,
      name: product.name,
      quantity: c.quantity,
      unitCost: Number(presentation.cost) || 0,
    };
  });

  const hasRequestedPrice = rawItem.price !== undefined && rawItem.price !== null && rawItem.price !== "";
  return {
    comboId: combo._id,
    product: combo.name,
    quantity: Number(rawItem.quantity) || 0,
    price: catalogPriceOnly || !hasRequestedPrice ? combo.price : Number(rawItem.price) || 0,
    unitCostAtSale: components.reduce((sum, c) => sum + c.unitCost * c.quantity, 0),
    presentationId: null,
    components: components.map(({ unitCost, ...component }) => component),
  };
};

const resolveOrderItemsWithCostSnapshot = async (
  items,
  tenantId,
  session,
  clientPriceList = "retail",
  { catalogPriceOnly = false } = {},
) => {
  const normalizedItems = [];

  for (const rawItem of items || []) {
    if (rawItem.comboId) {
      normalizedItems.push(await resolveComboItem(rawItem, tenantId, session, catalogPriceOnly));
      continue;
    }

    const normalized = {
      product: rawItem.product,
      quantity: Number(rawItem.quantity) || 0,
      price: catalogPriceOnly ? 0 : Number(rawItem.price) || 0,
      unitCostAtSale: 0,
      presentationId: rawItem.presentationId || null,
    };

    let matchedProduct = null;

    if (rawItem.productId) {
      matchedProduct = await Product.findOne({
        _id: rawItem.productId,
        tenant: tenantId,
      })
        .select("_id name costPrice price priceTiers presentations")
        .session(session);
    }

    if (!matchedProduct && rawItem.product) {
      matchedProduct = await Product.findOne({
        name: rawItem.product,
        tenant: tenantId,
      })
        .select("_id name costPrice price priceTiers presentations")
        .session(session);
    }

    if (matchedProduct) {
      normalized.productId = matchedProduct._id;
      normalized.product = matchedProduct.name;
      normalized.unitCostAtSale = Number(matchedProduct.costPrice) || 0;

      // Apply price tier resolution if no explicit price provided in request
      if (catalogPriceOnly) {
        normalized.price = catalogPriceFor(matchedProduct, rawItem.presentationId);
        if (normalized.price <= 0) {
          throw new HttpError(400, "PRICE_NOT_SET", `"${matchedProduct.name}" no tiene precio de venta.`);
        }
      } else if (!rawItem.price && rawItem.price !== 0) {
        normalized.price = resolveProductPrice(matchedProduct, clientPriceList);
      }
    } else {
      if (catalogPriceOnly) {
        throw new HttpError(404, "PRODUCT_NOT_FOUND", "Producto no encontrado.");
      }
      if (rawItem.productId) normalized.productId = rawItem.productId;
    }

    normalizedItems.push(normalized);
  }

  return normalizedItems;
};

// Moves the place-level stock of the order's place, or of the central deposit when the sale has no place.
// Runs in the same transaction as the tenant total. Tenants without deposits skip it.
const moveOrderPlaceStock = async (order, tenantId, session, productId, delta) => {
  const placeId = order.location || (await findCentralDepositId(tenantId));
  if (!placeId) return;
  try {
    await adjustLocationStock({ tenantId, locationId: placeId, productId, delta, session });
  } catch (error) {
    if (error.code === "INSUFFICIENT_LOCATION_STOCK") {
      throw new HttpError(409, "INSUFFICIENT_STOCK", "Stock insuficiente en el lugar de venta");
    }
    throw error;
  }
};

const applyStockForOrder = async (order, session, reasonPrefix, source, tenantId) => {
  for (const item of expandItemsForStock(order.items)) {
    let product = null;

    if (item.productId) {
      product = await Product.findOne({
        _id: item.productId,
        tenant: tenantId,
        isActive: { $ne: false },
      }).session(session);
    }

    if (!product) {
      product = await Product.findOne({
        name: item.product,
        tenant: tenantId,
        isActive: { $ne: false },
      }).session(session);
    }

    // Skipping here would save a sale that never takes its stock, so the whole sale is rejected.
    if (!product) {
      throw new HttpError(
        409,
        "PRODUCT_NOT_FOUND",
        `No se encontró el producto para descontar stock: ${item.product}`,
      );
    }

    let qtyToDeduct = item.quantity;
    let presentationName;

    if (item.presentationId) {
      const presentation = product.presentations.id(item.presentationId);
      if (presentation) {
        qtyToDeduct = item.quantity * presentation.equivalentQty;
        presentationName = presentation.name;
      }
    }

    const stockBefore = product.stock;
    const stockAfter = stockBefore - qtyToDeduct;

    if (stockAfter < 0) {
      throw new HttpError(
        409,
        "INSUFFICIENT_STOCK",
        `Stock insuficiente para ${product.name}`,
      );
    }

    product.stock = stockAfter;
    await product.save({ session });
    await moveOrderPlaceStock(order, tenantId, session, product._id, -qtyToDeduct);

    await new StockMovement({
      tenant: tenantId,
      product: product._id,
      type: "SALIDA",
      quantity: qtyToDeduct,
      stockBefore,
      stockAfter,
      reason: `${reasonPrefix} #${order._id}`,
      order: order._id,
      source,
      presentationName,
    }).save({ session });
  }
};

const revertStockForOrder = async (order, session, source, tenantId) => {
  for (const item of expandItemsForStock(order.items)) {
    let product = null;

    if (item.productId) {
      product = await Product.findOne({
        _id: item.productId,
        tenant: tenantId,
        isActive: { $ne: false },
      }).session(session);
    }

    if (!product) {
      product = await Product.findOne({
        name: item.product,
        tenant: tenantId,
        isActive: { $ne: false },
      }).session(session);
    }

    if (!product) continue;

    let qtyToRevert = item.quantity;
    let presentationName;

    if (item.presentationId) {
      const presentation = product.presentations.id(item.presentationId);
      if (presentation) {
        qtyToRevert = item.quantity * presentation.equivalentQty;
        presentationName = presentation.name;
      }
    }

    const stockBefore = product.stock;
    const stockAfter = stockBefore + qtyToRevert;

    product.stock = stockAfter;
    await product.save({ session });
    await moveOrderPlaceStock(order, tenantId, session, product._id, qtyToRevert);

    await new StockMovement({
      tenant: tenantId,
      product: product._id,
      type: "ENTRADA",
      quantity: qtyToRevert,
      stockBefore,
      stockAfter,
      reason: `Reversion por cancelacion #${order._id}`,
      order: order._id,
      source,
      presentationName,
    }).save({ session });
  }
};

const populateOrderWithMovements = async (orderId, tenantId) => {
  const order = await Order.findOne({ _id: orderId, tenant: tenantId }).populate("client").populate("seller", "fullName");
  const movements = await StockMovement.find({ order: orderId, tenant: tenantId })
    .populate("product", "name sku")
    .sort({ createdAt: -1 });

  return { order, movements };
};

const getOrderSettings = async (tenantId) => {
  const settings = await Setting.findOne({ tenant: tenantId });

  return {
    tenantId: tenantId || null,
    settingsId: settings?._id || null,
    orderPrefix: settings?.orderPrefix || "VTA",
    stockDeductionMoment: settings?.stockDeductionMoment || "delivery",
    allowDeliveryWithoutPayment: settings?.allowDeliveryWithoutPayment || false,
  };
};

const IDEMPOTENCY_SCOPES = {
  CREATE: "order:create",
  UPDATE: "order:update",
  DELETE: "order:delete",
  RETURN: "order:return",
};

const getIdempotencyKey = (req) => {
  const raw = req.headers?.["idempotency-key"];
  if (!raw || typeof raw !== "string") return null;
  const key = raw.trim();
  return key ? key : null;
};

const stableStringify = (value) => {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
};

const requestFingerprint = (body) => createHash("sha256").update(stableStringify(body || {})).digest("hex");

const sendKeyReused = (res) =>
  sendError(res, {
    status: 409,
    code: "IDEMPOTENCY_KEY_REUSED",
    message: "La clave de idempotencia ya fue usada con otra venta",
  });

const getReplayPayload = async ({ tenantId, resourceId }) => {
  if (!resourceId) return null;
  const payload = await populateOrderWithMovements(resourceId, tenantId);
  return payload.order || null;
};

const reserveOrderNumber = async (settingsSnapshot, session) => {
  const prefix = settingsSnapshot.orderPrefix || "VTA";
  const filter = settingsSnapshot.settingsId
    ? { _id: settingsSnapshot.settingsId }
    : { tenant: settingsSnapshot.tenantId };

  const settings = await Setting.findOneAndUpdate(
    filter,
    {
      $setOnInsert: {
        orderPrefix: prefix,
        tenant: settingsSnapshot.tenantId,
      },
      $inc: { orderSequence: 1 },
    },
    {
      returnDocument: "after",
      upsert: true,
      session,
    },
  );

  return `${settings.orderPrefix}-${String(settings.orderSequence).padStart(6, "0")}`;
};

// Sucursal sees its own sales but never their amounts, costs or the client's balance.
// Admin and other roles get the document untouched.
const orderForRequester = (req, order) => {
  if (!order || req.user?.role !== "sucursal") return order;

  const plain = order.toObject ? order.toObject() : { ...order };
  const { totalAmount, notes, commission, commissionPercent, ...rest } = plain;
  const client = rest.client && typeof rest.client === "object"
    ? (({ debt, creditLimit, ...safe }) => safe)(rest.client)
    : rest.client;

  return {
    ...rest,
    client,
    items: (rest.items || []).map(({ price, unitCostAtSale, ...item }) => item),
    paymentSplits: (rest.paymentSplits || []).map(({ amount, ...split }) => split),
  };
};

const movementForRequester = (req, movement) => {
  if (req.user?.role !== "sucursal") return movement;
  const plain = movement.toObject ? movement.toObject() : { ...movement };
  const { presentationUnitCost, ...safe } = plain;
  return safe;
};

// Obtener todas las órdenes
exports.getOrders = async (req, res) => {
  try {
    const userFilter = { tenant: req.user?.tenant };
    if (req.user?.location) userFilter.location = req.user.location;
    // Admin can narrow the list to one place (?location=<id>); sucursal is already scoped above.
    const placeId = req.query.location;
    if (!req.user?.location && placeId && mongoose.isValidObjectId(placeId)) userFilter.location = placeId;
    // Optional seller narrowing (?seller=<team member id>). Tenant and place scope above still apply.
    const sellerId = req.query.seller;
    if (sellerId && mongoose.isValidObjectId(sellerId)) userFilter.seller = sellerId;
    const hasPagination =
      req.query.page !== undefined || req.query.limit !== undefined;

    if (!hasPagination) {
      const orders = await Order.find(userFilter)
        .populate("client").populate("seller", "fullName")
        .sort({ createdAt: -1 });
      return res.json(orders.map((o) => orderForRequester(req, o)));
    }

    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
    const skip = (page - 1) * limit;

    const [orders, total] = await Promise.all([
      Order.find(userFilter)
        .populate("client").populate("seller", "fullName")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Order.countDocuments(userFilter),
    ]);

    const totalPages = Math.ceil(total / limit) || 1;

    return res.json({
      orders: orders.map((o) => orderForRequester(req, o)),
      totalPages,
      currentPage: page,
      total,
      hasNextPage: page < totalPages,
    });
  } catch (error) {
    return handleServerError(res, error, "Error al obtener órdenes");
  }
};

// Obtener una orden por ID
exports.getOrderById = async (req, res) => {
  try {
    const { order, movements } = await populateOrderWithMovements(
      req.params.id,
      req.user?.tenant,
    );

    const outsideSucursal =
      req.user?.location && String(order?.location) !== String(req.user.location);
    if (!order || outsideSucursal) {
      return sendError(res, {
        status: 404,
        code: "ORDER_NOT_FOUND",
        message: "Orden no encontrada",
      });
    }

    res.json({
      order: orderForRequester(req, order),
      movements: movements.map((m) => movementForRequester(req, m)),
    });
  } catch (error) {
    return handleServerError(res, error, "Error al obtener la orden");
  }
};

// Crear una nueva orden
// Orders that have not taken stock yet still promise it to the client, so a new
// order must fit in what is left after them. Without this, a deduction on delivery
// only fails at delivery time, long after the sale was accepted.
const assertStockCoversPendingOrders = async (order, session, tenantId) => {
  const pendingOrders = await Order.find({
    tenant: tenantId,
    stockApplied: { $ne: true },
    salesStatus: { $ne: "Cancelada" },
    deliveryStatus: { $ne: "Entregada" },
  })
    .select("items")
    .session(session)
    .lean();

  const productIds = new Set();
  for (const o of [order, ...pendingOrders]) {
    for (const item of expandItemsForStock(o.items)) {
      if (item.productId) productIds.add(String(item.productId));
    }
  }
  if (productIds.size === 0) return;

  const products = await Product.find({ _id: { $in: [...productIds] }, tenant: tenantId })
    .session(session)
    .lean();
  const productsById = new Map(products.map((p) => [String(p._id), p]));

  const uncovered = findUncoveredItem({ requestedOrder: order, pendingOrders, productsById });
  if (uncovered) {
    throw new HttpError(
      409,
      "INSUFFICIENT_STOCK",
      `Stock insuficiente para ${uncovered.product.name}: disponible ${uncovered.available}, pedido ${uncovered.requested}`,
    );
  }
};

exports.createOrder = async (req, res) => {
  const session = await mongoose.startSession();
  let sessionClosed = false;
  const tenantId = req.user?.tenant;
  const actorUserId = req.user?._id;
  const isSucursalSale = req.user?.role === "sucursal";
  const idempotencyKey = getIdempotencyKey(req);

  try {
    if (idempotencyKey) {
      const existingKey = await IdempotencyKey.findOne({
        tenant: tenantId,
        scope: IDEMPOTENCY_SCOPES.CREATE,
        key: idempotencyKey,
      }).lean();

      if (existingKey) {
        if (existingKey.requestHash && existingKey.requestHash !== requestFingerprint(req.body)) {
          return sendKeyReused(res);
        }
        const replayOrder = await getReplayPayload({
          tenantId,
          resourceId: existingKey.resourceId,
        });
        if (replayOrder) {
          res.setHeader("Idempotent-Replayed", "true");
          return res.status(200).json(orderForRequester(req, replayOrder));
        }
      }
    }

    // A sale is only recorded while the cash register is open, so every sale lands in a closing.
    if (req.body.status !== "Cancelada" && !(await cashClosingService.getOpenClosing(tenantId))) {
      throw new HttpError(409, "CASH_CLOSED", "Abrí la caja antes de vender.");
    }

    session.startTransaction();

    const {
      client,
      items,
      totalAmount: requestedTotal,
      status,
      imageUrl,
      source,
      notes,
      salesStatus,
      paymentStatus,
      deliveryStatus,
      paymentMethod,
      paymentSplits,
      costCenter,
      location: requestedLocation,
      seller: requestedSeller,
    } = req.body;
    const orderSettings = await getOrderSettings(tenantId);

    // Sucursal sales are confirmed at once: the stock they sell leaves the place right away.
    const nextSalesStatus = isSucursalSale
      ? "Confirmada"
      : salesStatus || (status === "Cancelada" ? "Cancelada" : "Pendiente");
    // Sucursal payment is resolved below, once the server has the total. Admin keeps its own status.
    let nextPaymentStatus = isSucursalSale
      ? "Pendiente"
      : paymentStatus || (status === "Pagado" ? "Pagado" : "Pendiente");
    const nextDeliveryStatus =
      deliveryStatus || (status === "Entregado" ? "Entregada" : "Pendiente");

    // Sucursal users sell only to the generic "Consumidor Final" client.
    if (req.user?.role === "sucursal") {
      const genericClient = await Client.findOne({
        tenant: tenantId,
        name: "Consumidor Final",
        isActive: { $ne: false },
      })
        .select("_id")
        .lean();
      if (!genericClient || String(client) !== String(genericClient._id)) {
        throw new HttpError(
          403,
          "SUCURSAL_CONSUMIDOR_FINAL_ONLY",
          "Las ventas de sucursal son solo a Consumidor Final.",
        );
      }
    }

    // Consumidor Final is never invoiced: it gets a receipt or nothing, so its invoice request is dropped.
    // Any other sale that asks for an invoice needs the client's CUIT/DNI and IVA condition, checked before stock moves.
    const requestedVouchers = !isSucursalSale && Array.isArray(req.body.vouchersToGenerate) ? req.body.vouchersToGenerate : [];
    let vouchersForSale = requestedVouchers;
    if (requestedVouchers.includes("invoice") && mongoose.isValidObjectId(client)) {
      const buyer = await Client.findOne({ _id: client, tenant: tenantId }).session(session).lean();
      if (buyer?.name === GENERIC_CLIENT_NAME) {
        vouchersForSale = requestedVouchers.filter((type) => type !== "invoice");
      } else {
        assertCanBeInvoiced(buyer);
      }
    }

    // Get client's price list tier for price resolution
    const clientPriceList = await getClientPriceList(client, session);

    const normalizedItems = await resolveOrderItemsWithCostSnapshot(
      items,
      tenantId,
      session,
      clientPriceList,
      { catalogPriceOnly: isSucursalSale },
    );
    // Sucursal: the amount comes from our catalog prices, never from what the request says.
    const totalAmount = isSucursalSale
      ? normalizedItems.reduce((sum, item) => sum + item.price * item.quantity, 0)
      : requestedTotal;

    // Sucursal may record its payment now, as long as it covers the whole server-computed total.
    const sucursalPayment = isSucursalSale
      ? resolveSucursalPayment({ totalAmount, paymentMethod, paymentSplits })
      : null;
    if (sucursalPayment) nextPaymentStatus = sucursalPayment.paymentStatus;


    // A user tied to a place sells from it. An admin picks the place per sale: "" is the central deposit,
    // an id is that place, and omitting it keeps the admin's own place (or the central deposit).
    let saleLocationId = req.user?.location || null;
    if (req.user?.role === "admin" && requestedLocation !== undefined) {
      if (requestedLocation === "") {
        saleLocationId = null;
      } else {
        const place = await Location.findOne({ _id: requestedLocation, tenant: tenantId, isActive: true })
          .session(session)
          .lean();
        if (!place) throw new HttpError(400, "LOCATION_NOT_FOUND", "El lugar de venta no existe.");
        saleLocationId = place._id;
      }
    }

    // An admin can record the sale under a member of the place it is made from.
    let sellerId = actorUserId || null;
    if (req.user?.role === "admin" && requestedSeller) {
      const member = await User.findOne({ _id: requestedSeller, tenant: tenantId, isActive: true })
        .select("location")
        .session(session)
        .lean();
      if (!member) throw new HttpError(400, "SELLER_NOT_FOUND", "El vendedor no existe.");
      if (String(member.location || "") !== String(saleLocationId || "")) {
        throw new HttpError(400, "SELLER_NOT_IN_PLACE", "El vendedor no trabaja en el lugar de venta.");
      }
      sellerId = member._id;
    }

    // A sucursal seller earns a commission on the margin, whoever records the sale; the percent is snapshotted on the order.
    const commissionSeller = sellerId
      ? await User.findById(sellerId).select("role commissionPercent productCommissions").session(session).lean()
      : null;
    const earnsCommission = commissionSeller?.role === "sucursal";
    const commissionPercent = earnsCommission ? commissionSeller.commissionPercent || 0 : 0;
    const commission = earnsCommission
      ? sellerCommission(normalizedItems, commissionPercent, toProductRates(commissionSeller.productCommissions))
      : 0;

    const newOrder = new Order({
      tenant: tenantId,
      location: saleLocationId,
      client,
      items: normalizedItems,
      totalAmount,
      orderNumber: await reserveOrderNumber(orderSettings, session),
      imageUrl,
      source: source || "Dashboard",
      notes,
      paymentMethod: sucursalPayment ? sucursalPayment.paymentMethod : paymentMethod || "",
      // Sucursal splits are validated above; admin splits are stored as sent. Reports still count the primary method.
      paymentSplits: sucursalPayment
        ? sucursalPayment.paymentSplits
        : (Array.isArray(paymentSplits) ? paymentSplits : []).map((split) => ({
            method: String(split.method || "").trim(),
            amount: Number(split.amount) || 0,
          })),
      costCenter: costCenter || null,
      seller: sellerId,
      commissionPercent,
      commission,
      ...buildStatePatch(
        {
          salesStatus: nextSalesStatus,
          paymentStatus: nextPaymentStatus,
          deliveryStatus: nextDeliveryStatus,
          notes,
        },
        null,
      ),
    });

    const shouldApplyStockOnCreate =
      isSucursalSale ||
      (orderSettings.stockDeductionMoment === "confirmation" &&
        newOrder.salesStatus === "Confirmada") ||
      (orderSettings.stockDeductionMoment === "delivery" &&
        newOrder.deliveryStatus === "Entregada");

    if (
      newOrder.deliveryStatus === "Entregada" &&
      !orderSettings.allowDeliveryWithoutPayment &&
      newOrder.paymentStatus !== "Pagado"
    ) {
      throw new HttpError(
        400,
        "DELIVERY_WITHOUT_PAYMENT_NOT_ALLOWED",
        "No se permite entregar una venta sin pago completo",
      );
    }

    // Check credit limit if the order will create a charge
    if (
      client &&
      totalAmount > 0 &&
      nextSalesStatus !== "Cancelada" &&
      nextPaymentStatus !== "Pagado"
    ) {
      const withinLimit = await checkCreditLimit(tenantId, client, totalAmount);
      if (!withinLimit) {
        throw new HttpError(
          400,
          "CREDIT_LIMIT_EXCEEDED",
          "El monto de la orden excede el límite de crédito del cliente",
        );
      }
    }

    if (!shouldApplyStockOnCreate && newOrder.salesStatus !== "Cancelada") {
      await assertStockCoversPendingOrders(newOrder, session, tenantId);
    }

    if (shouldApplyStockOnCreate) {
      await applyStockForOrder(
        newOrder,
        session,
        orderSettings.stockDeductionMoment === "confirmation"
          ? "Confirmacion"
          : "Entrega",
        newOrder.source,
        tenantId,
      );
      newOrder.stockApplied = true;
      newOrder.stockAppliedAt = new Date();
    }

    await newOrder.save({ session });

    // Parallel: account charge + payment + idempotency key
    const postSaveOps = [];
    // Sucursal sales are recorded for stock only: they never touch any client account.
    if (!isSucursalSale && newOrder.client && newOrder.totalAmount > 0 && newOrder.salesStatus !== "Cancelada") {
      postSaveOps.push(createAccountCharge({ tenantId, clientId: newOrder.client, orderId: newOrder._id, amount: newOrder.totalAmount, actorUserId, session }));
      if (newOrder.paymentStatus === "Pagado") {
        postSaveOps.push(createAccountPayment({ tenantId, clientId: newOrder.client, orderId: newOrder._id, amount: newOrder.totalAmount, paymentMethod, actorUserId, session }));
      }
    }
    if (idempotencyKey) {
      postSaveOps.push(
        IdempotencyKey.create([{ tenant: tenantId, scope: IDEMPOTENCY_SCOPES.CREATE, key: idempotencyKey, resourceType: "order", resourceId: newOrder._id, requestHash: requestFingerprint(req.body) }], { session })
      );
    }
    await Promise.all(postSaveOps);

    await session.commitTransaction();
    session.endSession();
    sessionClosed = true;

    // Non-critical: link order to open cash closing if one exists
    try {
      const openClosing = await cashClosingService.getOpenClosing(tenantId);
      if (openClosing) {
        await Order.updateOne({ _id: newOrder._id }, { cashClosing: openClosing._id });
      }
    } catch (err) {
      console.error("Error al vincular orden con cierre de caja:", err.message);
    }

    // Fire payload + vouchers + notification in parallel (outside transaction)
    const [payload] = await Promise.all([
      populateOrderWithMovements(newOrder._id, tenantId),
    ]);

    // Sucursal never generates comprobantes.
    const vouchersToGenerate = vouchersForSale;
    // Fire-and-forget: voucher generation and notification don't block response
    const postOps = [];
    if (vouchersToGenerate && Array.isArray(vouchersToGenerate) && vouchersToGenerate.length > 0) {
      postOps.push(
        voucherService.generateVouchers(newOrder._id, vouchersToGenerate, actorUserId, { tenantId, skipIfExists: true })
          .catch((err) => console.error("Error generating vouchers:", err.message))
      );
    }
    if (actorUserId) {
      postOps.push(
        createAndDispatchNotification({
          userId: actorUserId, type: "success",
          title: "Nueva venta registrada",
          message: `Se creó la orden ${payload.order.orderNumber || payload.order._id}.`,
          metadata: { orderId: payload.order._id },
        }).catch(() => {})
      );
    }
    // Don't await - let them complete in background
    Promise.all(postOps).catch(() => {});

    // Include vouchers in response if generated
    // Vouchers are generated in background — return empty array, frontend can refetch
    res.status(201).json(orderForRequester(req, payload.order.toObject ? payload.order.toObject() : payload.order));
  } catch (error) {
    if (!sessionClosed) {
      try {
        await session.abortTransaction();
      } catch {
        // Sin acción: puede estar cerrada o no iniciada.
      }
      session.endSession();
      sessionClosed = true;
    }

    if (error?.code === 11000 && idempotencyKey) {
      const existingKey = await IdempotencyKey.findOne({
        tenant: tenantId,
        scope: IDEMPOTENCY_SCOPES.CREATE,
        key: idempotencyKey,
      }).lean();

      if (existingKey) {
        if (existingKey.requestHash && existingKey.requestHash !== requestFingerprint(req.body)) {
          return sendKeyReused(res);
        }
        const replayOrder = await getReplayPayload({
          tenantId,
          resourceId: existingKey.resourceId,
        });
        if (replayOrder) {
          res.setHeader("Idempotent-Replayed", "true");
          return res.status(200).json(orderForRequester(req, replayOrder));
        }
      }
    }

    return handleServerError(res, error, "Error al crear la orden");
  }
};

// Actualizar una orden
exports.updateOrder = async (req, res) => {
  const session = await mongoose.startSession();
  let sessionClosed = false;
  const tenantId = req.user?.tenant;
  const actorUserId = req.user?._id;
  const targetOrderId = req.params.id;
  const idempotencyKey = getIdempotencyKey(req);

  try {
    if (idempotencyKey) {
      const existingKey = await IdempotencyKey.findOne({
        tenant: tenantId,
        scope: IDEMPOTENCY_SCOPES.UPDATE,
        key: idempotencyKey,
      }).lean();

      if (existingKey) {
        if (String(existingKey.resourceId) !== String(targetOrderId)) {
          return sendError(res, {
            status: 409,
            code: "IDEMPOTENCY_KEY_REUSED",
            message: "La clave de idempotencia ya fue usada para otra orden",
          });
        }

        const replayOrder = await getReplayPayload({
          tenantId,
          resourceId: existingKey.resourceId,
        });
        if (replayOrder) {
          res.setHeader("Idempotent-Replayed", "true");
          return res.status(200).json(orderForRequester(req, replayOrder));
        }
      }
    }

    session.startTransaction();

    const order = await Order.findOne({ _id: targetOrderId, tenant: tenantId }).session(
      session,
    );
    const orderSettings = await getOrderSettings(tenantId);

    if (!order) {
      await session.abortTransaction();
      session.endSession();
      return sendError(res, {
        status: 404,
        code: "ORDER_NOT_FOUND",
        message: "Orden no encontrada",
      });
    }

    const previousDeliveryStatus = order.deliveryStatus || "Pendiente";
    const previousSalesStatus = order.salesStatus || "Pendiente";
    const previousPaymentStatus = order.paymentStatus || "Pendiente";

    Object.assign(order, buildStatePatch(req.body, order));

    // Apply payment fields from the request body
    if (req.body.paymentMethod !== undefined) order.paymentMethod = req.body.paymentMethod;
    if (req.body.paymentSplits !== undefined) order.paymentSplits = req.body.paymentSplits;

    // A cancelled sale cannot be charged or delivered: the states would contradict each other.
    if (order.salesStatus === "Cancelada" && (order.paymentStatus === "Pagado" || order.deliveryStatus === "Entregada")) {
      throw new HttpError(
        400,
        "CANCELLED_ORDER_HAS_PAYMENT_OR_DELIVERY",
        "Una venta cancelada no puede estar cobrada ni entregada",
      );
    }

    if (
      order.deliveryStatus === "Entregada" &&
      !orderSettings.allowDeliveryWithoutPayment &&
      order.paymentStatus !== "Pagado"
    ) {
      throw new HttpError(
        400,
        "DELIVERY_WITHOUT_PAYMENT_NOT_ALLOWED",
        "No se permite entregar una venta sin pago completo",
      );
    }

    if (
      orderSettings.stockDeductionMoment === "delivery" &&
      order.deliveryStatus === "Entregada" &&
      !order.stockApplied &&
      previousDeliveryStatus !== "Entregada"
    ) {
      await applyStockForOrder(
        order,
        session,
        "Entrega",
        order.source || "Dashboard",
        tenantId,
      );
      order.stockApplied = true;
      order.stockAppliedAt = new Date();
    }

    if (
      orderSettings.stockDeductionMoment === "confirmation" &&
      order.salesStatus === "Confirmada" &&
      !order.stockApplied &&
      previousSalesStatus !== "Confirmada"
    ) {
      await applyStockForOrder(
        order,
        session,
        "Confirmacion",
        order.source || "Dashboard",
        tenantId,
      );
      order.stockApplied = true;
      order.stockAppliedAt = new Date();
    }

    if (
      order.salesStatus === "Cancelada" &&
      order.stockApplied &&
      previousSalesStatus !== "Cancelada"
    ) {
      await revertStockForOrder(
        order,
        session,
        order.source || "Dashboard",
        tenantId,
      );
      order.stockApplied = false;
      order.stockAppliedAt = null;
    }

    await order.save({ session });

    if (order.client && order.totalAmount > 0) {
      const justPaid = order.paymentStatus === "Pagado" && previousPaymentStatus !== "Pagado" && previousSalesStatus !== "Cancelada";
      const justCancelled = order.salesStatus === "Cancelada" && previousSalesStatus !== "Cancelada";

      if (justCancelled) {
        await reverseOrderAccountEntries({ tenantId, orderId: order._id, actorUserId, session });
      } else if (justPaid) {
        await createAccountPayment({ tenantId, clientId: order.client, orderId: order._id, amount: order.totalAmount, paymentMethod: req.body.paymentMethod, actorUserId, session });
      }
    }

    if (idempotencyKey) {
      await IdempotencyKey.create(
        [
          {
            tenant: tenantId,
            scope: IDEMPOTENCY_SCOPES.UPDATE,
            key: idempotencyKey,
            resourceType: "order",
            resourceId: order._id,
          },
        ],
        { session },
      );
    }

    await session.commitTransaction();
    session.endSession();
    sessionClosed = true;

    const payload = await populateOrderWithMovements(order._id, tenantId);
    if (actorUserId) {
      try {
        await createAndDispatchNotification({
          userId: actorUserId,
          type: "info",
          title: "Orden actualizada",
          message: `Se actualizó la orden ${payload.order.orderNumber || payload.order._id}.`,
          metadata: { orderId: payload.order._id },
        });
      } catch {
        // Si falla la notificación no debe romper la operación ya confirmada.
      }
    }
    res.json(orderForRequester(req, payload.order));
  } catch (error) {
    if (!sessionClosed) {
      try {
        await session.abortTransaction();
      } catch {
        // Sin acción: puede estar cerrada o no iniciada.
      }
      session.endSession();
      sessionClosed = true;
    }

    if (error?.code === 11000 && idempotencyKey) {
      const existingKey = await IdempotencyKey.findOne({
        tenant: tenantId,
        scope: IDEMPOTENCY_SCOPES.UPDATE,
        key: idempotencyKey,
      }).lean();

      if (existingKey) {
        if (String(existingKey.resourceId) !== String(targetOrderId)) {
          return sendError(res, {
            status: 409,
            code: "IDEMPOTENCY_KEY_REUSED",
            message: "La clave de idempotencia ya fue usada para otra orden",
          });
        }

        const replayOrder = await getReplayPayload({
          tenantId,
          resourceId: existingKey.resourceId,
        });
        if (replayOrder) {
          res.setHeader("Idempotent-Replayed", "true");
          return res.status(200).json(orderForRequester(req, replayOrder));
        }
      }
    }

    return handleServerError(res, error, "Error al actualizar la orden");
  }
};

// Edits the lines of a sale that is not delivered yet (KAN-32).
// Stock moves by the difference: the old lines are returned and the new ones taken, in the sale's place and
// in one transaction, each with its own movements. The total is recalculated. A client account charge gets the
// difference when it grows; when it shrinks, the excess follows the return rules: credit to the account first,
// then cash out split across the original payment methods in proportion to what each one paid.
const roundMoney = (value) => Math.round(value * 100) / 100;

const splitProportionally = (splits, amount) => {
  const paid = roundMoney(splits.reduce((sum, split) => sum + Number(split.amount || 0), 0));
  let assigned = 0;
  return splits.map((split, index) => {
    const isLast = index === splits.length - 1;
    const share = isLast ? roundMoney(amount - assigned) : roundMoney((amount * Number(split.amount || 0)) / paid);
    assigned = roundMoney(assigned + share);
    return { method: split.method, amount: share };
  });
};

exports.editOrderLines = async (req, res) => {
  const session = await mongoose.startSession();
  let sessionClosed = false;
  const tenantId = req.user?.tenant;
  const actorUserId = req.user?._id;
  const targetOrderId = req.params.id;

  try {
    session.startTransaction();

    const order = await Order.findOne({ _id: targetOrderId, tenant: tenantId }).session(session);
    if (!order || (req.user?.location && String(order.location) !== String(req.user.location))) {
      throw new HttpError(404, "ORDER_NOT_FOUND", "Orden no encontrada");
    }
    if (order.salesStatus === "Cancelada") {
      throw new HttpError(409, "ORDER_CANCELLED", "Una venta cancelada no se puede editar.");
    }
    if (order.deliveryStatus === "Entregada") {
      throw new HttpError(409, "ORDER_DELIVERED", "Una venta entregada no se puede editar.");
    }
    if ((order.returnedAmount || 0) > 0) {
      throw new HttpError(409, "ORDER_HAS_RETURNS", "Una venta con devoluciones no se puede editar.");
    }

    const clientPriceList = order.client ? await getClientPriceList(order.client, session) : "retail";
    const newItems = await resolveOrderItemsWithCostSnapshot(
      req.body.items,
      tenantId,
      session,
      clientPriceList,
      { catalogPriceOnly: req.user?.role === "sucursal" },
    );

    const oldTotal = roundMoney(order.totalAmount);
    const newTotal = roundMoney(newItems.reduce((sum, item) => sum + item.price * item.quantity, 0));
    const diff = roundMoney(newTotal - oldTotal);
    const source = order.source || "Dashboard";

    // Stock: return what the old lines took, then take the new lines, in the sale's place.
    if (order.stockApplied) {
      await revertStockForOrder(order, session, source, tenantId);
      order.items = newItems;
      await applyStockForOrder(order, session, "Edicion", source, tenantId);
    } else {
      order.items = newItems;
    }

    const seller = order.seller
      ? await User.findById(order.seller).select("role productCommissions").session(session).lean()
      : null;
    if (seller?.role === "sucursal") {
      order.commission = sellerCommission(newItems, order.commissionPercent, toProductRates(seller.productCommissions));
    }

    order.totalAmount = newTotal;

    const paidAmount = roundMoney((order.paymentSplits || []).reduce((sum, split) => sum + Number(split.amount || 0), 0));
    const charge = await ClientAccountEntry.findOne({ tenant: tenantId, order: order._id, type: "CHARGE" }).session(session).lean();

    if (diff > 0) {
      if (charge && order.client) {
        await createAccountCharge({ tenantId, clientId: order.client, orderId: order._id, amount: diff, actorUserId, session });
      }
      if (order.paymentStatus === "Pagado" && paidAmount < newTotal) order.paymentStatus = "Parcial";
    }

    if (diff < 0) {
      const excess = roundMoney(-diff);
      // Sales without a client account (sucursal) never owe money, so only money actually received is returned.
      const { creditAmount, refundAmount } = charge && order.client
        ? splitReturn({ orderTotal: oldTotal, returnedAmount: 0, paidAmount, amount: excess })
        : { creditAmount: 0, refundAmount: Math.min(excess, paidAmount) };

      if (creditAmount > 0) {
        await ClientAccountEntry.create([{
          tenant: tenantId,
          client: order.client,
          date: todayISO(),
          type: "CREDIT_NOTE",
          amount: creditAmount,
          sign: -1,
          order: order._id,
          notes: "Ajuste por edición de la venta",
          createdBy: actorUserId || null,
        }], { session });
      }

      if (refundAmount > 0) {
        if (refundAmount < 1) {
          throw new HttpError(400, "INVALID_REFUND", "El reintegro debe ser de al menos $1");
        }
        const parts = splitProportionally(order.paymentSplits || [], refundAmount);
        for (const part of parts) {
          if (part.amount <= 0) continue;
          if (part.amount < 1) {
            throw new HttpError(400, "INVALID_REFUND", "Uno de los reintegros por medio de pago es menor a $1");
          }
          await CashMovement.create([{
            tenant: tenantId,
            date: todayISO(),
            type: "expense",
            category: "devolucion_venta",
            amount: part.amount,
            description: `Ajuste de venta #${order.orderNumber || order._id} (${part.method || "sin medio"})`,
            createdBy: actorUserId || null,
          }], { session });
        }
      }
    }

    await order.save({ session });
    await session.commitTransaction();
    session.endSession();
    sessionClosed = true;

    const payload = await populateOrderWithMovements(order._id, tenantId);
    res.json(orderForRequester(req, payload.order));
  } catch (error) {
    if (!sessionClosed) {
      try {
        await session.abortTransaction();
      } catch {
        // Sin acción: puede estar cerrada o no iniciada.
      }
      session.endSession();
      sessionClosed = true;
    }
    return handleServerError(res, error, "Error al editar las líneas de la venta");
  }
};

// Eliminar una orden
exports.deleteOrder = async (req, res) => {
  const session = await mongoose.startSession();
  let sessionClosed = false;
  const tenantId = req.user?.tenant;
  const actorUserId = req.user?._id;
  const targetOrderId = req.params.id;
  const idempotencyKey = getIdempotencyKey(req);

  try {
    if (idempotencyKey) {
      const existingKey = await IdempotencyKey.findOne({
        tenant: tenantId,
        scope: IDEMPOTENCY_SCOPES.DELETE,
        key: idempotencyKey,
      }).lean();

      if (existingKey) {
        if (String(existingKey.resourceId) !== String(targetOrderId)) {
          return sendError(res, {
            status: 409,
            code: "IDEMPOTENCY_KEY_REUSED",
            message: "La clave de idempotencia ya fue usada para otra orden",
          });
        }

        res.setHeader("Idempotent-Replayed", "true");
        return res.json({ message: "Orden cancelada correctamente" });
      }
    }

    session.startTransaction();
    const order = await Order.findOne({
      _id: targetOrderId,
      tenant: tenantId,
    }).session(session);

    if (!order) {
      await session.abortTransaction();
      session.endSession();
      return sendError(res, {
        status: 404,
        code: "ORDER_NOT_FOUND",
        message: "Orden no encontrada",
      });
    }

    if (order.salesStatus !== "Cancelada") {
      Object.assign(order, buildStatePatch({ salesStatus: "Cancelada" }, order));

      if (order.stockApplied) {
        await revertStockForOrder(
          order,
          session,
          order.source || "Dashboard",
          tenantId,
        );
        order.stockApplied = false;
        order.stockAppliedAt = null;
      }

      await order.save({ session });
      await reverseOrderAccountEntries({ tenantId, orderId: order._id, actorUserId, session });
    }
    if (idempotencyKey) {
      await IdempotencyKey.create(
        [
          {
            tenant: tenantId,
            scope: IDEMPOTENCY_SCOPES.DELETE,
            key: idempotencyKey,
            resourceType: "order",
            resourceId: order._id,
          },
        ],
        { session },
      );
    }

    await session.commitTransaction();
    session.endSession();
    sessionClosed = true;

    try {
      await createAndDispatchNotification({
        userId: actorUserId,
        type: "warning",
        title: "Orden cancelada",
        message: `Se canceló la orden ${order.orderNumber || order._id}.`,
        metadata: { orderId: order._id },
      });
    } catch {
      // No interrumpimos la operación principal si falla la notificación.
    }
    res.json({ message: "Orden cancelada correctamente" });
  } catch (error) {
    if (!sessionClosed) {
      try {
        await session.abortTransaction();
      } catch {
        // Si ya estaba cerrada, no hacemos nada.
      }
      session.endSession();
      sessionClosed = true;
    }

    if (error?.code === 11000 && idempotencyKey) {
      const existingKey = await IdempotencyKey.findOne({
        tenant: tenantId,
        scope: IDEMPOTENCY_SCOPES.DELETE,
        key: idempotencyKey,
      }).lean();

      if (existingKey) {
        if (String(existingKey.resourceId) !== String(targetOrderId)) {
          return sendError(res, {
            status: 409,
            code: "IDEMPOTENCY_KEY_REUSED",
            message: "La clave de idempotencia ya fue usada para otra orden",
          });
        }

        res.setHeader("Idempotent-Replayed", "true");
        return res.json({ message: "Orden cancelada correctamente" });
      }
    }

    return handleServerError(res, error, "Error al cancelar la orden");
  }
};

exports.applyStockForOrder = applyStockForOrder;
exports.revertStockForOrder = revertStockForOrder;
exports.resolveProductPrice = resolveProductPrice;
exports.getClientPriceList = getClientPriceList;
