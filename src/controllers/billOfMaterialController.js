const mongoose = require("mongoose");

const BillOfMaterial = require("../models/billOfMaterial.model");
const ProductionLog = require("../models/productionLog.model");
const { Product } = require("../models/product.model");
const StockMovement = require("../models/stockMovement.model");
const { sendError, handleServerError } = require("../utils/http");
const { notifyLowStock } = require("../utils/stockAlerts");
const { ensureCentralDeposit, adjustLocationStock } = require("../services/stockLocationService");

const POPULATE_BOM = [
  { path: "product", select: "name sku unitOfMeasure presentations" },
  { path: "ingredients.product", select: "name sku unitOfMeasure stock costPrice minStock presentations" },
];

exports.getBillOfMaterials = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const includeInactive = req.query.includeInactive === "true";
    const filter = includeInactive
      ? { tenant: tenantId }
      : { tenant: tenantId, isActive: { $ne: false } };

    const boms = await BillOfMaterial.find(filter)
      .populate(POPULATE_BOM)
      .sort({ name: 1 });

    return res.json(boms);
  } catch (error) {
    return handleServerError(res, error, "Error al obtener listas de materiales");
  }
};

exports.getBillOfMaterialById = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const bom = await BillOfMaterial.findOne({
      _id: req.params.id,
      tenant: tenantId,
      isActive: { $ne: false },
    }).populate(POPULATE_BOM);

    if (!bom) {
      return sendError(res, {
        status: 404,
        code: "BOM_NOT_FOUND",
        message: "Lista de materiales no encontrada",
      });
    }

    return res.json(bom);
  } catch (error) {
    return handleServerError(res, error, "Error al obtener lista de materiales");
  }
};

exports.createBillOfMaterial = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const name = req.body.name?.toString().trim();

    if (!name) {
      return sendError(res, {
        status: 400,
        code: "VALIDATION_ERROR",
        message: "El nombre es requerido.",
      });
    }

    const duplicated = await BillOfMaterial.findOne({ tenant: tenantId, name });
    if (duplicated) {
      return sendError(res, {
        status: 409,
        code: "BOM_ALREADY_EXISTS",
        message: "Ya existe una lista de materiales con ese nombre.",
      });
    }

    const ingredients = (req.body.ingredients || []).map((ing) => ({
      product: ing.product || ing.productItemId || null,
      presentationId: ing.presentationId || null,
      quantity: ing.quantity,
    }));

    const created = await BillOfMaterial.create({
      tenant: tenantId,
      name,
      product: req.body.productId || null,
      presentationId: req.body.presentationId || null,
      yieldQuantity: req.body.yieldQuantity || 1,
      ingredients,
      notes: req.body.notes || "",
      isActive: true,
      deletedAt: null,
    });

    await created.populate(POPULATE_BOM);

    return res.status(201).json(created);
  } catch (error) {
    return handleServerError(res, error, "Error al crear lista de materiales");
  }
};

exports.updateBillOfMaterial = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const bom = await BillOfMaterial.findOne({
      _id: req.params.id,
      tenant: tenantId,
      isActive: { $ne: false },
    });

    if (!bom) {
      return sendError(res, {
        status: 404,
        code: "BOM_NOT_FOUND",
        message: "Lista de materiales no encontrada",
      });
    }

    const nextName = req.body.name?.toString().trim() || bom.name;

    if (nextName !== bom.name) {
      const duplicated = await BillOfMaterial.findOne({
        tenant: tenantId,
        name: nextName,
        _id: { $ne: bom._id },
      });
      if (duplicated) {
        return sendError(res, {
          status: 409,
          code: "BOM_ALREADY_EXISTS",
          message: "Ya existe otra lista de materiales con ese nombre.",
        });
      }
    }

    const updatedIngredients = req.body.ingredients
      ? req.body.ingredients.map((ing) => ({
          product: ing.product || ing.productItemId || null,
          presentationId: ing.presentationId || null,
          quantity: ing.quantity,
        }))
      : bom.ingredients;

    Object.assign(bom, {
      name: nextName,
      product:
        req.body.productId !== undefined
          ? req.body.productId || null
          : bom.product,
      presentationId:
        req.body.presentationId !== undefined
          ? req.body.presentationId || null
          : bom.presentationId,
      yieldQuantity: req.body.yieldQuantity ?? bom.yieldQuantity,
      ingredients: updatedIngredients,
      notes: req.body.notes ?? bom.notes,
    });

    await bom.save();
    await bom.populate(POPULATE_BOM);

    return res.json(bom);
  } catch (error) {
    return handleServerError(res, error, "Error al actualizar lista de materiales");
  }
};

exports.deleteBillOfMaterial = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const bom = await BillOfMaterial.findOneAndUpdate(
      { _id: req.params.id, tenant: tenantId, isActive: { $ne: false } },
      { isActive: false, deletedAt: new Date() },
      { new: true },
    );

    if (!bom) {
      return sendError(res, {
        status: 404,
        code: "BOM_NOT_FOUND",
        message: "Lista de materiales no encontrada",
      });
    }

    return res.json({ message: "Lista de materiales eliminada", bom });
  } catch (error) {
    return handleServerError(res, error, "Error al eliminar lista de materiales");
  }
};

exports.produceBillOfMaterial = async (req, res) => {
  const session = await mongoose.startSession();
  let result = null;
  let businessError = null;
  const lowStockAlerts = [];

  try {
    await session.withTransaction(async () => {
      const tenantId = req.user?.tenant;
      const batches = Math.max(1, Number(req.body.quantity) || 1);
      const notes = req.body.notes?.toString().trim() || "";

      const bom = await BillOfMaterial.findOne({
        _id: req.params.id,
        tenant: tenantId,
        isActive: { $ne: false },
      })
        .populate("ingredients.product")
        .session(session);

      if (!bom) {
        businessError = {
          status: 404,
          code: "BOM_NOT_FOUND",
          message: "Lista de materiales no encontrada",
        };
        throw new Error("BOM_NOT_FOUND");
      }

      // Check stock availability per product: lines that share a product add up to one need
      const neededByProduct = new Map();
      for (const ing of bom.ingredients) {
        if (!ing.product) continue;
        const key = String(ing.product._id);
        neededByProduct.set(key, (neededByProduct.get(key) || 0) + ing.quantity * batches);
      }

      const shortages = [];
      const reported = new Set();
      for (const ing of bom.ingredients) {
        if (!ing.product) continue;
        const key = String(ing.product._id);
        const needed = neededByProduct.get(key);
        if (ing.product.stock < needed && !reported.has(key)) {
          reported.add(key);
          shortages.push({
            supplyName: ing.product.name || "Producto desconocido",
            needed,
            available: ing.product.stock,
            unit: ing.product.unitOfMeasure || "",
          });
        }
      }

      if (shortages.length > 0) {
        businessError = {
          status: 422,
          code: "INSUFFICIENT_STOCK",
          message: "Stock insuficiente para producir",
          details: { shortages },
        };
        throw new Error("INSUFFICIENT_STOCK");
      }

      const unitsProduced = bom.yieldQuantity * batches;
      // Stock moves through the central deposit, so the place totals keep matching the product total
      // (the same rule as manual ENTRADA/SALIDA movements).
      const centralDepositId = await ensureCentralDeposit(tenantId);

      // Deduct each ingredient: product total, central deposit and one SALIDA movement per line.
      // shortcut: ingredient presentationId is ignored, quantities are taken in the product's unit;
      // upgrade when presentations carry a unit ratio.
      for (const ing of bom.ingredients) {
        if (!ing.product) continue;
        const needed = ing.quantity * batches;

        // Re-fetch within the session: a product repeated in several lines sees the earlier deduction
        const productDoc = await Product.findOne({ _id: ing.product._id, tenant: tenantId }).session(session);
        if (!productDoc) throw new Error("PRODUCT_NOT_FOUND");

        const stockBefore = productDoc.stock;
        const stockAfter = stockBefore - needed;
        productDoc.stock = stockAfter;
        await productDoc.save({ session });

        try {
          await adjustLocationStock({
            tenantId,
            locationId: centralDepositId,
            productId: productDoc._id,
            delta: -needed,
            session,
          });
        } catch (error) {
          if (error.code !== "INSUFFICIENT_LOCATION_STOCK") throw error;
          businessError = {
            status: 422,
            code: "INSUFFICIENT_STOCK",
            message: "Stock insuficiente en el depósito central para producir",
            details: {
              shortages: [{ supplyName: productDoc.name || "Producto desconocido", needed, unit: productDoc.unitOfMeasure || "" }],
            },
          };
          throw error;
        }

        if (productDoc.minStock > 0 && stockAfter <= productDoc.minStock) {
          lowStockAlerts.push({
            _id: productDoc._id,
            name: productDoc.name,
            unit: productDoc.unitOfMeasure || "",
            currentStock: stockAfter,
            minStock: productDoc.minStock,
          });
        }

        await StockMovement.create(
          [
            {
              tenant: tenantId,
              product: productDoc._id,
              type: "SALIDA",
              quantity: needed,
              stockBefore,
              stockAfter,
              reason: `Producción: ${bom.name}${notes ? ` — ${notes}` : ""}`,
              source: "Sistema",
            },
          ],
          { session },
        );
      }

      // If linked to a product: add the yield to its total, the central deposit and the history
      if (bom.product) {
        const totalIngredientCost = bom.ingredients.reduce((sum, ing) => {
          const cost = ing.product?.costPrice ?? 0;
          return sum + ing.quantity * cost;
        }, 0);
        const costPerUnit = bom.yieldQuantity > 0 ? totalIngredientCost / bom.yieldQuantity : 0;

        const updatePayload = { $inc: { stock: unitsProduced } };
        if (costPerUnit > 0) updatePayload.$set = { costPrice: costPerUnit };

        // returnDocument: "before" returns the stock before the yield, for the movement's before/after
        const finished = await Product.findOneAndUpdate(
          { _id: bom.product, tenant: tenantId },
          updatePayload,
          { session, returnDocument: "before" },
        );
        if (!finished) throw new Error("PRODUCT_NOT_FOUND");

        await adjustLocationStock({
          tenantId,
          locationId: centralDepositId,
          productId: finished._id,
          delta: unitsProduced,
          session,
        });

        await StockMovement.create(
          [
            {
              tenant: tenantId,
              product: finished._id,
              type: "ENTRADA",
              quantity: unitsProduced,
              stockBefore: finished.stock,
              stockAfter: finished.stock + unitsProduced,
              reason: `Producción: ${bom.name}${notes ? ` — ${notes}` : ""}`,
              source: "Sistema",
            },
          ],
          { session },
        );
      }

      await ProductionLog.create(
        [
          {
            tenant: tenantId,
            recipe: bom._id,
            recipeName: bom.name,
            batchesProduced: batches,
            unitsProduced,
            notes,
            producedBy: req.user?._id || null,
          },
        ],
        { session },
      );

      result = {
        billOfMaterial: { _id: bom._id, name: bom.name },
        batchesProduced: batches,
        unitsProduced,
        ingredientsUsed: bom.ingredients.length,
      };
    });
  } catch (error) {
    if (businessError) return sendError(res, businessError);
    return handleServerError(res, error, "Error al producir");
  } finally {
    await session.endSession();
  }

  // Fire-and-forget alerts after transaction commits
  if (req.user?._id && lowStockAlerts.length > 0) {
      for (const prod of lowStockAlerts) {
        notifyLowStock(req.user._id, prod).catch(() => {});
    }
  }

  return res.json(result);
};

exports.getProductionLogs = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const page = Math.max(1, Number(req.query.page) || 1);
    const billOfMaterialId = req.query.billOfMaterialId;

    const filter = { tenant: tenantId };
    if (billOfMaterialId) filter.recipe = billOfMaterialId;

    const logs = await ProductionLog.find(filter)
      .sort({ createdAt: -1 })
      .limit(limit)
      .skip((page - 1) * limit);

    return res.json(logs);
  } catch (error) {
    return handleServerError(res, error, "Error al obtener historial de producción");
  }
};

exports.getBillOfMaterialProductionLogs = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const logs = await ProductionLog.find({
      tenant: tenantId,
      recipe: req.params.id,
    })
      .sort({ createdAt: -1 })
      .limit(30);

    return res.json(logs);
  } catch (error) {
    return handleServerError(res, error, "Error al obtener historial de la lista de materiales");
  }
};
