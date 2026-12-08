const db = require('../config/db');
const { registrarActividad } = require('../services/auditoria.service');
const { enviarWhatsApp } = require('../services/whatsapp.service');
const { notificarNuevoPendiente } = require('../services/notificaciones.service');

// 1. Listar licitaciones con filtros y paginación
exports.listarLicitaciones = async (req, res) => {
  try {
    const {
      q = '',
      estatus = '',
      tipo = '',
      entidad = '',
      desde = '',
      hasta = '',
      page = 1,
      limit = 15
    } = req.query;

    const condiciones = ['1=1'];
    const params = [];

    if (q && q.trim() !== '') {
      condiciones.push('(numero_procedimiento LIKE ? OR titulo LIKE ? OR dependencia LIKE ? OR resumen LIKE ?)');
      const like = `%${q.trim()}%`;
      params.push(like, like, like, like);
    }

    if (estatus && estatus.trim() !== '') {
      condiciones.push('estatus = ?');
      params.push(estatus.trim());
    }

    if (tipo && tipo.trim() !== '') {
      condiciones.push('tipo_contratacion = ?');
      params.push(tipo.trim());
    }

    if (entidad && entidad.trim() !== '') {
      condiciones.push('entidad_federativa LIKE ?');
      params.push(`%${entidad.trim()}%`);
    }

    if (desde && desde.trim() !== '') {
      condiciones.push('DATE(fecha_publicacion) >= ?');
      params.push(desde.trim());
    }

    if (hasta && hasta.trim() !== '') {
      condiciones.push('DATE(fecha_publicacion) <= ?');
      params.push(hasta.trim());
    }

    const whereSQL = condiciones.join(' AND ');
    const paginaNum = Math.max(1, parseInt(page, 10) || 1);
    const limiteNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 15));
    const offset = (paginaNum - 1) * limiteNum;

    // Total de registros que cumplen el filtro
    const [[{ total }]] = await db.query(
      `SELECT COUNT(*) AS total FROM licitaciones WHERE ${whereSQL}`,
      params
    );

// Registros paginados (ordenados de más reciente a más antigua)
    const [rows] = await db.query(
      `SELECT l.*, u.nombre_completo AS registrado_por_nombre
       FROM licitaciones l
       LEFT JOIN usuarios u ON l.creado_por = u.id
       WHERE ${whereSQL}
       ORDER BY l.id DESC
       LIMIT ? OFFSET ?`,
      [...params, Number(limiteNum), Number(offset)]
    );

    res.json({
      data: rows,
      total,
      page: paginaNum,
      totalPages: Math.max(1, Math.ceil(total / limiteNum))
    });
  } catch (error) {
    console.error('❌ Error al listar licitaciones:', error);
    res.status(500).json({ message: 'Error al consultar licitaciones', error: error.message });
  }
};

// 2. Registrar licitación (manual o desde importador) y disparar alertas por palabra clave
exports.crearLicitacion = async (req, res) => {
  try {
    const {
      numero_procedimiento,
      titulo,
      dependencia,
      entidad_federativa = 'Nacional',
      tipo_contratacion = 'LICITACION_PUBLICA',
      caracter = 'NACIONAL',
      fecha_publicacion = null,
      fecha_junta_aclaraciones = null,
      fecha_apertura = null,
      fecha_fallo = null,
      estatus = 'VIGENTE',
      url_origen = null,
      resumen = null
    } = req.body;

    if (!numero_procedimiento || !titulo || !dependencia) {
      return res.status(400).json({
        message: 'Número de procedimiento, título y dependencia son obligatorios.'
      });
    }

    const archivoBases = req.file ? req.file.filename : null;
    const usuarioId = req.user?.id || null;

    const [result] = await db.query(
      `INSERT INTO licitaciones (
        numero_procedimiento, titulo, dependencia, entidad_federativa,
        tipo_contratacion, caracter, fecha_publicacion, fecha_junta_aclaraciones,
        fecha_apertura, fecha_fallo, estatus, url_origen, archivo_bases, resumen, creado_por
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        numero_procedimiento.trim(),
        titulo.trim(),
        dependencia.trim(),
        entidad_federativa,
        tipo_contratacion,
        caracter,
        fecha_publicacion || null,
        fecha_junta_aclaraciones || null,
        fecha_apertura || null,
        fecha_fallo || null,
        estatus,
        url_origen,
        archivoBases,
        resumen,
        usuarioId
      ]
    );

    const licitacionId = result.insertId;

    await registrarActividad(req, {
      accion: 'CREAR',
      modulo: 'LICITACIONES',
      registroId: licitacionId,
      descripcion: `Registró la licitación ${numero_procedimiento}: ${titulo}`
    });

    // Evaluar alertas de palabras clave configuradas por usuarios
    dispararAlertasCoincidentes({
      id: licitacionId,
      numero_procedimiento,
      titulo,
      dependencia,
      entidad_federativa,
      fecha_apertura,
      resumen
    }).catch((err) => console.error('⚠️ Error evaluando alertas de licitación:', err.message));

    res.status(201).json({
      message: 'Licitación registrada correctamente',
      id: licitacionId
    });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ message: 'Ya existe una licitación con ese número de procedimiento.' });
    }
    console.error('❌ Error al crear licitación:', error);
    res.status(500).json({ message: 'Error al registrar la licitación' });
  }
};

// 3. Actualizar estatus o datos de una licitación
exports.actualizarLicitacion = async (req, res) => {
  try {
    const { id } = req.params;
    const camposPermitidos = [
      'titulo', 'dependencia', 'entidad_federativa', 'tipo_contratacion',
      'caracter', 'fecha_publicacion', 'fecha_junta_aclaraciones',
      'fecha_apertura', 'fecha_fallo', 'estatus', 'url_origen', 'resumen'
    ];

    const updates = [];
    const values = [];

    for (const campo of camposPermitidos) {
      if (req.body[campo] !== undefined) {
        updates.push(`${campo} = ?`);
        values.push(req.body[campo] === '' ? null : req.body[campo]);
      }
    }

    if (req.file) {
      updates.push('archivo_bases = ?');
      values.push(req.file.filename);
    }

    if (updates.length === 0) {
      return res.status(400).json({ message: 'No se enviaron campos para actualizar.' });
    }

    values.push(id);
    const [result] = await db.query(
      `UPDATE licitaciones SET ${updates.join(', ')} WHERE id = ?`,
      values
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ message: 'Licitación no encontrada.' });
    }

    await registrarActividad(req, {
      accion: 'ACTUALIZAR',
      modulo: 'LICITACIONES',
      registroId: Number(id),
      descripcion: `Actualizó la licitación #${id}`
    });

    res.json({ message: 'Licitación actualizada correctamente' });
  } catch (error) {
    console.error('❌ Error al actualizar licitación:', error);
    res.status(500).json({ message: 'Error al actualizar la licitación' });
  }
};

// 4. Convertir una licitación directamente en un Pendiente asignado
exports.convertirAPendiente = async (req, res) => {
  try {
    const { id } = req.params;
    const { asignado_a, prioridad = 'ALTA', fecha_limite, notas_extra = '' } = req.body;

    const [[lic]] = await db.query('SELECT * FROM licitaciones WHERE id = ?', [id]);
    if (!lic) {
      return res.status(404).json({ message: 'Licitación no encontrada.' });
    }

    const destinatarioId = asignado_a || req.user.id;
    const tituloPendiente = `[Licitación ${lic.numero_procedimiento}] ${lic.titulo}`.slice(0, 250);
    const descripcionPendiente =
      `Dependencia: ${lic.dependencia} (${lic.entidad_federativa})\n` +
      (lic.fecha_junta_aclaraciones ? `Junta de aclaraciones: ${lic.fecha_junta_aclaraciones}\n` : '') +
      (lic.fecha_apertura ? `Apertura: ${lic.fecha_apertura}\n` : '') +
      (lic.url_origen ? `Enlace: ${lic.url_origen}\n` : '') +
      (notas_extra ? `\nIndicaciones: ${notas_extra}` : '');

    const fechaLimiteFinal = fecha_limite || lic.fecha_apertura || null;

    const [ins] = await db.query(
      `INSERT INTO pendientes (titulo, descripcion, prioridad, estatus, asignado_a, creado_por, fecha_limite)
       VALUES (?, ?, ?, 'PENDIENTE', ?, ?, ?)`,
      [tituloPendiente, descripcionPendiente, prioridad, destinatarioId, req.user.id, fechaLimiteFinal]
    );

    const pendienteId = ins.insertId;

    // Cambiar estatus de la licitación a EN_PREPARACION si seguía VIGENTE
    if (lic.estatus === 'VIGENTE') {
      await db.query("UPDATE licitaciones SET estatus = 'EN_PREPARACION' WHERE id = ?", [id]);
    }

    await registrarActividad(req, {
      accion: 'CREAR',
      modulo: 'PENDIENTES',
      registroId: pendienteId,
      descripcion: `Convirtió licitación #${id} (${lic.numero_procedimiento}) en pendiente #${pendienteId}`
    });

    // Notificar por WhatsApp y Correo usando la misma estructura del tablero
    await notificarNuevoPendiente({
      id: pendienteId,
      pendienteId,
      asignado_a: destinatarioId,
      destinatarioId,
      creado_por: req.user.id,
      titulo: tituloPendiente,
      descripcion: descripcionPendiente,
      prioridad,
      fecha_limite: fechaLimiteFinal,
      fechaLimite: fechaLimiteFinal
    });


    // Asegurar envío directo por WhatsApp al responsable asignado
    const [[responsable]] = await db.query(
      'SELECT nombre_completo, telefono FROM usuarios WHERE id = ? LIMIT 1',
      [destinatarioId]
    );

    if (responsable?.telefono) {
      const msgWhatsApp =
        `🏛️ *Nueva Licitación Asignada*\n\n` +
        `📋 *Folio Pendiente:* #${pendienteId}\n` +
        `📄 *Procedimiento:* ${lic.numero_procedimiento}\n` +
        `📌 *Título:* ${lic.titulo}\n` +
        `🏛️ *Dependencia:* ${lic.dependencia}\n` +
        `⚡ *Prioridad:* ${prioridad}\n` +
        (fechaLimiteFinal ? `📅 *Fecha límite:* ${fechaLimiteFinal}\n` : '') +
        (notas_extra ? `📝 *Notas:* ${notas_extra}\n` : '') +
        `\n_Responde_ *MIS PENDIENTES* _o_ *LISTO #${pendienteId}* _al concluir._`;

      await enviarWhatsApp(responsable.telefono, msgWhatsApp);
    }


    res.status(201).json({
      message: 'Licitación convertida a pendiente y notificada',
      pendienteId
    });
  } catch (error) {
    console.error('❌ Error al convertir licitación a pendiente:', error);
    res.status(500).json({ message: 'Error al generar el pendiente' });
  }
};

// 5. Gestionar palabras clave de alerta del usuario
exports.listarAlertas = async (req, res) => {
  try {
    const [rows] = await db.query(
      'SELECT * FROM licitacion_alertas WHERE usuario_id = ? ORDER BY created_at DESC',
      [req.user.id]
    );
    res.json(rows);
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener alertas' });
  }
};

exports.crearAlerta = async (req, res) => {
  try {
    const { palabra_clave, entidad_federativa = null } = req.body;
    if (!palabra_clave || !palabra_clave.trim()) {
      return res.status(400).json({ message: 'La palabra clave es requerida.' });
    }

    const [ins] = await db.query(
      'INSERT INTO licitacion_alertas (usuario_id, palabra_clave, entidad_federativa) VALUES (?, ?, ?)',
      [req.user.id, palabra_clave.trim(), entidad_federativa || null]
    );

    res.status(201).json({ id: ins.insertId, message: 'Alerta creada correctamente' });
  } catch (error) {
    res.status(500).json({ message: 'Error al crear la alerta' });
  }
};

exports.eliminarAlerta = async (req, res) => {
  try {
    await db.query(
      'DELETE FROM licitacion_alertas WHERE id = ? AND usuario_id = ?',
      [req.params.id, req.user.id]
    );
    res.json({ message: 'Alerta eliminada' });
  } catch (error) {
    res.status(500).json({ message: 'Error al eliminar alerta' });
  }
};

// Helper interno: busca coincidencias con alertas activas y avisa por WhatsApp
async function dispararAlertasCoincidentes(lic) {
  const textoBusqueda = `${lic.titulo} ${lic.dependencia} ${lic.resumen || ''}`.toLowerCase();
  const [alertas] = await db.query(
    `SELECT a.palabra_clave, a.entidad_federativa, u.id AS usuario_id, u.nombre_completo, u.telefono
     FROM licitacion_alertas a
     INNER JOIN usuarios u ON a.usuario_id = u.id
     WHERE a.activa = 1 AND u.activo = 1`
  );

  const notificados = new Set();

  for (const alerta of alertas) {
    if (notificados.has(alerta.usuario_id)) continue;

    const coincidePalabra = textoBusqueda.includes(alerta.palabra_clave.toLowerCase());
    const coincideEntidad =
      !alerta.entidad_federativa ||
      lic.entidad_federativa.toLowerCase().includes(alerta.entidad_federativa.toLowerCase());

    if (coincidePalabra && coincideEntidad && alerta.telefono) {
      notificados.add(alerta.usuario_id);
      const mensaje =
        `🏛️ *Nueva Licitación Detectada*\n` +
        `Coincide con tu alerta: *"${alerta.palabra_clave}"*\n\n` +
        `*Folio:* ${lic.numero_procedimiento}\n` +
        `*Objeto:* ${lic.titulo}\n` +
        `*Dependencia:* ${lic.dependencia} (${lic.entidad_federativa})\n` +
        (lic.fecha_apertura ? `*Apertura:* ${lic.fecha_apertura}\n` : '') +
        `\nRevisa los detalles en el sistema para darle seguimiento.`;

      await enviarWhatsApp(alerta.telefono, mensaje);
    }
  }
}