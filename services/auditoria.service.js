const db = require('../config/db');

function obtenerIpCliente(req) {
  const forwarded = req.headers['x-forwarded-for'];
  const rawIp = forwarded
    ? forwarded.split(',')[0].trim()
    : (req.socket?.remoteAddress || req.ip || 'Desconocida');
  // Limpia el prefijo IPv6 mapeado a IPv4 (::ffff:192.168.1.10 -> 192.168.1.10)
  return rawIp.replace(/^::ffff:/, '');
}

async function registrarActividad(req, { accion, modulo, registroId = null, descripcion, detalles = null }) {
  try {
    const usuarioId = req.user?.id || null;
    const usuarioNombre = req.user?.nombre_completo || req.user?.email || 'Sistema / Anónimo';
    const ipCliente = obtenerIpCliente(req);
    const detallesStr = detalles ? JSON.stringify(detalles) : null;

    await db.query(
      `INSERT INTO logs_actividad 
       (usuario_id, usuario_nombre, accion, modulo, registro_id, descripcion, detalles_json, ip_cliente)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [usuarioId, usuarioNombre, accion, modulo, registroId, descripcion, detallesStr, ipCliente]
    );
  } catch (error) {
    console.error('⚠️ Error al registrar auditoría:', error.message);
  }
}

module.exports = { registrarActividad };