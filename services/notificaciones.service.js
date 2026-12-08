const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const cron = require('node-cron');
const db = require('../config/db');
const { enviarWhatsApp } = require('./whatsapp.service');

const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS
  }
});

// Helper: Convierte los registros de pendiente_documentos en rutas físicas válidas
function prepararAdjuntos(documentos = []) {
  const adjuntos = [];
  for (const doc of documentos) {
    if (!doc.archivo_url) continue;
    const rutaRelativa = doc.archivo_url.replace(/^\/+/, '');
    const rutaAbsoluta = path.join(__dirname, '..', rutaRelativa);
    if (fs.existsSync(rutaAbsoluta)) {
      adjuntos.push({
        filename: doc.nombre_original || path.basename(rutaAbsoluta),
        path: rutaAbsoluta
      });
    }
  }
  return adjuntos;
}

// 1. Envío INMEDIATO al crear el pendiente (Email + WhatsApp con adjuntos)
async function notificarNuevoPendiente(pendienteId, usuarioId, titulo, descripcion, fechaLimite, prioridad, documentos = []) {
  try {
    const [[user]] = await db.query(
      'SELECT nombre_completo, email, telefono FROM usuarios WHERE id = ? AND activo = 1',
      [usuarioId]
    );

    if (!user) return;

    const adjuntos = prepararAdjuntos(documentos);
    const fechaTexto = fechaLimite
      ? new Date(fechaLimite + 'T00:00:00').toLocaleDateString('es-MX')
      : 'Sin fecha límite definida';

    // A) Envío por WhatsApp (si tiene teléfono registrado)
    if (user.telefono) {
      const msgWhatsApp =
        `📌 *Nuevo Pendiente Asignado*\n\n` +
        `Hola *${user.nombre_completo}*,\n` +
        `*Tarea:* ${titulo}\n` +
        `*Prioridad:* ${prioridad}\n` +
        `*Fecha límite:* ${fechaTexto}\n` +
        (descripcion ? `*Detalle:* ${descripcion}\n` : '') +
        `\n💡 _Responde_ *LISTO #${pendienteId}* _al terminar o_ *MIS PENDIENTES* _para ver tu lista._`;
        `\nIngresa al sistema: ${process.env.APP_URL || 'http://localhost:3001'}`;

      await enviarWhatsApp(user.telefono, msgWhatsApp, adjuntos);
    }

    // B) Envío por Correo Electrónico (incluyendo los documentos adjuntos)
    if (user.email && process.env.SMTP_USER && process.env.SMTP_PASS) {
      const notaAdjuntos = adjuntos.length > 0
        ? `<p style="color: #0f172a;">📎 <strong>Se adjuntan ${adjuntos.length} documento(s) de insumo en este correo.</strong></p>`
        : '';

      await transporter.sendMail({
        from: `"Control de Pendientes" <${process.env.SMTP_USER}>`,
        to: user.email,
        subject: `📌 Nuevo pendiente asignado (${prioridad}): ${titulo}`,
        html: `
          <div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 560px;">
            <h2 style="color: #1d4ed8;">Nuevo Pendiente Asignado</h2>
            <p>Hola <strong>${user.nombre_completo}</strong>,</p>
            <p>Se te ha asignado una nueva tarea en el sistema:</p>
            <div style="background: #f8fafc; border-left: 4px solid #1d4ed8; padding: 12px; margin: 14px 0;">
              <p style="margin: 0 0 6px;"><strong>Título:</strong> ${titulo}</p>
              <p style="margin: 0 0 6px;"><strong>Prioridad:</strong> ${prioridad}</p>
              <p style="margin: 0 0 6px;"><strong>Fecha límite:</strong> ${fechaTexto}</p>
              ${descripcion ? `<p style="margin: 0;"><strong>Detalle:</strong> ${descripcion}</p>` : ''}
            </div>
            ${notaAdjuntos}
            <p>Ingresa al sistema: <a href="${process.env.APP_URL || 'http://localhost:3001'}">${process.env.APP_URL || 'http://localhost:3001'}</a></p>
          </div>
        `,
        attachments: adjuntos
      });
      console.log(`📧 Correo enviado a ${user.email} (${adjuntos.length} adjunto(s))`);
    }

    // Guardamos la hora exacta en que se envió este primer aviso para contar las 24 hrs
    await db.query('UPDATE pendientes SET ultimo_recordatorio = NOW() WHERE id = ?', [pendienteId]);
  } catch (error) {
    console.error('Error al enviar notificación de nuevo pendiente:', error.message);
  }
}

// 2. Recordatorio automático cada 24 HORAS mientras no esté validado/cerrado
function iniciarRecordatoriosCada24Horas() {
  cron.schedule('0 * * * *', async () => {
    try {
      const [pendientes] = await db.query(`
        SELECT p.id, p.titulo, p.descripcion, p.fecha_limite, p.prioridad,
               u.nombre_completo, u.email, u.telefono
        FROM pendientes p
        JOIN usuarios u ON p.asignado_a = u.id
        WHERE p.estatus IN ('PENDIENTE', 'EN_PROCESO')
          AND u.activo = 1
          AND TIMESTAMPDIFF(HOUR, COALESCE(p.ultimo_recordatorio, p.created_at), NOW()) >= 24
      `);

      for (const item of pendientes) {
        const [docs] = await db.query(
          'SELECT nombre_original, archivo_url FROM pendiente_documentos WHERE pendiente_id = ? AND tipo_documento = "INSUMO"',
          [item.id]
        );
        const adjuntos = prepararAdjuntos(docs);

        const fechaTexto = item.fecha_limite
          ? new Date(item.fecha_limite).toLocaleDateString('es-MX')
          : 'Sin fecha límite';

        // A) Recordatorio por WhatsApp
        if (item.telefono) {
          const msgRecordatorioWA =
            `⏰ *Recordatorio 24h — Pendiente Sin Completar*\n\n` +
            `Hola *${item.nombre_completo}*, han pasado 24 horas y sigue activo:\n` +
            `*Tarea:* ${item.titulo}\n` +
            `*Prioridad:* ${item.prioridad}\n` +
            `*Vencimiento:* ${fechaTexto}\n` +
            `\nActualiza su avance en: ${process.env.APP_URL || 'http://localhost:3001'}`;

          await enviarWhatsApp(item.telefono, msgRecordatorioWA, adjuntos);
        }

        // B) Recordatorio por Correo Electrónico
        if (item.email && process.env.SMTP_USER && process.env.SMTP_PASS) {
          await transporter.sendMail({
            from: `"Recordatorio de Pendientes" <${process.env.SMTP_USER}>`,
            to: item.email,
            subject: `⏰ Recordatorio 24h (${item.prioridad}): ${item.titulo}`,
            html: `
              <div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 560px;">
                <h2 style="color: #d97706;">Recordatorio de Pendiente Sin Completar</h2>
                <p>Hola <strong>${item.nombre_completo}</strong>,</p>
                <p>Han pasado 24 horas y el siguiente pendiente sigue sin completarse:</p>
                <div style="background: #fffbeb; border-left: 4px solid #d97706; padding: 12px; margin: 14px 0;">
                  <p style="margin: 0 0 6px;"><strong>Tarea:</strong> ${item.titulo}</p>
                  <p style="margin: 0 0 6px;"><strong>Prioridad:</strong> ${item.prioridad}</p>
                  <p style="margin: 0;"><strong>Vencimiento:</strong> ${fechaTexto}</p>
                </div>
                <p>Accede aquí: <a href="${process.env.APP_URL || 'http://localhost:3001'}">${process.env.APP_URL || 'http://localhost:3001'}</a></p>
              </div>
            `,
            attachments: adjuntos
          });
        }

        // Reinicia el contador de 24 horas para este pendiente
        await db.query('UPDATE pendientes SET ultimo_recordatorio = NOW() WHERE id = ?', [item.id]);
      }

      if (pendientes.length > 0) {
        console.log(`📢 Recordatorios de 24h procesados: ${pendientes.length}`);
      }
    } catch (error) {
      console.error('Error en cron de recordatorios 24h:', error.message);
    }
  });
}

module.exports = {
  notificarNuevoPendiente,
  iniciarRecordatoriosCada24Horas
};