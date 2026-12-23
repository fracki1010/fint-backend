const SystemConfig = require("../models/systemConfig.model");
const { COMPLEMENTS, APP_BASE } = require("../config/complementConfig");
const { handleServerError } = require("../utils/http");

/**
 * Default descriptions (fallback cuando no hay override en BD)
 */
const DEFAULT_DESCRIPTIONS = {
  expansion:
    "Eliminá los límites de productos y ventas mensuales. Ideal para negocios en crecimiento que necesitan escalar sin restricciones.",
  team_10:
    "Agregá hasta 10 usuarios con roles diferenciados (admin, ventas, depósito, contabilidad). Perfecto para equipos en crecimiento.",
  team_unlimited:
    "Usuarios ilimitados con roles personalizables. Para empresas grandes con equipos distribuidos.",
  financiero:
    "Panel visual con los números de caja, comparación de ventas contra compras y alertas cuando algo se sale de lo normal.",
  contabilidad:
    "Libros de IVA automáticos (ventas y compras), exportación para tu contador y registros contables.",
  bom:
    "Armá productos a partir de sus ingredientes. Calcula el costo teórico y el consumo de materiales.",
  produccion:
    "Registrá órdenes de producción, descontá los ingredientes del stock automáticamente y seguí cada lote.",
  api:
    "Permite conectar Fint con otros programas de tu negocio. Incluye documentación para desarrolladores.",
  reportes:
    "Reportes personalizables por fecha, producto, vendedor y estado. Exportación a Excel y PDF.",
  listas_precios:
    "Hasta 5 listas de precios diferenciadas. Asignación automática por cliente (mayoristas, minoristas, etc.).",
  multi_location:
    "Stock por depósito y por local o sucursal. Cada usuario ve solo su lugar y el dueño ve todo, con transferencias desde el depósito central.",
  centros_costo:
    "Agrupá los gastos por área o actividad, mirá la rentabilidad por producto y cómo se reparten los costos.",
  conciliacion:
    "Compara automáticamente los movimientos de tu banco con los de la app. Podés importar el resumen del banco.",
  whatsapp:
    "Conectá un número de WhatsApp y dejá que un agente con IA sea tu nuevo asistente personal. El asistente puede consultar stock, precios, tomar pedidos y responder preguntas frecuentes 24/7 sin intervención humana.",
  combos:
    "Armá combos de productos que se venden juntos, con precio propio. Se registran como una línea de venta.",
  proveedores:
    "Cargá proveedores, órdenes de compra y recepciones de mercadería. El stock entra solo por compras y llevás la cuenta corriente de cada proveedor.",
  presupuestos:
    "Creá presupuestos para tus clientes y seguí cada uno: enviado, aceptado o rechazado.",
  bancos:
    "Administrá tus cuentas bancarias y tu tesorería, con sus movimientos y saldos.",
};

const DESCRIPTIONS_LABELS = {
  expansion: "Expansión de Límites",
  team_10: "Equipo de hasta 10 usuarios",
  team_unlimited: "Equipo ilimitado",
  financiero: "Panel Financiero",
  contabilidad: "Contabilidad",
  bom: "Lista de Materiales",
  produccion: "Módulo de Producción",
  api: "Conexión con otros sistemas",
  reportes: "Reportes Avanzados",
  listas_precios: "Múltiples Listas de Precios",
  multi_location: "Múltiples Lugares",
  centros_costo: "Centros de Costo",
  conciliacion: "Conciliación Bancaria",
  whatsapp: "Asistente por WhatsApp",
};

/**
 * @desc    Get complement catalog (prices, descriptions, names)
 * @route   GET /api/complements/catalog
 * @access  Public (authenticated)
 */
const getCatalog = async (req, res) => {
  try {
    const config = await SystemConfig.findOne({ key: "global" }).lean();
    const overrides = config?.complementPricing || {};
    const descOverrides = config?.complementDescriptions || {};
    const appBasePrice = config?.appBasePrice || APP_BASE.price;

    const complements = Object.entries(COMPLEMENTS).map(([id, comp]) => ({
      id,
      name: DESCRIPTIONS_LABELS[id] || comp.name,
      price: overrides[id] !== undefined ? overrides[id] : comp.price,
      description: descOverrides[id] || DEFAULT_DESCRIPTIONS[id] || "",
      features: comp.features || [],
    }));

    return res.json({
      success: true,
      appBasePrice,
      complements,
    });
  } catch (error) {
    return handleServerError(res, error, "Error al obtener catálogo");
  }
};

module.exports = { getCatalog };
