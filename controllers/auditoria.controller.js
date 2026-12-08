const db = require('../config/db');

async function listarLogs(req, res) {
  if (req.user.rol !== 'ADMIN') {
    return res.status(403).json({ mensaje: 'Acceso denegado. Solo administradores.' });
  }

  const { modulo, accion, limite = 200 } = req.query;
  let sql = 'SELECT * FROM logs_actividad WHERE 1=1';
  const params = [];

  if (modulo) {
    sql += ' AND modulo = ?';
    params.push(modulo);
  }
  if (accion) {
    sql += ' AND accion = ?';
    params.push(accion);
  }

  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(Number(limite));

  try {
    const [rows] = await db.query(sql, params);
    res.json(rows);
  } catch (error) {
    console.error('Error consultando auditoría:', error);
    res.status(500).json({ mensaje: 'Error al obtener historial de actividad.' });
  }
}

module.exports = { listarLogs };