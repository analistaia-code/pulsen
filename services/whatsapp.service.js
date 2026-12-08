const fs = require('fs');
const path = require('path');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const db = require('../config/db');
const { registrarActividad } = require('./auditoria.service');

let listo = false;


// Detecta automáticamente Google Chrome o Microsoft Edge instalado en Windows
const rutasNavegador = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];
const executablePath = rutasNavegador.find((ruta) => fs.existsSync(ruta));


const isWindows = process.platform === 'win32';

const client = new Client({
  authStrategy: new LocalAuth({
    clientId: 'sesion-v2',
    dataPath: './whatsapp_session_v2'
  }),
  authTimeoutMs: 120000, // Da 2 minutos para que cargue en servidores lentos
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  puppeteer: {
    ...(isWindows && executablePath ? { executablePath } : {}),
    headless: isWindows ? false : true,
    timeout: 120000,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-accelerated-2d-canvas',
      '--no-first-run',
      '--no-zygote',
      '--disable-gpu'
    ]
  }
});



// QR variable
const QRCode = require('qrcode');

// Dentro de la configuración de tu cliente:
client.on('qr', async (qr) => {
  global.qrImage = await QRCode.toDataURL(qr);
  console.log('QR actualizado. Escanealo entrando a /qr en tu navegador.');
});

client.on('ready', () => {
  listo = true;
  global.qrImage = null; // Borra el QR cuando ya se conectó
  console.log('WhatsApp conectado y listo.');
});


client.on('disconnected', (reason) => {
  listo = false;
  console.warn('⚠️ WhatsApp desconectado:', reason);
});



client.on('message', async (msg) => {
  try {
    // 1. Ignorar mensajes propios, grupos o estados
    if (msg.fromMe || msg.from.endsWith('@g.us') || msg.from === 'status@broadcast') return;

    const textoOriginal = (msg.body || '').trim();
    const comando = textoOriginal.toUpperCase();
    if (!comando) return;

    console.log('📩 Mensaje recibido:', { from: msg.from, texto: textoOriginal });

    // 2. Resolver el número telefónico real (traduciendo @lid si es necesario)
    let numeroCrudo = '';

    if (msg.from.endsWith('@lid') && typeof client.getContactLidAndPhone === 'function') {
      try {
        const lidInfo = await client.getContactLidAndPhone([msg.from]);
        if (lidInfo?.[0]?.pn) {
          numeroCrudo = lidInfo[0].pn.split('@')[0];
        }
      } catch (e) {
        console.warn('⚠️ No se pudo traducir LID con getContactLidAndPhone:', e.message);
      }
    }

    if (!numeroCrudo) {
      const contacto = await msg.getContact();
      numeroCrudo = contacto?.number || msg.from.split('@')[0];
    }

    const diezDigitos = String(numeroCrudo).replace(/\D/g, '').slice(-10);
    console.log('🔎 Teléfono extraído (10 dígitos):', diezDigitos);

    if (diezDigitos.length < 10) return;

    // 3. Buscar al usuario activo en MySQL
    const [[usuario]] = await db.query(
      'SELECT id, nombre_completo, rol FROM usuarios WHERE RIGHT(telefono, 10) = ? AND activo = 1 LIMIT 1',
      [diezDigitos]
    );

    if (!usuario) {
      console.warn('⚠️ Teléfono no encontrado o inactivo en BD:', diezDigitos);
      return;
    }

    console.log('✅ Usuario identificado:', usuario.nombre_completo);

    // Helper seguro para responder (evita fallos de sendSeen en whatsapp-web.js)
    const responder = (texto) => client.sendMessage(msg.from, texto, { sendSeen: false });

    // COMANDO 1: AYUDA / MENU / HOLA
    if (comando === 'AYUDA' || comando === 'MENU' || comando === 'HOLA') {
      await responder(
        `👋 Hola *${usuario.nombre_completo}*, comandos disponibles:\n\n` +
        `📋 *MIS PENDIENTES* — Ver tus tareas activas\n` +
        `✅ *LISTO #15* — Marcar el pendiente #15 como terminado\n` +
        `💬 *NOTA #15 texto* — Agregar un avance o comentario al #15`
      );
      return;
    }

    // COMANDO 2: MIS PENDIENTES
    if (comando === 'MIS PENDIENTES' || comando === 'PENDIENTES') {
      const [tareas] = await db.query(
        `SELECT id, titulo, prioridad, fecha_limite, estatus
         FROM pendientes
         WHERE asignado_a = ? AND estatus IN ('PENDIENTE', 'EN_PROCESO')
         ORDER BY FIELD(prioridad, 'URGENTE', 'ALTA', 'MEDIA', 'BAJA'), fecha_limite ASC`,
        [usuario.id]
      );

      if (tareas.length === 0) {
        await responder(`🎉 ¡Excelente, *${usuario.nombre_completo}*! No tienes pendientes activos.`);
        return;
      }

      const lista = tareas.map((t) => {
        const vence = t.fecha_limite ? new Date(t.fecha_limite).toLocaleDateString('es-MX') : 'Sin fecha';
        return `• *#${t.id}* [${t.prioridad}] ${t.titulo}\n   _Estatus: ${t.estatus} | Vence: ${vence}_`;
      }).join('\n\n');

      await responder(`📋 *Tus Pendientes Activos (${tareas.length}):*\n\n${lista}\n\n_Responde_ *LISTO #ID* _para marcar uno como terminado._`);
      return;
    }

    // COMANDO 3: LISTO #ID
    const matchListo = comando.match(/^(?:LISTO|TERMINADO)\s+#?(\d+)$/);
    if (matchListo) {
      const pendienteId = Number(matchListo[1]);
      const [[pendiente]] = await db.query('SELECT * FROM pendientes WHERE id = ?', [pendienteId]);

      if (!pendiente) {
        await responder(`⚠️ No encontré ningún pendiente con el folio *#${pendienteId}*.`);
        return;
      }
      if (usuario.rol !== 'ADMIN' && pendiente.asignado_a !== usuario.id) {
        await responder(`⛔ El pendiente *#${pendienteId}* está asignado a otra persona.`);
        return;
      }
      if (pendiente.estatus === 'CERRADO' || pendiente.estatus === 'VALIDADO_USUARIO') {
        await responder(`ℹ️ El pendiente *#${pendienteId}* ya estaba marcado como *${pendiente.estatus}*.`);
        return;
      }

      await db.query(
        "UPDATE pendientes SET estatus = 'VALIDADO_USUARIO', fecha_validacion = NOW() WHERE id = ?",
        [pendienteId]
      );

      await db.query(
        `INSERT INTO pendiente_comentarios (pendiente_id, usuario_id, comentario)
         VALUES (?, ?, '✅ Validó como terminado vía WhatsApp.')`,
        [pendienteId, usuario.id]
      );

      await registrarActividad(
        { user: usuario, headers: {}, ip: 'WhatsApp-Bot' },
        {
          accion: 'CAMBIO_ESTATUS',
          modulo: 'PENDIENTES',
          registroId: pendienteId,
          descripcion: `Validó como terminado el pendiente #${pendienteId} vía WhatsApp`
        }
      );

      await responder(`✅ Listo, *${usuario.nombre_completo}*. El pendiente *#${pendienteId} (${pendiente.titulo})* quedó validado como terminado para revisión del administrador.`);
      return;
    }

    // COMANDO 4: NOTA #ID <comentario>
    const matchNota = textoOriginal.match(/^NOTA\s+#?(\d+)\s+(.+)$/i);
    if (matchNota) {
      const pendienteId = Number(matchNota[1]);
      const comentarioTexto = matchNota[2].trim();
      const [[pendiente]] = await db.query('SELECT id, titulo, asignado_a FROM pendientes WHERE id = ?', [pendienteId]);

      if (!pendiente) {
        await responder(`⚠️ No encontré el pendiente *#${pendienteId}*.`);
        return;
      }
      if (usuario.rol !== 'ADMIN' && pendiente.asignado_a !== usuario.id) {
        await responder(`⛔ No tienes permiso para comentar en el pendiente *#${pendienteId}*.`);
        return;
      }

      await db.query(
        'INSERT INTO pendiente_comentarios (pendiente_id, usuario_id, comentario) VALUES (?, ?, ?)',
        [pendienteId, usuario.id, `📲 [WhatsApp] ${comentarioTexto}`]
      );

      await responder(`💬 Comentario guardado en el pendiente *#${pendienteId} (${pendiente.titulo})*.`);
    }
  } catch (err) {
    console.error('❌ Error procesando mensaje entrante de WhatsApp:', err);
  }
});


async function enviarWhatsApp(telefono, mensaje, archivos = []) {
  if (!telefono) return;

  if (!listo) {
    console.warn('⏳ WhatsApp aún está iniciando; mensaje pendiente para:', telefono);
    return;
  }

  try {
    let numeroLimpio = String(telefono).replace(/\D/g, '');

    // En México: normalizar a 10 dígitos base para probar variantes
    const diezDigitos = numeroLimpio.slice(-10);
    const candidatos = numeroLimpio.length === 10
      ? [`521${diezDigitos}`, `52${diezDigitos}`]
      : [numeroLimpio, `521${diezDigitos}`, `52${diezDigitos}`];

    let targetId = null;

    for (const num of candidatos) {
      const details = await client.getNumberId(num);
      if (details && details._serialized) {
        targetId = details._serialized;
        break;
      }
    }

    if (!targetId) {
      console.warn(`⚠️ El número ${numeroLimpio} no tiene cuenta de WhatsApp activa.`);
      return;
    }

    // Forzar sincronización de contacto/LID antes de enviar
    if (typeof client.getContactLidAndPhone === 'function') {
      try {
        const lidInfo = await client.getContactLidAndPhone([targetId]);
        if (lidInfo?.[0]?.lid) {
          targetId = lidInfo[0].lid;
        }
      } catch (_) {
        // Si falla la consulta de LID, continúa con targetId (@c.us)
      }
    }

    // 1. Enviar mensaje de texto principal
    await client.sendMessage(targetId, mensaje, { sendSeen: false });
    console.log(`📲 WhatsApp enviado correctamente a ${targetId}`);

    // 2. Si existen archivos adjuntos, enviarlos uno por uno
    if (Array.isArray(archivos) && archivos.length > 0) {
      for (const doc of archivos) {
        if (doc.path && fs.existsSync(doc.path)) {
          try {
            const media = MessageMedia.fromFilePath(doc.path);
            await client.sendMessage(targetId, media, {
              sendSeen: false,
              caption: `📎 ${doc.filename || path.basename(doc.path)}`
            });
            console.log(`📎 Documento enviado por WhatsApp: ${doc.filename || path.basename(doc.path)}`);
          } catch (mediaErr) {
            console.warn(`⚠️ No se pudo enviar ${doc.filename} por WhatsApp (se envió solo por correo):`, mediaErr.message);
          }
        }
      }
    }
  } catch (error) {
    console.error('❌ Fallo al enviar WhatsApp:', error.message);
  }
}



client.on('auth_failure', (msg) => {
  listo = false;
  console.error('❌ Error de autenticación en WhatsApp (borra whatsapp_session y escanea de nuevo):', msg);
});

client.on('loading_screen', (percent, message) => {
  console.log(`⏳ Cargando WhatsApp Web: ${percent}% - ${message}`);
});

client.initialize().catch((err) => {
  console.error('❌ Error fatal al iniciar Puppeteer/WhatsApp:', err.message);
});

module.exports = { enviarWhatsApp };