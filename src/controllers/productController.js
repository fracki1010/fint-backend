const mongoose = require("mongoose");
const { Product, UNIT_OPTIONS } = require("../models/product.model");
const LocationStock = require("../models/locationStock.model");
const StockMovement = require("../models/stockMovement.model");
const { ensureCentralDeposit, adjustLocationStock, findCentralDepositId } = require("../services/stockLocationService");
const Location = require("../models/location.model");
const {
  createAndDispatchNotification,
} = require("../services/notificationService");
const { sendError, handleServerError } = require("../utils/http");
const { purchasesOwnStock, STOCK_ENTRY_CODE, STOCK_ENTRY_MESSAGE } = require("../services/stockEntryPolicy");

const DUPLICATE_PRODUCT_MESSAGES = {
  name: "Ya existe un producto con ese nombre.",
  sku: "Ya existe un producto con ese SKU.",
  barcode: "Ya existe un producto con ese código de barras.",
};

// A unique index rejects the write with E11000; answer 409 with the field that clashed, not a generic 500.
const sendDuplicateOrServerError = (res, error, fallbackMessage) => {
  if (error?.code !== 11000) return handleServerError(res, error, fallbackMessage);
  const field = Object.keys(error.keyPattern || {}).find((key) => DUPLICATE_PRODUCT_MESSAGES[key]) || "name";
  return sendError(res, {
    status: 409,
    code: "PRODUCT_DUPLICATE",
    message: DUPLICATE_PRODUCT_MESSAGES[field],
  });
};
exports.sendDuplicateOrServerError = sendDuplicateOrServerError;

const normalizeText = (value = "") =>
  value
    .toString()
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

const normalizeSku = (value = "") =>
  normalizeText(value)
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toUpperCase();

const normalizeCategories = (categories, category) => {
  const source = Array.isArray(categories)
    ? categories
    : category
      ? [category]
      : [];

  return Array.from(
    new Set(
      source
        .map((item) => item?.toString().trim())
        .filter(Boolean),
    ),
  );
};

const normalizePresentations = (presentations) => {
  if (!Array.isArray(presentations)) return [];
  return presentations
    .map((p) => ({
      ...(p._id ? { _id: p._id } : {}),
      sku: p.sku ? normalizeSku(p.sku) : undefined,
      barcode: p.barcode?.toString().trim().toUpperCase() || undefined,
      name: p.name?.toString().trim(),
      unitOfMeasure: UNIT_OPTIONS.includes(p.unitOfMeasure)
        ? p.unitOfMeasure
        : "unidad",
    price: p.price,
    cost: p.cost,
    equivalentQty: p.equivalentQty,
      isActive: p.isActive !== false,
    }))
    .filter((p) => p.name);
};

const normalizePriceTiers = (priceTiers) => {
  if (!priceTiers || typeof priceTiers !== "object") return undefined;

  const normalized = {};

  if (priceTiers.retail !== undefined) {
    const val = Number(priceTiers.retail);
    normalized.retail = Number.isFinite(val) && val >= 0 ? val : null;
  }
  if (priceTiers.wholesale !== undefined) {
    const val = Number(priceTiers.wholesale);
    normalized.wholesale = Number.isFinite(val) && val >= 0 ? val : null;
  }
  if (priceTiers.distributor !== undefined) {
    const val = Number(priceTiers.distributor);
    normalized.distributor = Number.isFinite(val) && val >= 0 ? val : null;
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

const validatePresentationCollisions = async (
  tenantId,
  presentations,
  currentProductId = null,
) => {
  const skus = [];
  const barcodes = [];

  for (const p of presentations || []) {
    if (p.sku) skus.push(p.sku);
    if (p.barcode) barcodes.push(p.barcode);
  }

  if (skus.length === 0 && barcodes.length === 0) return null;

  const duplicateSku = skus.find((s, i) => skus.indexOf(s) !== i);
  if (duplicateSku) {
    return { message: "Ya existe un producto con ese SKU" };
  }

  const duplicateBarcode = barcodes.find((b, i) => barcodes.indexOf(b) !== i);
  if (duplicateBarcode) {
    return { message: "Ya existe un producto con ese código de barras" };
  }

  const orConditions = [];
  if (skus.length) {
    orConditions.push({ sku: { $in: skus } });
    orConditions.push({ "presentations.sku": { $in: skus } });
  }
  if (barcodes.length) {
    orConditions.push({ barcode: { $in: barcodes } });
    orConditions.push({ "presentations.barcode": { $in: barcodes } });
  }

  // Deactivated products do not hold their SKU or barcode anymore, so they can be reused.
  const existing = await Product.findOne({
    tenant: tenantId,
    isActive: { $ne: false },
    ...(currentProductId ? { _id: { $ne: currentProductId } } : {}),
    $or: orConditions,
  });

  if (existing) {
    const skuMatch = skus.find(
      (s) =>
        s === existing.sku ||
        existing.presentations?.some((pres) => pres.sku === s),
    );
    const barcodeMatch = barcodes.find(
      (b) =>
        b === existing.barcode ||
        existing.presentations?.some((pres) => pres.barcode === b),
    );
    const field =
      skuMatch && barcodeMatch
        ? "SKU y código de barras"
        : skuMatch
          ? "SKU"
          : "código de barras";
    return { message: `Ya existe un producto con ese ${field}` };
  }

  return null;
};

const generateSkuBase = (name, categories) => {
  const categoryPrefix = normalizeSku(categories[0] || "GEN").slice(0, 3) || "GEN";

  // Smart acronym: first letter of each word, or first chars if single word
  const words = name.trim().split(/\s+/).filter(Boolean);
  let namePrefix;
  if (words.length <= 1) {
    namePrefix = normalizeSku(words[0] || "ITEM").replace(/-/g, "").slice(0, 5) || "ITEM";
  } else {
    namePrefix = words
      .filter((w) => w.length > 1 || w === words[0])
      .map((w) => normalizeSku(w)[0])
      .join("")
      .slice(0, 5);
  }
  if (!namePrefix) namePrefix = "ITEM";

  return `${categoryPrefix}-${namePrefix}`;
};

const generateUniqueSku = async (
  tenantId,
  name,
  categories,
  currentProductId = null,
) => {
  const base = generateSkuBase(name, categories);
  let candidate = base;
  let sequence = 1;

  while (true) {
    const existing = await Product.findOne({
      tenant: tenantId,
      sku: candidate,
      ...(currentProductId ? { _id: { $ne: currentProductId } } : {}),
    });

    if (!existing) return candidate;

    sequence += 1;
    candidate = `${base}-${String(sequence).padStart(2, "0")}`;
  }
};

// Groups are free text, so "creatina 300 g" and "Creatina  300 g" must land in the same group.
// Reuses the spelling an active product already has (case-insensitive) instead of creating a variant.
const resolveGroupName = async (tenantId, value) => {
  const clean = value?.toString().trim().replace(/\s+/g, " ");
  if (!clean) return null;
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const existing = await Product.findOne({
    tenant: tenantId,
    isActive: { $ne: false },
    group: { $regex: `^${escaped}$`, $options: "i" },
  }).select("group").lean();
  return existing?.group || clean;
};

const buildProductPayload = async (tenantId, payload, currentProductId = null) => {
  const categories = normalizeCategories(payload.categories, payload.category);
  const name = payload.name?.toString().trim();
  const normalizedUnit = UNIT_OPTIONS.includes(payload.unitOfMeasure)
    ? payload.unitOfMeasure
    : "unidad";

  const sku = payload.sku?.trim()
    ? normalizeSku(payload.sku)
    : await generateUniqueSku(tenantId, name, categories, currentProductId);

  const result = {
    tenant: tenantId,
    name,
    description: payload.description?.toString().trim() || undefined,
    price: payload.price,
    costPrice: payload.costPrice,
    stock: payload.stock || 0,
    minStock: payload.minStock || 0,
    category: categories[0] || undefined,
    categories,
    // undefined leaves the group as it is; null (or empty) clears it on update.
    group: payload.group === undefined ? undefined : await resolveGroupName(tenantId, payload.group),
    unitOfMeasure: normalizedUnit,
    type: payload.type || undefined,
    purchaseUnit: payload.purchaseUnit || undefined,
    purchaseEquivalentQty: payload.purchaseEquivalentQty ?? undefined,
    costLocked: payload.costLocked ?? undefined,
    presentations: normalizePresentations(payload.presentations),
    defaultPresentationId: payload.defaultPresentationId || null,
    priceTiers: normalizePriceTiers(payload.priceTiers),
    isActive: true,
    deletedAt: null,
  };

  // Only include sku if truthy (avoid sparse unique index issues with null)
  if (sku) result.sku = sku;

  // Only include barcode if provided and truthy
  const barcode = payload.barcode?.toString().trim();
  if (barcode) {
    result.barcode = barcode;
  }

  // Clean up undefined keys to avoid Mongoose setting null on sparse indexed fields
  for (const key of Object.keys(result)) {
    if (result[key] === undefined) {
      delete result[key];
    }
  }

  return result;
};

// Buscar productos por código de barras, SKU o nombre
exports.lookupProductByCode = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const { code } = req.params;
    const normalizedCode = code.toString().trim().toUpperCase();
    const MAX_RESULTS = 10;

    const activeFilter = { tenant: tenantId, isActive: { $ne: false } };

    // 1. Barcode exacto (prioridad máxima)
    const barcodeExact = await Product.find({
      ...activeFilter,
      barcode: normalizedCode,
    }).limit(MAX_RESULTS);

    // 2. SKU exacto
    const skuExact = await Product.find({
      ...activeFilter,
      sku: normalizedCode,
    }).limit(MAX_RESULTS);

    // 3. Barcode exacto en presentaciones
    const barcodeExactPresentations = await Product.find({
      ...activeFilter,
      "presentations.barcode": normalizedCode,
    }).limit(MAX_RESULTS);

    // 4. SKU exacto en presentaciones
    const skuExactPresentations = await Product.find({
      ...activeFilter,
      "presentations.sku": normalizedCode,
    }).limit(MAX_RESULTS);

    // 5. Búsqueda general: barcode, SKU, nombre o nombre de presentación que contenga el texto
    const general = await Product.find({
      ...activeFilter,
      $or: [
        { barcode: { $regex: normalizedCode, $options: "i" } },
        { sku: { $regex: normalizedCode, $options: "i" } },
        { name: { $regex: normalizedCode, $options: "i" } },
        { "presentations.sku": { $regex: normalizedCode, $options: "i" } },
        { "presentations.barcode": { $regex: normalizedCode, $options: "i" } },
        { "presentations.name": { $regex: normalizedCode, $options: "i" } },
      ],
    }).limit(MAX_RESULTS);

    // Combinar resultados sin duplicados, priorizando exactos
    const productMap = new Map();

    const addToMap = (arr, getMatch = null) => {
      for (const p of arr) {
        const id = p._id.toString();
        if (!productMap.has(id)) {
          const plain = p.toObject();
          if (getMatch) {
            const match = getMatch(p);
            if (match) plain.matchedPresentation = match.toObject();
          }
          productMap.set(id, plain);
        }
      }
    };

    addToMap(barcodeExact);
    addToMap(skuExact);
    addToMap(barcodeExactPresentations, (p) =>
      p.presentations.find((pres) => pres.barcode === normalizedCode),
    );
    addToMap(skuExactPresentations, (p) =>
      p.presentations.find((pres) => pres.sku === normalizedCode),
    );
    addToMap(general);

    const products = Array.from(productMap.values());

    if (products.length === 0) {
      return sendError(res, {
        status: 404,
        code: "PRODUCT_NOT_FOUND",
        message: "No se encontraron productos",
      });
    }

    // Same rules as the list: a sucursal sees its place stock and never the cost.
    const placed = await withPlaceStock(req, products);
    res.json({ products: hidesCost(req) ? placed.map(withoutCost) : placed });
  } catch (error) {
    return handleServerError(res, error, "Error al buscar producto");
  }
};

// Obtener todos los productos
exports.getProducts = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const includeInactive = req.query.includeInactive === "true";
    // ?status=inactive lists only the deactivated products (the "Desactivados" view)
    let filter = includeInactive
      ? { tenant: tenantId }
      : { tenant: tenantId, isActive: { $ne: false } };
    if (req.query.status === "inactive") {
      filter = { tenant: tenantId, isActive: false };
    }

    // Support filtering by type (e.g. ?type=raw_material)
    if (req.query.type) {
      filter.type = req.query.type;
    }

    // Category and group filters match the product's family lists (?category=Suplementos, ?group=Creatina 300 g)
    if (req.query.category) filter.categories = req.query.category;
    if (req.query.group) filter.group = req.query.group;
    // Low stock: a minimum is set and the stock is at or below it
    if (req.query.lowStock === "true") {
      filter.$expr = { $and: [{ $gt: ["$minStock", 0] }, { $lte: ["$stock", "$minStock"] }] };
    }

    // Server-side text search: ?search=termino
    if (req.query.search && req.query.search.trim()) {
      const term = req.query.search.trim();
      filter.$or = [
        { name: { $regex: term, $options: "i" } },
        { sku: { $regex: term, $options: "i" } },
        { barcode: { $regex: term, $options: "i" } },
        { description: { $regex: term, $options: "i" } },
      ];
    }

    // If no page/limit params, return ALL products (for form dropdowns)
    if (req.query.page === undefined && req.query.limit === undefined) {
      const allProducts = await withCentralStock(req, await withPlaceStock(req, await Product.find(filter).sort({ name: 1 })));
      return res.json(hidesCost(req) ? allProducts.map(withoutCost) : allProducts);
    }

    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 100);
    const skip = (page - 1) * limit;

    // Categories of the whole catalog (not only this page) so the filter chips are complete
    const [found, total, categories] = await Promise.all([
      Product.find(filter).sort({ name: 1 }).skip(skip).limit(limit),
      Product.countDocuments(filter),
      Product.distinct("categories", { tenant: tenantId, isActive: { $ne: false } }),
    ]);
    const products = await withCentralStock(req, await withPlaceStock(req, found));

    const totalPages = Math.ceil(total / limit) || 1;

    return res.json({
      products: hidesCost(req) ? products.map(withoutCost) : products,
      totalPages,
      currentPage: page,
      total,
      hasNextPage: page < totalPages,
      categories: categories.filter(Boolean).sort(),
    });
  } catch (error) {
    return handleServerError(res, error, "Error al obtener productos");
  }
};

// A sucursal user sells at our catalog price, so it sees prices but never the cost.
const hidesCost = (req) => req.user?.role === "sucursal";

// A sucursal sells from its own place, so its stock is the place stock, not the tenant total.
// A sucursal without a place holds no stock, so it sees zero rather than the tenant total.
const withPlaceStock = async (req, products) => {
  if (req.user?.role !== "sucursal") return products;
  const rows = req.user.location
    ? await LocationStock.find({
        tenant: req.user.tenant,
        location: req.user.location,
        product: { $in: products.map((p) => p._id) },
      }).lean()
    : [];
  const stockByProduct = new Map(rows.map((row) => [String(row.product), row.stock]));
  return products.map((product) => {
    const data = typeof product.toObject === "function" ? product.toObject() : { ...product };
    data.stock = stockByProduct.get(String(data._id)) ?? 0;
    return data;
  });
};

// Admins and sales staff see the tenant total in `stock`; `centralStock` adds what the central deposit holds,
// so the list can show both. Sucursal users never see the central deposit, so they get no field.
// null when the tenant has no deposit yet.
const withCentralStock = async (req, products) => {
  if (req.user?.role === "sucursal") return products;
  const centralId = await findCentralDepositId(req.user.tenant);
  const rows = centralId
    ? await LocationStock.find({
        tenant: req.user.tenant,
        location: centralId,
        product: { $in: products.map((p) => p._id) },
      }).lean()
    : [];
  const stockByProduct = new Map(rows.map((row) => [String(row.product), row.stock]));
  return products.map((product) => {
    const data = typeof product.toObject === "function" ? product.toObject() : { ...product };
    data.centralStock = centralId ? stockByProduct.get(String(data._id)) ?? 0 : null;
    return data;
  });
};

const withoutCost = (product) => {
  const data = typeof product.toObject === "function" ? product.toObject() : { ...product };
  delete data.cost;
  delete data.costPrice;
  data.presentations = (data.presentations || []).map(({ cost, ...rest }) => rest);
  return data;
};

// Obtener un producto por ID
exports.getProductById = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const includeInactive = req.query.includeInactive === "true";
    const filter = includeInactive
      ? { tenant: tenantId }
      : { tenant: tenantId, isActive: { $ne: false } };
    const product = await Product.findOne({ _id: req.params.id, ...filter });
    if (!product) {
      return sendError(res, {
        status: 404,
        code: "PRODUCT_NOT_FOUND",
        message: "Producto no encontrado",
      });
    }
    const [withStock] = await withCentralStock(req, await withPlaceStock(req, [product]));
    res.json({ product: hidesCost(req) ? withoutCost(withStock) : withStock });
  } catch (error) {
    return handleServerError(res, error, "Error al obtener el producto");
  }
};

// Stock of one product in every active place of the tenant (owner only).
exports.getProductLocationStock = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const product = await Product.findOne({ _id: req.params.id, tenant: tenantId })
      .select("stock unitOfMeasure presentations")
      .lean();
    if (!product) {
      return sendError(res, {
        status: 404,
        code: "PRODUCT_NOT_FOUND",
        message: "Producto no encontrado",
      });
    }
    const [locations, rows] = await Promise.all([
      Location.find({ tenant: tenantId, isActive: { $ne: false } }).select("name kind").lean(),
      LocationStock.find({ tenant: tenantId, product: product._id }).select("location stock").lean(),
    ]);
    const stockByLocation = new Map(rows.map((row) => [String(row.location), row.stock]));
    // Our central deposit first, then the sucursales by name.
    const places = locations
      .map((loc) => ({
        locationId: loc._id,
        name: loc.name,
        kind: loc.kind,
        stock: stockByLocation.get(String(loc._id)) ?? 0,
      }))
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "deposito" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

    res.json({
      unitOfMeasure: product.unitOfMeasure || "unidad",
      tenantStock: product.stock ?? 0,
      presentations: (product.presentations || [])
        .filter((pr) => pr.isActive !== false)
        .map((pr) => ({ _id: pr._id, name: pr.name, equivalentQty: pr.equivalentQty })),
      places,
    });
  } catch (error) {
    return handleServerError(res, error, "Error al obtener el stock por lugar");
  }
};

// Crear un nuevo producto
exports.createProduct = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const {
      sku,
      name,
      categories,
      category,
    } = req.body;

    const normalizedName = name?.toString().trim();
    const normalizedSku = sku?.trim() ? normalizeSku(sku) : null;
    const normalizedCategories = normalizeCategories(categories, category);

    const normalizedBarcode = req.body.barcode?.toString().trim().toUpperCase();

    const existingProduct = await Product.findOne({
      tenant: tenantId,
      isActive: { $ne: false },
      $or: [
        { name: normalizedName },
        ...(normalizedSku ? [{ sku: normalizedSku }] : []),
        ...(normalizedBarcode ? [{ barcode: normalizedBarcode }] : []),
      ],
    });
    if (existingProduct) {
      const reason =
        existingProduct.name === normalizedName
          ? "nombre"
          : existingProduct.sku === normalizedSku
            ? "SKU"
            : "código de barras";
      return sendError(res, {
        status: 409,
        code: "PRODUCT_ALREADY_EXISTS",
        message: `Ya existe un producto con ese ${reason}`,
      });
    }

    const payload = await buildProductPayload(
      tenantId,
      { ...req.body, name: normalizedName, sku: normalizedSku, categories: normalizedCategories },
      null,
    );

    // Default price to 0 if not provided (presentations may define their own prices)
    if (payload.price === undefined || payload.price === null) {
      payload.price = 0;
    }

    if (payload.stock > 0 && (await purchasesOwnStock(tenantId))) {
      return sendError(res, { status: 403, code: STOCK_ENTRY_CODE, message: STOCK_ENTRY_MESSAGE });
    }

    const collision = await validatePresentationCollisions(tenantId, payload.presentations);
    if (collision) {
      return sendError(res, {
        status: 409,
        code: "PRODUCT_ALREADY_EXISTS",
        message: collision.message,
      });
    }

    const newProduct = new Product(payload);
    await newProduct.save();
    // Every product lives in the central deposit, even before it has stock.
    const centralDepositId = await ensureCentralDeposit(tenantId);
    await adjustLocationStock({
      tenantId,
      locationId: centralDepositId,
      productId: newProduct._id,
      delta: newProduct.stock || 0,
    });
    await createAndDispatchNotification({
      userId: req.user?._id,
      type: "success",
      title: "Producto creado",
      message: `Se agregó ${newProduct.name} al catálogo.`,
      metadata: { productId: newProduct._id },
    });
    res.status(201).json(newProduct);
  } catch (error) {
    return sendDuplicateOrServerError(res, error, "Error al crear el producto");
  }
};

// Actualizar un producto
exports.updateProduct = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const existingProduct = await Product.findOne({
      tenant: tenantId,
      _id: req.params.id,
      isActive: { $ne: false },
    });

    if (!existingProduct) {
      return sendError(res, {
        status: 404,
        code: "PRODUCT_NOT_FOUND",
        message: "Producto no encontrado",
      });
    }

    // Rechazar cambio de costPrice si el producto tiene costLocked
    if (
      existingProduct.costLocked &&
      req.body.costPrice !== undefined &&
      req.body.costPrice !== existingProduct.costPrice
    ) {
      return sendError(res, {
        status: 409,
        code: "COST_LOCKED",
        message:
          "No se puede modificar el costo de un producto que ya tiene compras registradas.",
      });
    }

    // Lowering stock (a count correction) stays allowed; raising it is a purchase-only entry.
    if (
      req.body.stock !== undefined &&
      Number(req.body.stock) > existingProduct.stock &&
      (await purchasesOwnStock(tenantId))
    ) {
      return sendError(res, { status: 403, code: STOCK_ENTRY_CODE, message: STOCK_ENTRY_MESSAGE });
    }

    const nextName = req.body.name?.toString().trim() || existingProduct.name;
    const nextSku = req.body.sku?.trim()
      ? normalizeSku(req.body.sku)
      : existingProduct.sku;

    const nextBarcode = req.body.barcode?.toString().trim().toUpperCase();

    const duplicated = await Product.findOne({
      tenant: tenantId,
      isActive: { $ne: false },
      _id: { $ne: req.params.id },
      $or: [
        { name: nextName },
        ...(nextSku ? [{ sku: nextSku }] : []),
        ...(nextBarcode ? [{ barcode: nextBarcode }] : []),
      ],
    });

    if (duplicated) {
      const reason =
        duplicated.name === nextName
          ? "nombre"
          : duplicated.sku === nextSku
            ? "SKU"
            : "código de barras";
      return sendError(res, {
        status: 409,
        code: "PRODUCT_ALREADY_EXISTS",
        message: `Ya existe un producto con ese ${reason}`,
      });
    }

    const payload = await buildProductPayload(
      tenantId,
      {
        ...existingProduct.toObject(),
        ...req.body,
        name: nextName,
        sku: nextSku,
        categories: normalizeCategories(
          req.body.categories ?? existingProduct.categories,
          req.body.category ?? existingProduct.category,
        ),
      },
      req.params.id,
    );

    const collision = await validatePresentationCollisions(
      tenantId,
      payload.presentations,
      req.params.id,
    );
    if (collision) {
      return sendError(res, {
        status: 409,
        code: "PRODUCT_ALREADY_EXISTS",
        message: collision.message,
      });
    }

    const updatedProduct = await Product.findOneAndUpdate(
      { _id: req.params.id, tenant: tenantId, isActive: { $ne: false } },
      payload,
      { returnDocument: "after" },
    );
    if (!updatedProduct) {
      return sendError(res, {
        status: 404,
        code: "PRODUCT_NOT_FOUND",
        message: "Producto no encontrado",
      });
    }
    await createAndDispatchNotification({
      userId: req.user?._id,
      type: "info",
      title: "Producto actualizado",
      message: `Se actualizó ${updatedProduct.name}.`,
      metadata: { productId: updatedProduct._id },
    });
    res.json(updatedProduct);
  } catch (error) {
    return sendDuplicateOrServerError(res, error, "Error al actualizar el producto");
  }
};

// Moves a product's stock to newStock and records the difference in the same transaction: AJUSTE when it
// goes up, SALIDA when it goes down. The central deposit moves with it, so the place totals keep matching.
const applyStockChange = async ({ tenantId, product, newStock, reason }) => {
  const delta = newStock - product.stock;
  if (delta === 0) return;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await Product.updateOne({ _id: product._id, tenant: tenantId }, { $set: { stock: newStock } }, { session });
      const centralDepositId = await ensureCentralDeposit(tenantId);
      await adjustLocationStock({ tenantId, locationId: centralDepositId, productId: product._id, delta, session });
      await StockMovement.create(
        [
          {
            tenant: tenantId,
            product: product._id,
            type: delta > 0 ? "AJUSTE" : "SALIDA",
            quantity: Math.abs(delta),
            stockBefore: product.stock,
            stockAfter: newStock,
            reason,
            source: "Sistema",
          },
        ],
        { session, ordered: true },
      );
    });
  } finally {
    await session.endSession();
  }
};

// Eliminar un producto. A deactivated product holds no stock: its total and every place row go to zero,
// and the units it had are recorded as a SALIDA so the loss stays traceable.
exports.deleteProduct = async (req, res) => {
  const tenantId = req.user?.tenant;
  const session = await mongoose.startSession();
  let sessionClosed = false;
  try {
    session.startTransaction();
    const before = await Product.findOneAndUpdate(
      { _id: req.params.id, tenant: tenantId, isActive: { $ne: false } },
      { isActive: false, deletedAt: new Date(), stock: 0 },
      { returnDocument: "before", session },
    );
    if (!before) {
      await session.abortTransaction();
      session.endSession();
      sessionClosed = true;
      return sendError(res, {
        status: 404,
        code: "PRODUCT_NOT_FOUND",
        message: "Producto no encontrado",
      });
    }

    // One SALIDA per place that held stock, so each place's history adds up to what it lost.
    const rows = await LocationStock.find({ tenant: tenantId, product: before._id, stock: { $gt: 0 } })
      .session(session)
      .lean();
    const places = await Location.find({ _id: { $in: rows.map((row) => row.location) } })
      .select("name")
      .session(session)
      .lean();
    const nameOf = new Map(places.map((place) => [String(place._id), place.name]));
    let running = before.stock;
    const losses = [];
    for (const row of rows) {
      losses.push({
        tenant: tenantId,
        product: before._id,
        type: "SALIDA",
        quantity: row.stock,
        stockBefore: running,
        stockAfter: running - row.stock,
        fromLocation: row.location,
        reason: `Producto desactivado: stock dado de baja en ${nameOf.get(String(row.location)) || "lugar"}`,
        source: "Dashboard",
      });
      running -= row.stock;
    }
    // Stock the places did not account for (should not happen) is still recorded as one exit.
    if (running > 0) {
      losses.push({
        tenant: tenantId,
        product: before._id,
        type: "SALIDA",
        quantity: running,
        stockBefore: running,
        stockAfter: 0,
        reason: "Producto desactivado: stock sin lugar dado de baja",
        source: "Dashboard",
      });
    }
    if (losses.length > 0) {
      await StockMovement.create(losses, { session, ordered: true });
    }
    await LocationStock.updateMany(
      { tenant: tenantId, product: before._id, stock: { $ne: 0 } },
      { $set: { stock: 0 } },
      { session },
    );

    await session.commitTransaction();
    session.endSession();
    sessionClosed = true;

    await createAndDispatchNotification({
      userId: req.user?._id,
      type: "warning",
      title: "Producto desactivado",
      message: `Se desactivó ${before.name}.`,
      metadata: { productId: before._id },
    });
    res.json({ message: "Producto desactivado correctamente" });
  } catch (error) {
    if (!sessionClosed) {
      try {
        await session.abortTransaction();
      } catch {
        // Nothing to undo: the transaction never started.
      }
      session.endSession();
    }
    return handleServerError(res, error, "Error al desactivar el producto");
  }
};

// Importar productos desde array (procesado desde XLSX en frontend)
// A blank or missing stock cell means "leave the stock alone" (undefined); a number is applied as written;
// anything else is NaN and the row is rejected, instead of silently becoming 0.
const parseStockCell = (value) => {
  const text = value?.toString().trim();
  if (!text) return undefined;
  const number = Number(text);
  return Number.isFinite(number) ? number : NaN;
};

exports.importProducts = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const { products: rawProducts } = req.body;

    if (!Array.isArray(rawProducts) || rawProducts.length === 0) {
      return sendError(res, { status: 400, code: "INVALID_INPUT", message: "Debe enviar un array de productos" });
    }

    if (rawProducts.length > 500) {
      return sendError(res, { status: 400, code: "TOO_MANY_PRODUCTS", message: "Máximo 500 productos por importación" });
    }

    const results = { created: 0, updated: 0, skipped: 0, errors: [] };
    const blockStockEntry = await purchasesOwnStock(tenantId);

    for (let i = 0; i < rawProducts.length; i++) {
      try {
        const row = rawProducts[i];
        if (!row.name || !row.name.toString().trim()) {
          results.errors.push({ row: i + 1, message: "El nombre es obligatorio" });
          continue;
        }

        const normalizedName = row.name.toString().trim();
        const normalizedSku = row.sku?.trim() ? row.sku.trim().toUpperCase().replace(/\s+/g, "-") : null;

        // Build product payload
        const payload = {
          tenant: tenantId,
          name: normalizedName,
          sku: normalizedSku || undefined,
          barcode: row.codigo_barras?.toString().trim().toUpperCase(),
          description: row.descripcion?.toString().trim(),
          price: parseFloat(row.precio_base) || 0,
          costPrice: parseFloat(row.precio_costo) || undefined,
          stock: parseStockCell(row.stock_actual),
          minStock: parseFloat(row.stock_minimo) || 0,
          category: row.categoria?.toString().trim(),
          unitOfMeasure: row.unidad_medida?.toString().trim() || "unidad",
          type: row.tipo === "materia_prima" ? "raw_material" : row.tipo === "terminado" ? "finished" : "both",
          priceTiers: {
            retail: parseFloat(row.precio_minorista) || null,
            wholesale: parseFloat(row.precio_mayorista) || null,
            distributor: parseFloat(row.precio_distribuidor) || null,
          },
          isActive: true,
        };

        // Build presentation if present
        if (row.presentacion_nombre?.toString().trim()) {
          const presCost = parseFloat(row.presentacion_costo) || undefined;
          const presMarkup = parseFloat(row.presentacion_markup) || undefined;
          const pres = {
            name: row.presentacion_nombre.toString().trim(),
            price: (presCost && presMarkup ? presCost * (1 + presMarkup / 100) : parseFloat(row.presentacion_precio)) || 0,
            cost: presCost || undefined,
            equivalentQty: parseFloat(row.presentacion_unidades) || 1,
            unitOfMeasure: row.presentacion_unidad_medida?.toString().trim() || payload.unitOfMeasure,
            sku: row.presentacion_sku?.toString().trim().toUpperCase(),
          };
          payload.presentations = [pres];
        }

        if (Number.isNaN(payload.stock)) {
          results.errors.push({ row: i + 1, message: "stock_actual debe ser un número" });
          continue;
        }

        // Clean undefined keys
        Object.keys(payload).forEach(k => payload[k] === undefined && delete payload[k]);

        // Look for existing product by SKU or name
        const existing = await Product.findOne({
          tenant: tenantId,
          isActive: { $ne: false },
          $or: [
            ...(normalizedSku ? [{ sku: normalizedSku }] : []),
            ...(!normalizedSku ? [{ name: normalizedName }] : []),
          ],
        });

        if (blockStockEntry && payload.stock > (existing?.stock ?? 0)) {
          results.errors.push({ row: i + 1, message: STOCK_ENTRY_MESSAGE });
          continue;
        }

        if (existing) {
          // Update existing product (merge fields)
          const updateFields = {};
          if (payload.price) updateFields.price = payload.price;
          if (payload.costPrice) updateFields.costPrice = payload.costPrice;
          if (payload.minStock) updateFields.minStock = payload.minStock;
          if (payload.category) updateFields.category = payload.category;
          if (payload.description) updateFields.description = payload.description;
          if (payload.barcode) updateFields.barcode = payload.barcode;
          if (payload.unitOfMeasure) updateFields.unitOfMeasure = payload.unitOfMeasure;
          if (payload.type) updateFields.type = payload.type;
          if (payload.priceTiers?.retail || payload.priceTiers?.wholesale || payload.priceTiers?.distributor) {
            updateFields.priceTiers = {
              ...(existing.priceTiers?.retail ? { retail: existing.priceTiers.retail } : {}),
              ...(payload.priceTiers?.retail ? { retail: payload.priceTiers.retail } : {}),
              ...(existing.priceTiers?.wholesale ? { wholesale: existing.priceTiers.wholesale } : {}),
              ...(payload.priceTiers?.wholesale ? { wholesale: payload.priceTiers.wholesale } : {}),
              ...(existing.priceTiers?.distributor ? { distributor: existing.priceTiers.distributor } : {}),
              ...(payload.priceTiers?.distributor ? { distributor: payload.priceTiers.distributor } : {}),
            };
          }

          // Add presentation to existing product if provided
          if (payload.presentations?.length > 0) {
            const pres = payload.presentations[0];
            const existingPresIdx = existing.presentations.findIndex(
              p => p.name?.toLowerCase() === pres.name?.toLowerCase()
            );
            if (existingPresIdx >= 0) {
              // Update existing presentation
              const updatePres = {};
              if (pres.price) updatePres[`presentations.${existingPresIdx}.price`] = pres.price;
              if (pres.cost !== undefined) updatePres[`presentations.${existingPresIdx}.cost`] = pres.cost;
              if (pres.equivalentQty) updatePres[`presentations.${existingPresIdx}.equivalentQty`] = pres.equivalentQty;
              if (pres.unitOfMeasure) updatePres[`presentations.${existingPresIdx}.unitOfMeasure`] = pres.unitOfMeasure;
              if (pres.sku) updatePres[`presentations.${existingPresIdx}.sku`] = pres.sku;
              if (Object.keys(updatePres).length > 0) {
                await Product.updateOne({ _id: existing._id }, { $set: updatePres });
              }
            } else {
              // Add new presentation
              await Product.updateOne(
                { _id: existing._id },
                { $push: { presentations: pres } }
              );
            }
          }

          await Product.updateOne({ _id: existing._id }, { $set: updateFields });
          if (payload.stock !== undefined) {
            await applyStockChange({
              tenantId,
              product: existing,
              newStock: payload.stock,
              reason: "Importación CSV: ajuste de stock",
            });
          }
          results.updated++;
        } else {
          // Create new product
          const newProduct = new Product({ ...payload, stock: 0 });
          await newProduct.save();
          if (payload.stock > 0) {
            await applyStockChange({
              tenantId,
              product: newProduct,
              newStock: payload.stock,
              reason: "Importación CSV: stock inicial",
            });
          }
          results.created++;
        }
      } catch (err) {
        results.errors.push({ row: i + 1, message: err.message });
      }
    }

    return res.json(results);
  } catch (error) {
    return handleServerError(res, error, "Error al importar productos");
  }
};

// Totals per product family (group). Sucursal users do not see tenant-wide stock totals.
exports.getProductGroups = async (req, res) => {
  try {
    if (hidesCost(req)) {
      return sendError(res, { status: 403, code: "FORBIDDEN", message: "Sin acceso a los totales de productos." });
    }
    const tenantId = req.user?.tenant;
    const rows = await Product.aggregate([
      { $match: { tenant: tenantId, isActive: { $ne: false }, group: { $nin: [null, ""] } } },
      { $group: { _id: "$group", products: { $sum: 1 }, totalStock: { $sum: "$stock" } } },
      { $sort: { _id: 1 } },
    ]);
    res.json({
      groups: rows.map((row) => ({ group: row._id, products: row.products, totalStock: row.totalStock })),
    });
  } catch (error) {
    return handleServerError(res, error, "Error al calcular los grupos de productos");
  }
};
