const nodemailer = require("nodemailer");
const { logError } = require("../utils/logger");

// Cargar dotenv como fallback por si el entry point no lo hizo
if (!process.env.SMTP_HOST) {
  require("dotenv").config();
}

const isProduction = () => process.env.NODE_ENV === "production";

function getTransporter() {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;

  if (!host || !user || !pass) {
    return null;
  }

  return nodemailer.createTransport({
    host,
    port: parseInt(process.env.SMTP_PORT || "587", 10),
    secure: process.env.SMTP_SECURE === "true",
    auth: { user, pass },
    tls: {
      rejectUnauthorized: false,
    },
  });
}

function buildWelcomeEmail({ businessName, adminName, email, tempPassword, plan, complements = [], trialEndsAt }) {
  const planLabel = "Edición estándar";
  const complementLabels = complements.length > 0
    ? complements.map((c) => c.name || c).join(", ")
    : null;
  const trialDate = trialEndsAt ? new Date(trialEndsAt).toLocaleDateString("es-AR") : "";

  const subject = `Bienvenido a Fint Suite — Tu cuenta está lista`;

  const html = `
<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Bienvenido a Fint Suite</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 0; }
    .container { max-width: 560px; margin: 0 auto; padding: 40px 24px; }
    .logo { text-align: center; margin-bottom: 32px; }
    .logo h1 { color: #3b82f6; font-size: 28px; margin: 0; }
    .card { background: #1e293b; border-radius: 16px; padding: 32px; border: 1px solid rgba(255,255,255,0.08); }
    .title { font-size: 22px; font-weight: 700; margin: 0 0 8px; color: #f8fafc; }
    .subtitle { font-size: 14px; color: #94a3b8; margin: 0 0 24px; }
    .field { margin-bottom: 16px; }
    .field-label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: #64748b; margin: 0 0 4px; }
    .field-value { font-size: 15px; color: #f1f5f9; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #0f172a; padding: 10px 14px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.06); }
    .plan-badge { display: inline-block; background: rgba(59,130,246,0.12); color: #60a5fa; padding: 4px 12px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .btn { display: inline-block; background: #3b82f6; color: #fff; text-decoration: none; padding: 12px 24px; border-radius: 12px; font-size: 14px; font-weight: 700; margin-top: 8px; }
    .footer { text-align: center; margin-top: 32px; font-size: 12px; color: #64748b; }
    .trial { background: rgba(234,179,8,0.08); border: 1px solid rgba(234,179,8,0.18); color: #fbbf24; padding: 12px 16px; border-radius: 10px; font-size: 13px; margin-top: 16px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="logo">
      <h1>Fint Suite</h1>
    </div>
    <div class="card">
      <p class="title">¡Hola, ${adminName}!</p>
      <p class="subtitle">Tu cuenta para <strong>${businessName}</strong> ha sido creada exitosamente.</p>

      <div style="margin-bottom: 20px;">
        <span class="plan-badge">${planLabel}</span>
        ${complementLabels ? `<span class="plan-badge" style="margin-left: 8px; background: rgba(16,185,129,0.12); color: #34d399;">+ ${complementLabels}</span>` : ""}
      </div>

      <div class="field">
        <p class="field-label">Email de acceso</p>
        <p class="field-value">${email}</p>
      </div>

      ${tempPassword ? `
      <div class="field">
        <p class="field-label">Contraseña temporal</p>
        <p class="field-value">${tempPassword}</p>
      </div>
      ` : ""}

      ${trialDate ? `
      <div class="trial">
        Tu período de prueba es de 14 días y finaliza el <strong>${trialDate}</strong>.
      </div>
      ` : ""}

      <p style="font-size: 13px; color: #94a3b8; margin-top: 20px;">
        Te recomendamos cambiar tu contraseña al iniciar sesión por primera vez.
      </p>
    </div>
    <div class="footer">
      <p>Si tenés alguna duda, respondé a este email o contactanos por WhatsApp.</p>
      <p style="margin-top: 8px;">© Fint Suite</p>
    </div>
  </div>
</body>
</html>
  `.trim();

  const text = `
Bienvenido a Fint Suite

Hola ${adminName},
Tu cuenta para ${businessName} ha sido creada exitosamente.

Plan: ${planLabel}${complementLabels ? ` + ${complementLabels}` : ""}
Email: ${email}
${tempPassword ? `Contraseña temporal: ${tempPassword}` : ""}
${trialDate ? `Período de prueba hasta: ${trialDate}` : ""}

Te recomendamos cambiar tu contraseña al iniciar sesión.

© Fint Suite
  `.trim();

  return { subject, html, text };
}

async function sendEmail({ to, subject, html, text }) {
  const transporter = getTransporter();

  if (!transporter) {
    const reason = [
      !process.env.SMTP_HOST && "SMTP_HOST missing",
      !process.env.SMTP_USER && "SMTP_USER missing",
      !process.env.SMTP_PASS && "SMTP_PASS missing",
    ].filter(Boolean).join(", ");
    console.log("[EMAIL] No SMTP configured:", reason || "unknown");
    console.log("[EMAIL] Email would be sent to:", to, "| Subject:", subject);
    throw new Error(`SMTP not configured: ${reason}`);
  }

  // Always use support email as sender to maintain sender reputation and avoid spam
  const senderEmail = process.env.SUPPORT_EMAIL || process.env.EMAIL_FROM || "noreply@padexa.online";
  const senderName = process.env.EMAIL_FROM_NAME || "Fint Suite";

  try {
    const info = await transporter.sendMail({
      from: `"${senderName}" <${senderEmail}>`,
      replyTo: process.env.EMAIL_REPLY_TO || senderEmail,
      to,
      subject,
      text,
      html,
      headers: {
        "X-Mailer": "Fint Suite",
        "List-Unsubscribe": `<mailto:unsubscribe@padexa.online?subject=unsubscribe-${encodeURIComponent(to)}>`,
      },
    });

    console.log("[EMAIL] Sent:", info.messageId, "to:", to);
    return { success: true, messageId: info.messageId };
  } catch (error) {
    logError("email_send_failed", { to, subject, error: error.message, code: error.code });
    console.error("[EMAIL] Failed to send:", error.message, "| Code:", error.code);
    throw error;
  }
}

async function verifyEmailConnection() {
  const transporter = getTransporter();
  if (!transporter) {
    console.log("[EMAIL] SMTP not configured — emails will be logged to console only");
    return false;
  }

  try {
    await transporter.verify();
    console.log("[EMAIL] SMTP connection verified successfully");
    return true;
  } catch (error) {
    console.error("[EMAIL] SMTP connection failed:", error.message);
    return false;
  }
}

// Sent to a team member created with an automatic password. The admin never sees that password.
function buildMemberWelcomeEmail({ businessName, memberName, email, roleLabel, tempPassword, loginUrl }) {
  const subject = `Te agregaron a ${businessName} en Fint Suite`;
  const link = loginUrl ? `<p><a href="${loginUrl}">Entrar a Fint Suite</a></p>` : "";
  const html = `
<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${subject}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0f172a; margin: 0; padding: 24px;">
  <h2 style="margin: 0 0 12px;">Hola ${memberName}</h2>
  <p>Te agregaron a <strong>${businessName}</strong> con el rol <strong>${roleLabel}</strong>.</p>
  <p><strong>Email:</strong> ${email}<br><strong>Contraseña temporal:</strong> ${tempPassword}</p>
  <p>Cambiala después de entrar.</p>
  ${link}
</body>
</html>`;
  const text = [
    `Hola ${memberName}`,
    `Te agregaron a ${businessName} con el rol ${roleLabel}.`,
    `Email: ${email}`,
    `Contraseña temporal: ${tempPassword}`,
    "Cambiala después de entrar.",
    loginUrl ? `Entrar: ${loginUrl}` : "",
  ].filter(Boolean).join("\n");
  return { subject, html, text };
}

function buildPasswordResetEmail({ memberName, link }) {
  const subject = "Cambiá tu contraseña de Fint Suite";
  const html = `
<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${subject}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0f172a; margin: 0; padding: 24px;">
  <h2 style="margin: 0 0 12px;">Hola ${memberName}</h2>
  <p>Recibimos un pedido para cambiar tu contraseña de Fint Suite.</p>
  <p><a href="${link}">Elegir una nueva contraseña</a></p>
  <p>El link vence en 48 horas y sirve una sola vez. Si no lo pediste, ignorá este mail.</p>
</body>
</html>`;
  const text = [
    `Hola ${memberName}`,
    "Recibimos un pedido para cambiar tu contraseña de Fint Suite.",
    `Elegí una nueva contraseña acá: ${link}`,
    "El link vence en 48 horas y sirve una sola vez. Si no lo pediste, ignorá este mail.",
  ].join("\n");
  return { subject, html, text };
}

module.exports = {
  sendEmail,
  buildPasswordResetEmail,
  buildWelcomeEmail,
  buildMemberWelcomeEmail,
  verifyEmailConnection,
};
