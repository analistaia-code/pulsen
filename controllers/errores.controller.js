const fs = require('fs');
const path = require('path');
const db = require('../config/db');
const ExcelJS = require('exceljs');
const { registrarActividad } = require('../services/auditoria.service');

// 1. Listar incidencias (con filtros opcionales por persona, tipo y estatus)
async function listarErrores(req, res) {
  const { usuario_id, tipo_error, estatus } = req.query;

  try {
    let sql = `
      SELECT e.*, u.nombre_completo AS persona_nombre, a.nombre_completo AS admin_nombre
      FROM bitacora_errores e
      JOIN usuarios u ON e.usuario_id = u.id
      JOIN usuarios a ON e.registrado_por = a.id
      WHERE 1=1
    `;
    const params = [];

    if (usuario_id) {
      sql += ' AND e.usuario_id = ?';
      params.push(usuario_id);
    }
    if (tipo_error) {
      sql += ' AND e.tipo_error = ?';
      params.push(tipo_error);
    }
    if (estatus) {
      sql += ' AND e.estatus = ?';
      params.push(estatus);
    }

    sql += ' ORDER BY e.fecha_incidencia DESC, e.id DESC';

    const [rows] = await db.query(sql, params);
    res.json(rows);
  } catch (error) {
    console.error('Error listando bitácora de errores:', error);
    res.status(500).json({ mensaje: 'Error al consultar la bitácora de errores.' });
  }
}

// 2. Registrar nuevo error documental o práctico
async function crearError(req, res) {
  const { usuario_id, tipo_error, severidad, titulo, descripcion, accion_correctiva, fecha_incidencia } = req.body;

  if (!usuario_id || !titulo || !descripcion) {
    return res.status(400).json({ mensaje: 'Persona, título y descripción son obligatorios.' });
  }

  const tipoValido = tipo_error === 'PRACTICO' ? 'PRACTICO' : 'DOCUMENTAL';
  const sevValida = ['LEVE', 'MODERADO', 'GRAVE'].includes(severidad) ? severidad : 'MODERADO';
  const fecha = fecha_incidencia || new Date().toISOString().slice(0, 10);
  const evidenciaUrl = req.file ? `/uploads_pendientes/${req.file.filename}` : null;
  const evidenciaNombre = req.file ? req.file.originalname : null;

  try {
    const [result] = await db.query(
      `INSERT INTO bitacora_errores 
       (usuario_id, tipo_error, severidad, titulo, descripcion, accion_correctiva, fecha_incidencia, evidencia_url, evidencia_nombre, registrado_por)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(usuario_id),
        tipoValido,
        sevValida,
        titulo.trim(),
        descripcion.trim(),
        accion_correctiva ? accion_correctiva.trim() : null,
        fecha,
        evidenciaUrl,
        evidenciaNombre,
        req.user.id
      ]
    );

    registrarActividad(req, {
      accion: 'CREAR',
      modulo: 'BITACORA_ERRORES',
      registroId: result.insertId,
      descripcion: `Registró incidencia "${titulo.trim()}" (${tipoValido} - ${sevValida})`,
      detalles: { usuario_afectado_id: Number(usuario_id) }
    });

    res.status(201).json({ mensaje: 'Incidencia registrada en la bitácora.' });
  } catch (error) {
    console.error('Error creando incidencia:', error);
    res.status(500).json({ mensaje: 'Error al registrar la incidencia.' });
  }
}

// 3. Actualizar incidencia completa (o solo estatus/campos parciales)
async function actualizarError(req, res) {
  const { id } = req.params;
  const {
    usuario_id,
    tipo_error,
    severidad,
    titulo,
    descripcion,
    accion_correctiva,
    fecha_incidencia,
    estatus
  } = req.body;

  try {
    const [[actual]] = await db.query('SELECT * FROM bitacora_errores WHERE id = ?', [id]);
    if (!actual) {
      return res.status(404).json({ mensaje: 'Registro no encontrado.' });
    }

    const tipoValido = tipo_error
      ? (tipo_error === 'PRACTICO' ? 'PRACTICO' : 'DOCUMENTAL')
      : actual.tipo_error;

    const sevValida = ['LEVE', 'MODERADO', 'GRAVE'].includes(severidad)
      ? severidad
      : actual.severidad;

    const estValido = ['ABIERTO', 'EN_SEGUIMIENTO', 'RESUELTO'].includes(estatus)
      ? estatus
      : actual.estatus;

    const tituloFinal = titulo !== undefined ? titulo.trim() : actual.titulo;

    let evidenciaUrl = actual.evidencia_url;
    let evidenciaNombre = actual.evidencia_nombre;

    if (req.file) {
      if (actual.evidencia_url) {
        const rutaAnterior = path.join(__dirname, '..', actual.evidencia_url);
        if (fs.existsSync(rutaAnterior)) fs.unlinkSync(rutaAnterior);
      }
      evidenciaUrl = `/uploads_pendientes/${req.file.filename}`;
      evidenciaNombre = req.file.originalname;
    }

    await db.query(
      `UPDATE bitacora_errores 
       SET usuario_id = ?,
           tipo_error = ?,
           severidad = ?,
           titulo = ?,
           descripcion = ?,
           accion_correctiva = ?,
           fecha_incidencia = ?,
           estatus = ?,
           evidencia_url = ?,
           evidencia_nombre = ?
       WHERE id = ?`,
      [
        usuario_id ? Number(usuario_id) : actual.usuario_id,
        tipoValido,
        sevValida,
        tituloFinal,
        descripcion !== undefined ? descripcion.trim() : actual.descripcion,
        accion_correctiva !== undefined ? (accion_correctiva.trim() || null) : actual.accion_correctiva,
        fecha_incidencia || actual.fecha_incidencia,
        estValido,
        evidenciaUrl,
        evidenciaNombre,
        id
      ]
    );

    registrarActividad(req, {
      accion: 'EDITAR',
      modulo: 'BITACORA_ERRORES',
      registroId: Number(id),
      descripcion: `Editó incidencia #${id} ("${tituloFinal}") - Estatus: ${estValido}`
    });

    res.json({ mensaje: 'Registro actualizado correctamente.' });
  } catch (error) {
    console.error('Error actualizando incidencia:', error);
    res.status(500).json({ mensaje: 'Error al actualizar el registro.' });
  }
}

// 4. Eliminar registro y su archivo adjunto si existe
async function eliminarError(req, res) {
  const { id } = req.params;
  try {
    const [[row]] = await db.query('SELECT titulo, evidencia_url FROM bitacora_errores WHERE id = ?', [id]);
    if (row?.evidencia_url) {
      const ruta = path.join(__dirname, '..', row.evidencia_url);
      if (fs.existsSync(ruta)) fs.unlinkSync(ruta);
    }
    await db.query('DELETE FROM bitacora_errores WHERE id = ?', [id]);

    registrarActividad(req, {
      accion: 'ELIMINAR',
      modulo: 'BITACORA_ERRORES',
      registroId: Number(id),
      descripcion: `Eliminó incidencia #${id}${row?.titulo ? ` ("${row.titulo}")` : ''} de la bitácora`
    });

    res.json({ mensaje: 'Registro eliminado.' });
  } catch (error) {
    console.error('Error eliminando registro:', error);
    res.status(500).json({ mensaje: 'Error al eliminar el registro.' });
  }
}

// 5. Exportar bitácora a Excel
async function exportarErroresExcel(req, res) {
  const { usuario_id, tipo_error, estatus } = req.query;

  try {
    let sql = `
      SELECT e.*, u.nombre_completo AS persona_nombre, a.nombre_completo AS admin_nombre
      FROM bitacora_errores e
      JOIN usuarios u ON e.usuario_id = u.id
      JOIN usuarios a ON e.registrado_por = a.id
      WHERE 1=1
    `;
    const params = [];

    if (usuario_id) {
      sql += ' AND e.usuario_id = ?';
      params.push(usuario_id);
    }
    if (tipo_error) {
      sql += ' AND e.tipo_error = ?';
      params.push(tipo_error);
    }
    if (estatus) {
      sql += ' AND e.estatus = ?';
      params.push(estatus);
    }

    sql += ' ORDER BY e.fecha_incidencia DESC, e.id DESC';
    const [rows] = await db.query(sql, params);

    const workbook = new ExcelJS.Workbook();
    const ws = workbook.addWorksheet('Bitácora de Errores');

    ws.addRow(['REPORTE DE BITÁCORA DE ERRORES DOCUMENTALES Y PRÁCTICOS']).font = { bold: true, size: 13 };
    ws.addRow([`Generado el: ${new Date().toLocaleString('es-MX')} | Total de registros: ${rows.length}`]).font = {
      italic: true,
      color: { argb: 'FF475569' }
    };
    ws.addRow([]);

    const headerRow = ws.addRow([
      'ID',
      'FECHA EVENTO',
      'PERSONA INVOLUCRADA',
      'TIPO DE ERROR',
      'SEVERIDAD',
      'TÍTULO',
      'DESCRIPCIÓN DETALLADA',
      'ACCIÓN CORRECTIVA',
      'ESTATUS',
      'EVIDENCIA ADJUNTA',
      'REGISTRADO POR'
    ]);

    headerRow.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
      cell.font = { color: { argb: 'FFFFFFFF' }, bold: true };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
    });

    rows.forEach((e) => {
      ws.addRow([
        e.id,
        e.fecha_incidencia ? new Date(e.fecha_incidencia).toLocaleDateString('es-MX') : '',
        e.persona_nombre,
        e.tipo_error === 'DOCUMENTAL' ? 'Documental' : 'Práctico',
        e.severidad,
        e.titulo,
        e.descripcion,
        e.accion_correctiva || '',
        e.estatus.replace('_', ' '),
        e.evidencia_nombre || 'Sin archivo',
        e.admin_nombre
      ]);
    });

    ws.columns = [
      { width: 8 },
      { width: 15 },
      { width: 25 },
      { width: 16 },
      { width: 14 },
      { width: 32 },
      { width: 45 },
      { width: 38 },
      { width: 18 },
      { width: 24 },
      { width: 22 }
    ];

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=Bitacora_Errores.xlsx');

    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    console.error('Error exportando bitácora a Excel:', error);
    res.status(500).json({ mensaje: 'Error al generar el reporte en Excel.' });
  }
}

module.exports = {
  listarErrores,
  exportarErroresExcel,
  crearError,
  actualizarError,
  eliminarError
};