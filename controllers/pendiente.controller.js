const fs = require('fs');
const path = require('path');
const db = require('../config/db');
const ExcelJS = require('exceljs');
const { notificarNuevoPendiente } = require('../services/notificaciones.service');
const { registrarActividad } = require('../services/auditoria.service');

const AREAS_VALIDAS = [
  'Proyectos',
  'Cuentas por cobrar',
  'Licitaciones',
  'Entregas',
  'Compras y Cotizaciones',
  'Compras finales'
];

// 1. Listar pendientes según el rol y filtros (usuario_id, estatus, area)
async function listarPendientes(req, res) {
  const { usuario_id, estatus, area } = req.query;
  const esAdmin = req.user.rol === 'ADMIN';

  try {
    let sql = `
      SELECT 
        p.*,
        ua.nombre_completo AS asignado_nombre,
        ua.area AS asignado_area,
        uc.nombre_completo AS creador_nombre,
        (SELECT COUNT(*) FROM pendiente_documentos d WHERE d.pendiente_id = p.id) AS total_documentos,
        (SELECT COUNT(*) FROM pendiente_comentarios c WHERE c.pendiente_id = p.id) AS total_comentarios
      FROM pendientes p
      JOIN usuarios ua ON p.asignado_a = ua.id
      JOIN usuarios uc ON p.creado_por = uc.id
      WHERE 1=1
    `;
    const params = [];

    if (!esAdmin) {
      sql += ' AND p.asignado_a = ?';
      params.push(req.user.id);
    } else if (usuario_id) {
      sql += ' AND p.asignado_a = ?';
      params.push(usuario_id);
    }

    if (estatus) {
      sql += ' AND p.estatus = ?';
      params.push(estatus);
    }

    if (area && area !== 'TODAS') {
      sql += ' AND p.area = ?';
      params.push(area);
    }

    sql += ` ORDER BY FIELD(p.estatus, 'PENDIENTE', 'EN_PROCESO', 'VALIDADO_USUARIO', 'CERRADO'), 
             FIELD(p.prioridad, 'URGENTE', 'ALTA', 'MEDIA', 'BAJA'), p.fecha_limite ASC, p.id DESC`;

    const [rows] = await db.query(sql, params);
    res.json(rows);
  } catch (error) {
    console.error('Error listando pendientes:', error);
    res.status(500).json({ mensaje: 'Error al obtener los pendientes.' });
  }
}

// 2. Obtener detalle completo de un pendiente (documentos y comentarios)
async function obtenerDetallePendiente(req, res) {
  const { id } = req.params;
  const esAdmin = req.user.rol === 'ADMIN';

  try {
    const [[pendiente]] = await db.query(
      `SELECT p.*, ua.nombre_completo AS asignado_nombre, ua.area AS asignado_area, uc.nombre_completo AS creador_nombre
       FROM pendientes p
       JOIN usuarios ua ON p.asignado_a = ua.id
       JOIN usuarios uc ON p.creado_por = uc.id
       WHERE p.id = ?`,
      [id]
    );

    if (!pendiente) return res.status(404).json({ mensaje: 'Pendiente no encontrado.' });
    if (!esAdmin && pendiente.asignado_a !== req.user.id) {
      return res.status(403).json({ mensaje: 'No tienes permiso para ver este pendiente.' });
    }

    const [documentos] = await db.query(
      `SELECT d.*, u.nombre_completo AS subido_por_nombre
       FROM pendiente_documentos d
       JOIN usuarios u ON d.subido_por = u.id
       WHERE d.pendiente_id = ? ORDER BY d.created_at DESC`,
      [id]
    );

    const [comentarios] = await db.query(
      `SELECT c.*, u.nombre_completo AS autor_nombre, u.rol AS autor_rol
       FROM pendiente_comentarios c
       JOIN usuarios u ON c.usuario_id = u.id
       WHERE c.pendiente_id = ? ORDER BY c.created_at ASC`,
      [id]
    );

    res.json({ pendiente, documentos, comentarios });
  } catch (error) {
    console.error('Error en detalle de pendiente:', error);
    res.status(500).json({ mensaje: 'Error al obtener el detalle.' });
  }
}

// 3. Crear pendiente (ADMIN puede asignar a cualquiera; USUARIO solo a sí mismo)
async function crearPendiente(req, res) {
  const { titulo, descripcion, prioridad, fecha_limite, asignado_a, area } = req.body;
  const esAdmin = req.user.rol === 'ADMIN';

  if (!titulo || titulo.trim() === '') {
    return res.status(400).json({ mensaje: 'El título del pendiente es obligatorio.' });
  }

  const destinatarioId = esAdmin && asignado_a ? Number(asignado_a) : req.user.id;
  const prioValida = ['BAJA', 'MEDIA', 'ALTA', 'URGENTE'].includes(prioridad) ? prioridad : 'MEDIA';

  try {
    // Si no viene un área válida en la petición, hereda el área del usuario asignado
    let areaValida = AREAS_VALIDAS.includes(area) ? area : null;
    if (!areaValida) {
      const [[destinatario]] = await db.query('SELECT area FROM usuarios WHERE id = ?', [destinatarioId]);
      areaValida = destinatario?.area && AREAS_VALIDAS.includes(destinatario.area)
        ? destinatario.area
        : (req.user.area || 'Proyectos');
    }

    const [result] = await db.query(
      'INSERT INTO pendientes (titulo, descripcion, asignado_a, creado_por, prioridad, area, fecha_limite) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [titulo.trim(), descripcion || null, destinatarioId, req.user.id, prioValida, areaValida, fecha_limite || null]
    );

    const pendienteId = result.insertId;
    const documentosAdjuntos = [];

    if (req.files && req.files.length > 0) {
      for (const file of req.files) {
        const url = `/uploads_pendientes/${file.filename}`;
        await db.query(
          `INSERT INTO pendiente_documentos (pendiente_id, nombre_original, archivo_url, tipo_documento, subido_por)
           VALUES (?, ?, ?, 'INSUMO', ?)`,
          [pendienteId, file.originalname, url, req.user.id]
        );
        documentosAdjuntos.push({
          nombre_original: file.originalname,
          archivo_url: url
        });
      }
    }

    registrarActividad(req, {
      accion: 'CREAR',
      modulo: 'PENDIENTES',
      registroId: pendienteId,
      descripcion: `Creó el pendiente "${titulo.trim()}" en área ${areaValida} (Prioridad: ${prioValida})`,
      detalles: { asignado_a: destinatarioId, area: areaValida, adjuntos: documentosAdjuntos.length }
    });

    notificarNuevoPendiente(
      pendienteId,
      destinatarioId,
      titulo.trim(),
      descripcion,
      fecha_limite || null,
      prioValida,
      documentosAdjuntos
    );

    res.status(201).json({ mensaje: 'Pendiente creado correctamente.', id: pendienteId });
  } catch (error) {
    console.error('Error creando pendiente:', error);
    res.status(500).json({ mensaje: 'Error al crear el pendiente.' });
  }
}

// 4. Actualizar datos del pendiente (Solo ADMIN)
async function actualizarPendiente(req, res) {
  const { id } = req.params;
  const { titulo, descripcion, prioridad, fecha_limite, asignado_a, estatus, area } = req.body;

  try {
    let areaValida = AREAS_VALIDAS.includes(area) ? area : null;
    if (!areaValida && asignado_a) {
      const [[destinatario]] = await db.query('SELECT area FROM usuarios WHERE id = ?', [asignado_a]);
      areaValida = destinatario?.area || 'Proyectos';
    } else if (!areaValida) {
      areaValida = 'Proyectos';
    }

    await db.query(
      `UPDATE pendientes 
       SET titulo = ?, descripcion = ?, prioridad = ?, area = ?, fecha_limite = ?, asignado_a = ?, estatus = ?
       WHERE id = ?`,
      [titulo.trim(), descripcion || null, prioridad, areaValida, fecha_limite || null, asignado_a, estatus, id]
    );

    registrarActividad(req, {
      accion: 'EDITAR',
      modulo: 'PENDIENTES',
      registroId: Number(id),
      descripcion: `Editó el pendiente #${id} ("${titulo.trim()}") - Área: ${areaValida} - Estatus: ${estatus}`
    });

    res.json({ mensaje: 'Pendiente actualizado correctamente.' });
  } catch (error) {
    console.error('Error actualizando pendiente:', error);
    res.status(500).json({ mensaje: 'Error al actualizar el pendiente.' });
  }
}

// 5. Subir documentos o evidencias a un pendiente (ADMIN o el usuario asignado)
async function subirDocumentosPendiente(req, res) {
  const { id } = req.params;
  const { tipo_documento } = req.body;
  const esAdmin = req.user.rol === 'ADMIN';

  if (!req.files || req.files.length === 0) {
    return res.status(400).json({ mensaje: 'Selecciona al menos un documento para subir.' });
  }

  try {
    const [[pendiente]] = await db.query('SELECT * FROM pendientes WHERE id = ?', [id]);
    if (!pendiente) return res.status(404).json({ mensaje: 'Pendiente no encontrado.' });
    if (!esAdmin && pendiente.asignado_a !== req.user.id) {
      return res.status(403).json({ mensaje: 'No puedes subir archivos a un pendiente ajeno.' });
    }

    const tipo = tipo_documento === 'EVIDENCIA' ? 'EVIDENCIA' : 'INSUMO';

    for (const file of req.files) {
      const url = `/uploads_pendientes/${file.filename}`;
      await db.query(
        `INSERT INTO pendiente_documentos (pendiente_id, nombre_original, archivo_url, tipo_documento, subido_por)
         VALUES (?, ?, ?, ?, ?)`,
        [id, file.originalname, url, tipo, req.user.id]
      );
    }

    let estatusFinal = pendiente.estatus;
    if (pendiente.estatus === 'PENDIENTE') {
      estatusFinal = 'EN_PROCESO';
      await db.query("UPDATE pendientes SET estatus = 'EN_PROCESO' WHERE id = ?", [id]);
    }

    registrarActividad(req, {
      accion: 'EDITAR',
      modulo: 'PENDIENTES',
      registroId: Number(id),
      descripcion: `Subió ${req.files.length} archivo(s) (${tipo}) al pendiente #${id} (Estatus: ${estatusFinal})`
    });

    res.status(201).json({ mensaje: 'Documentos cargados correctamente.' });
  } catch (error) {
    console.error('Error subiendo documentos:', error);
    res.status(500).json({ mensaje: 'Error al subir los documentos.' });
  }
}

// 6. Validar pendiente como terminado (Usuario asignado o Admin)
async function validarTerminado(req, res) {
  const { id } = req.params;
  const esAdmin = req.user.rol === 'ADMIN';

  try {
    const [[pendiente]] = await db.query('SELECT * FROM pendientes WHERE id = ?', [id]);
    if (!pendiente) return res.status(404).json({ mensaje: 'Pendiente no encontrado.' });
    if (!esAdmin && pendiente.asignado_a !== req.user.id) {
      return res.status(403).json({ mensaje: 'Solo el responsable asignado puede validar este pendiente.' });
    }
    if (pendiente.estatus === 'CERRADO') {
      return res.status(400).json({ mensaje: 'Este pendiente ya fue cerrado por el administrador.' });
    }

    await db.query(
      `UPDATE pendientes SET estatus = 'VALIDADO_USUARIO', fecha_validacion = NOW() WHERE id = ?`,
      [id]
    );

    await db.query(
      `INSERT INTO pendiente_comentarios (pendiente_id, usuario_id, comentario)
       VALUES (?, ?, '✅ Validó que el pendiente está terminado y listo para revisión/cierre.')`,
      [id, req.user.id]
    );

    registrarActividad(req, {
      accion: 'CAMBIO_ESTATUS',
      modulo: 'PENDIENTES',
      registroId: Number(id),
      descripcion: `Validó como terminado el pendiente #${id} (VALIDADO_USUARIO)`
    });

    res.json({ mensaje: 'Pendiente validado como terminado.' });
  } catch (error) {
    res.status(500).json({ mensaje: 'Error al validar el pendiente.' });
  }
}

// 7. Cerrar definitivamente un pendiente (Solo ADMIN)
async function cerrarPendiente(req, res) {
  const { id } = req.params;
  try {
    await db.query(
      `UPDATE pendientes SET estatus = 'CERRADO', fecha_cierre = NOW() WHERE id = ?`,
      [id]
    );
    await db.query(
      `INSERT INTO pendiente_comentarios (pendiente_id, usuario_id, comentario)
       VALUES (?, ?, '🔒 Cerró definitivamente el pendiente.')`,
      [id, req.user.id]
    );

    registrarActividad(req, {
      accion: 'CAMBIO_ESTATUS',
      modulo: 'PENDIENTES',
      registroId: Number(id),
      descripcion: `Cerró definitivamente el pendiente #${id} (CERRADO)`
    });

    res.json({ mensaje: 'Pendiente cerrado definitivamente.' });
  } catch (error) {
    res.status(500).json({ mensaje: 'Error al cerrar el pendiente.' });
  }
}

// 8. Agregar comentario de seguimiento
async function agregarComentario(req, res) {
  const { id } = req.params;
  const { comentario } = req.body;
  const esAdmin = req.user.rol === 'ADMIN';

  if (!comentario || comentario.trim() === '') {
    return res.status(400).json({ mensaje: 'Escribe un comentario.' });
  }

  try {
    const [[pendiente]] = await db.query('SELECT asignado_a FROM pendientes WHERE id = ?', [id]);
    if (!pendiente) return res.status(404).json({ mensaje: 'Pendiente no encontrado.' });
    if (!esAdmin && pendiente.asignado_a !== req.user.id) {
      return res.status(403).json({ mensaje: 'Sin permiso para comentar aquí.' });
    }

    await db.query(
      'INSERT INTO pendiente_comentarios (pendiente_id, usuario_id, comentario) VALUES (?, ?, ?)',
      [id, req.user.id, comentario.trim()]
    );
    res.status(201).json({ mensaje: 'Comentario agregado.' });
  } catch (error) {
    res.status(500).json({ mensaje: 'Error al guardar comentario.' });
  }
}

// 9. Eliminar pendiente completo y sus archivos físicos (Solo ADMIN)
async function eliminarPendiente(req, res) {
  const { id } = req.params;
  try {
    const [docs] = await db.query('SELECT archivo_url FROM pendiente_documentos WHERE pendiente_id = ?', [id]);
    for (const d of docs) {
      const rutaLocal = path.join(__dirname, '..', d.archivo_url);
      if (fs.existsSync(rutaLocal)) fs.unlinkSync(rutaLocal);
    }

    await db.query('DELETE FROM pendientes WHERE id = ?', [id]);

    registrarActividad(req, {
      accion: 'ELIMINAR',
      modulo: 'PENDIENTES',
      registroId: Number(id),
      descripcion: `Eliminó el pendiente #${id}`
    });

    res.json({ mensaje: 'Pendiente eliminado permanentemente.' });
  } catch (error) {
    console.error('Error eliminando pendiente:', error);
    res.status(500).json({ mensaje: 'Error al eliminar el pendiente.' });
  }
}

// 10. Exportar pendientes a Excel
async function exportarPendientesExcel(req, res) {
  const { usuario_id, estatus, area } = req.query;
  const esAdmin = req.user.rol === 'ADMIN';

  try {
    let sql = `
      SELECT 
        p.id,
        p.titulo,
        p.descripcion,
        p.area,
        p.prioridad,
        p.estatus,
        p.fecha_limite,
        p.fecha_validacion,
        p.fecha_cierre,
        p.created_at,
        ua.nombre_completo AS asignado_nombre,
        uc.nombre_completo AS creador_nombre,
        (SELECT COUNT(*) FROM pendiente_documentos d WHERE d.pendiente_id = p.id) AS total_documentos,
        (SELECT COUNT(*) FROM pendiente_comentarios c WHERE c.pendiente_id = p.id) AS total_comentarios
      FROM pendientes p
      JOIN usuarios ua ON p.asignado_a = ua.id
      JOIN usuarios uc ON p.creado_por = uc.id
      WHERE 1=1
    `;
    const params = [];

    if (!esAdmin) {
      sql += ' AND p.asignado_a = ?';
      params.push(req.user.id);
    } else if (usuario_id) {
      sql += ' AND p.asignado_a = ?';
      params.push(usuario_id);
    }

    if (estatus) {
      sql += ' AND p.estatus = ?';
      params.push(estatus);
    }

    if (area && area !== 'TODAS') {
      sql += ' AND p.area = ?';
      params.push(area);
    }

    sql += ` ORDER BY FIELD(p.estatus, 'PENDIENTE', 'EN_PROCESO', 'VALIDADO_USUARIO', 'CERRADO'),
             FIELD(p.prioridad, 'URGENTE', 'ALTA', 'MEDIA', 'BAJA'), p.fecha_limite ASC, p.id DESC`;

    const [rows] = await db.query(sql, params);

    const workbook = new ExcelJS.Workbook();
    const ws = workbook.addWorksheet('Pendientes y Seguimiento');

    ws.addRow([esAdmin ? 'REPORTE GENERAL DE PENDIENTES (ADMINISTRADOR)' : `MIS PENDIENTES - ${req.user.nombre_completo.toUpperCase()}`]).font = { bold: true, size: 13 };
    ws.addRow([`Generado el: ${new Date().toLocaleString('es-MX')} | Total de registros: ${rows.length}`]).font = { italic: true, color: { argb: 'FF475569' } };
    ws.addRow([]);

    const headerRow = ws.addRow([
      'ID',
      'ÁREA',
      'TÍTULO',
      'DESCRIPCIÓN',
      'RESPONSABLE',
      'CREADO POR',
      'PRIORIDAD',
      'ESTATUS',
      'FECHA CREACIÓN',
      'FECHA LÍMITE',
      'FECHA VALIDACIÓN',
      'FECHA CIERRE',
      'DOCS ADJUNTOS',
      'COMENTARIOS'
    ]);

    headerRow.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
      cell.font = { color: { argb: 'FFFFFFFF' }, bold: true };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
    });

    const fmtFecha = (f) => (f ? new Date(f).toLocaleDateString('es-MX') : '');

    rows.forEach((p) => {
      ws.addRow([
        p.id,
        p.area || 'Proyectos',
        p.titulo,
        p.descripcion || '',
        p.asignado_nombre,
        p.creador_nombre,
        p.prioridad,
        p.estatus.replace('_', ' '),
        fmtFecha(p.created_at),
        fmtFecha(p.fecha_limite),
        fmtFecha(p.fecha_validacion),
        fmtFecha(p.fecha_cierre),
        Number(p.total_documentos) || 0,
        Number(p.total_comentarios) || 0
      ]);
    });

    ws.columns = [
      { width: 8 },
      { width: 24 },
      { width: 34 },
      { width: 42 },
      { width: 24 },
      { width: 22 },
      { width: 14 },
      { width: 18 },
      { width: 16 },
      { width: 16 },
      { width: 18 },
      { width: 16 },
      { width: 15 },
      { width: 15 }
    ];

    const nombreArchivo = esAdmin ? 'Reporte_Pendientes_General.xlsx' : 'Mis_Pendientes.xlsx';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=${nombreArchivo}`);

    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    console.error('Error exportando pendientes a Excel:', error);
    res.status(500).json({ mensaje: 'Error al generar el archivo Excel.' });
  }
}

module.exports = {
  listarPendientes,
  obtenerDetallePendiente,
  crearPendiente,
  actualizarPendiente,
  subirDocumentosPendiente,
  validarTerminado,
  cerrarPendiente,
  agregarComentario,
  eliminarPendiente,
  exportarPendientesExcel
};