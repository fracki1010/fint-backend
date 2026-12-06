const mongoose = require("mongoose");

const User = require("../models/user.model");
const Location = require("../models/location.model");
const CommissionPayment = require("../models/commissionPayment.model");
const { summarizeSellerCommission, toCents } = require("../services/memberCommissionService");
const { sendError, handleServerError } = require("../utils/http");

const MAX_NOTE_LENGTH = 200;
const HISTORY_LIMIT = 200;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
// Payments are filtered by the calendar day they were made in the business's time zone.
const BUSINESS_TIMEZONE = "America/Argentina/Buenos_Aires";

const findSeller = (tenantId, id) => User.findOne({ _id: id, tenant: tenantId }).lean();

// GET /api/team/:id/commissions
exports.getMemberCommissions = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const member = await findSeller(tenantId, req.params.id);

    if (!member) {
      return sendError(res, { status: 404, code: "USER_NOT_FOUND", message: "Usuario no encontrado" });
    }

    const [location, summary] = await Promise.all([
      member.location
        ? Location.findOne({ _id: member.location, tenant: tenantId }).select("name").lean()
        : null,
      summarizeSellerCommission({ tenantId, sellerId: member._id }),
    ]);

    return res.json({
      member: {
        _id: member._id,
        fullName: member.fullName,
        email: member.email,
        role: member.role,
        isActive: member.isActive,
        commissionPercent: member.commissionPercent ?? 0,
        location: location ? { _id: location._id, name: location.name } : null,
      },
      summary,
    });
  } catch (error) {
    return handleServerError(res, error, "Error al obtener comisiones del miembro");
  }
};

// GET /api/team/:id/commission-payments?from=YYYY-MM-DD&to=YYYY-MM-DD
exports.listMemberCommissionPayments = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const { from, to } = req.query;

    if ((from && !DAY.test(from)) || (to && !DAY.test(to))) {
      return sendError(res, { status: 400, code: "INVALID_DATE", message: "Las fechas deben tener formato AAAA-MM-DD." });
    }

    const member = await findSeller(tenantId, req.params.id);
    if (!member) {
      return sendError(res, { status: 404, code: "USER_NOT_FOUND", message: "Usuario no encontrado" });
    }

    const dayRange = {};
    if (from) dayRange.$gte = from;
    if (to) dayRange.$lte = to;

    const payments = await CommissionPayment.aggregate([
      { $match: { tenant: new mongoose.Types.ObjectId(tenantId), seller: member._id } },
      {
        $addFields: {
          day: { $dateToString: { format: "%Y-%m-%d", date: "$paidAt", timezone: BUSINESS_TIMEZONE } },
        },
      },
      ...(Object.keys(dayRange).length ? [{ $match: { day: dayRange } }] : []),
      { $sort: { paidAt: -1 } },
      { $limit: HISTORY_LIMIT },
      { $project: { _id: 1, amount: 1, note: 1, paidAt: 1, day: 1 } },
    ]);

    const total = toCents(payments.reduce((sum, p) => sum + p.amount, 0));
    return res.json({ payments, total });
  } catch (error) {
    return handleServerError(res, error, "Error al obtener los pagos de comisión");
  }
};

// POST /api/team/:id/commission-payments  { amount, note? }
exports.createMemberCommissionPayment = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const member = await findSeller(tenantId, req.params.id);

    if (!member) {
      return sendError(res, { status: 404, code: "USER_NOT_FOUND", message: "Usuario no encontrado" });
    }
    if (member.role !== "sucursal") {
      return sendError(res, {
        status: 400,
        code: "NOT_A_SELLER",
        message: "Solo los vendedores de sucursal tienen comisión.",
      });
    }

    const amount = toCents(req.body.amount);
    if (!(amount >= 0.01)) {
      return sendError(res, { status: 400, code: "INVALID_AMOUNT", message: "El monto debe ser mayor a 0." });
    }

    const note = typeof req.body.note === "string" ? req.body.note.trim().slice(0, MAX_NOTE_LENGTH) : "";

    const { balance } = await summarizeSellerCommission({ tenantId, sellerId: member._id });
    if (amount > balance) {
      return sendError(res, {
        status: 400,
        code: "PAYMENT_EXCEEDS_BALANCE",
        message: "El pago supera la comisión pendiente.",
      });
    }

    const payment = await CommissionPayment.create({
      tenant: tenantId,
      seller: member._id,
      amount,
      note,
      createdBy: req.user?._id ?? null,
    });

    return res.status(201).json(payment);
  } catch (error) {
    return handleServerError(res, error, "Error al registrar el pago de comisión");
  }
};
