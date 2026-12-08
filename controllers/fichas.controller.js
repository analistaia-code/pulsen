
const fs = require('fs');
const path = require('path');
const { GoogleGenAI } = require('@google/genai');
const {
  Document,
  Packer,
  Paragraph,
  TextRun,
  Table,
  TableRow,
  TableCell,
  WidthType,
  ImageRun,
  HeadingLevel,
  AlignmentType
} = require('docx');
const db = require('../config/db');
const { registrarActividad } = require('../services/auditoria.service');

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

async function generarConRespaldo(partesPrompt) {
  const modelos = ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-2.5-flash-lite'];
  let ultimoError = null;

  for (const modelo of modelos) {
    for (let intento = 1; intento <= 2; intento++) {
      try {
        return await ai.models.generateContent({
          model: modelo,
          contents: partesPrompt,
          config: {
            temperature: 0.25,
            responseMimeType: 'application/json'
          }
        });
      } catch (err) {
        ultimoError = err;
        const status = err?.status || err?.code;
        // Si es saturación temporal (503) o límite de velocidad (429), espera 2s y reintenta
        if (status === 503 || status === 429) {
          console.warn(`⚠️ Modelo ${modelo} saturado (intento ${intento}), reintentando...`);
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        // Si el modelo no existe (404), pasa directo al siguiente modelo de la lista
        if (status === 404) break;
        throw err;
      }
    }
  }

  throw ultimoError;
}

function archivoAParteGenerativa(filePath, mimeType) {
  return {
    inlineData: {
      data: Buffer.from(fs.readFileSync(filePath)).toString('base64'),
      mimeType
    }
  };
}

// 1. Generar ficha técnica con IA y guardarla automáticamente en MySQL
exports.generarFichaTecnica = async (req, res) => {
  try {
    const { descripcion = '', nombre_producto = '', marca_modelo = '' } = req.body;
    const archivoEjemplo = req.files?.ejemplo?.[0] || null;
    const fotosProducto = req.files?.fotos || [];

    if (!descripcion.trim() && fotosProducto.length === 0) {
      return res.status(400).json({
        message: 'Proporciona al menos una descripción del artículo o fotografías.'
      });
    }

    const partesPrompt = [];

    const instrucciones = `
Eres un ingeniero especialista en documentación técnica y licitaciones.
Tu tarea es redactar una FICHA TÉCNICA profesional para un artículo nuevo, imitando fielmente la estructura, tono, secciones, nivel de detalle y estilo del ARCHIVO DE EJEMPLO proporcionado (si se adjuntó uno).

Datos proporcionados por el usuario:
- Nombre del artículo: ${nombre_producto || 'Inferir de la descripción/fotos'}
- Marca / Modelo: ${marca_modelo || 'Inferir si es visible o indicar N/A'}
- Descripción e información base: ${descripcion}

Instrucciones críticas:
1. Analiza el ARCHIVO DE EJEMPLO (si existe) para replicar exactamente sus secciones (ej. Datos Generales, Descripción Técnica, Especificaciones Físicas, Materiales, Normatividad/Garantía, Aplicaciones). Si no hay ejemplo, usa un estándar profesional de licitación.
2. Analiza las FOTOGRAFÍAS DEL ARTÍCULO para enriquecer la descripción visual (acabados, puertos, componentes visibles, ergonomía, materiales) sin inventar datos falsos que contradigan la descripción.
3. Responde ÚNICAMENTE con un objeto JSON válido (sin bloques markdown \`\`\`json) con esta estructura exacta:
{
  "titulo_ficha": "Título formal de la ficha técnica",
  "codigo_referencia": "Código o modelo sugerido",
  "subtitulo": "Categoría o línea del producto",
  "resumen_ejecutivo": "Párrafo descriptivo profesional del artículo",
  "secciones": [
    {
      "titulo_seccion": "Nombre de la sección (imitando el ejemplo)",
      "tipo": "tabla",
      "filas": [
        { "parametro": "Característica", "valor": "Especificación detallada" }
      ]
    },
    {
      "titulo_seccion": "Otra sección narrativa (ej. Alcance / Garantía / Observaciones)",
      "tipo": "lista",
      "items": ["Punto 1", "Punto 2"]
    }
  ],
  "pies_de_foto": ["Descripción técnica breve para cada fotografía subida, en orden"]
}
`;

    partesPrompt.push(instrucciones);

    if (archivoEjemplo) {
      const mimesSoportados = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
      if (mimesSoportados.includes(archivoEjemplo.mimetype)) {
        partesPrompt.push('--- INICIO ARCHIVO DE EJEMPLO A IMITAR ---');
        partesPrompt.push(archivoAParteGenerativa(archivoEjemplo.path, archivoEjemplo.mimetype));
        partesPrompt.push('--- FIN ARCHIVO DE EJEMPLO ---');
      } else if (archivoEjemplo.mimetype === 'text/plain') {
        const textoEjemplo = fs.readFileSync(archivoEjemplo.path, 'utf8');
        partesPrompt.push(`--- EJEMPLO DE TEXTO A IMITAR ---\n${textoEjemplo}\n--- FIN EJEMPLO ---`);
      }
    }

    if (fotosProducto.length > 0) {
      partesPrompt.push('--- FOTOGRAFÍAS DEL ARTÍCULO NUEVO ---');
      for (const foto of fotosProducto) {
        partesPrompt.push(archivoAParteGenerativa(foto.path, foto.mimetype));
      }
    }

    const response = await generarConRespaldo(partesPrompt);

    const fichaJson = JSON.parse(response.text);
    fichaJson.fotos_urls = fotosProducto.map((f) => `/uploads_fichas/${f.filename}`);
    fichaJson.fotos_rutas_locales = fotosProducto.map((f) => f.filename);

    // Guardar en MySQL para consulta posterior
    const [ins] = await db.query(
      `INSERT INTO fichas_tecnicas
       (titulo_ficha, codigo_referencia, subtitulo, marca_modelo, resumen_ejecutivo, contenido_json, fotos_json, creado_por)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        (fichaJson.titulo_ficha || nombre_producto || 'Ficha Técnica').slice(0, 250),
        (fichaJson.codigo_referencia || '').slice(0, 95),
        (fichaJson.subtitulo || '').slice(0, 250),
        (marca_modelo || '').slice(0, 145),
        fichaJson.resumen_ejecutivo || '',
        JSON.stringify(fichaJson),
        JSON.stringify(fichaJson.fotos_urls),
        req.user?.id || null
      ]
    );

    fichaJson.id = ins.insertId;

    await registrarActividad(req, {
      accion: 'CREAR',
      modulo: 'FICHAS_TECNICAS',
      registroId: ins.insertId,
      descripcion: `Generó y guardó ficha técnica #${ins.insertId}: ${fichaJson.titulo_ficha}`
    });

    res.status(201).json({
      message: 'Ficha técnica generada y almacenada correctamente',
      id: ins.insertId,
      ficha: fichaJson
    });
  } catch (error) {
    console.error('❌ Error generando ficha técnica con IA:', error);
    res.status(500).json({
      message: 'No se pudo generar la ficha técnica con IA.',
      error: error.message
    });
  }
};

// 2. Listar historial de fichas técnicas almacenadas (con búsqueda)
exports.listarFichas = async (req, res) => {
  try {
    const { q = '' } = req.query;
    const condiciones = ['1=1'];
    const params = [];

    if (q && q.trim() !== '') {
      condiciones.push('(f.titulo_ficha LIKE ? OR f.codigo_referencia LIKE ? OR f.marca_modelo LIKE ? OR f.subtitulo LIKE ?)');
      const like = `%${q.trim()}%`;
      params.push(like, like, like, like);
    }

    const [rows] = await db.query(
      `SELECT f.id, f.titulo_ficha, f.codigo_referencia, f.subtitulo, f.marca_modelo,
              f.fotos_json, f.created_at, u.nombre_completo AS creado_por_nombre
       FROM fichas_tecnicas f
       LEFT JOIN usuarios u ON f.creado_por = u.id
       WHERE ${condiciones.join(' AND ')}
       ORDER BY f.id DESC`,
      params
    );

    const data = rows.map((r) => ({
      ...r,
      fotos_urls: r.fotos_json ? JSON.parse(r.fotos_json) : []
    }));

    res.json(data);
  } catch (error) {
    console.error('❌ Error al listar fichas técnicas:', error);
    res.status(500).json({ message: 'Error al consultar el historial de fichas técnicas.' });
  }
};

// 3. Obtener el detalle completo de una ficha guardada por su ID
exports.obtenerFichaPorId = async (req, res) => {
  try {
    const [[row]] = await db.query(
      `SELECT f.*, u.nombre_completo AS creado_por_nombre
       FROM fichas_tecnicas f
       LEFT JOIN usuarios u ON f.creado_por = u.id
       WHERE f.id = ? LIMIT 1`,
      [req.params.id]
    );

    if (!row) {
      return res.status(404).json({ message: 'Ficha técnica no encontrada.' });
    }

    const ficha = JSON.parse(row.contenido_json);
    ficha.id = row.id;
    ficha.created_at = row.created_at;
    ficha.creado_por_nombre = row.creado_por_nombre;

    res.json(ficha);
  } catch (error) {
    console.error('❌ Error al obtener ficha técnica:', error);
    res.status(500).json({ message: 'Error al cargar la ficha técnica.' });
  }
};

// 4. Eliminar una ficha del repositorio
exports.eliminarFicha = async (req, res) => {
  try {
    const [result] = await db.query('DELETE FROM fichas_tecnicas WHERE id = ?', [req.params.id]);
    if (result.affectedRows === 0) {
      return res.status(404).json({ message: 'Ficha no encontrada.' });
    }

    await registrarActividad(req, {
      accion: 'ELIMINAR',
      modulo: 'FICHAS_TECNICAS',
      registroId: Number(req.params.id),
      descripcion: `Eliminó la ficha técnica #${req.params.id}`
    });

    res.json({ message: 'Ficha técnica eliminada.' });
  } catch (error) {
    res.status(500).json({ message: 'Error al eliminar la ficha técnica.' });
  }
};

// 5. Exportar a Word (.docx)
exports.exportarDocx = async (req, res) => {
  try {
    const { ficha } = req.body;
    if (!ficha) return res.status(400).json({ message: 'Datos de ficha requeridos.' });

    const children = [
      new Paragraph({
        text: ficha.titulo_ficha || 'FICHA TÉCNICA',
        heading: HeadingLevel.HEADING_1,
        alignment: AlignmentType.CENTER
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        children: [
          new TextRun({
            text: `${ficha.subtitulo || ''}  |  Ref: ${ficha.codigo_referencia || 'N/A'}`,
            bold: true,
            color: '475569'
          })
        ]
      }),
      new Paragraph({ text: '' }),
      new Paragraph({ text: 'DESCRIPCIÓN GENERAL', heading: HeadingLevel.HEADING_2 }),
      new Paragraph({ text: ficha.resumen_ejecutivo || '' }),
      new Paragraph({ text: '' })
    ];

    if (Array.isArray(ficha.fotos_rutas_locales) && ficha.fotos_rutas_locales.length > 0) {
      children.push(new Paragraph({ text: 'EVIDENCIA FOTOGRÁFICA', heading: HeadingLevel.HEADING_2 }));

      for (let i = 0; i < ficha.fotos_rutas_locales.length; i++) {
        const imgPath = path.join(__dirname, '..', 'uploads_fichas', path.basename(ficha.fotos_rutas_locales[i]));
        if (fs.existsSync(imgPath)) {
          children.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              children: [
                new ImageRun({
                  data: fs.readFileSync(imgPath),
                  transformation: { width: 320, height: 220 }
                })
              ]
            })
          );
          if (ficha.pies_de_foto?.[i]) {
            children.push(
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [new TextRun({ text: ficha.pies_de_foto[i], italics: true, size: 18 })]
              })
            );
          }
        }
      }
      children.push(new Paragraph({ text: '' }));
    }

    for (const sec of ficha.secciones || []) {
      children.push(new Paragraph({ text: sec.titulo_seccion.toUpperCase(), heading: HeadingLevel.HEADING_2 }));

      if (sec.tipo === 'tabla' && Array.isArray(sec.filas)) {
        const rows = sec.filas.map(
          (f) =>
            new TableRow({
              children: [
                new TableCell({
                  width: { size: 35, type: WidthType.PERCENTAGE },
                  children: [new Paragraph({ children: [new TextRun({ text: String(f.parametro || ''), bold: true })] })]
                }),
                new TableCell({
                  width: { size: 65, type: WidthType.PERCENTAGE },
                  children: [new Paragraph({ text: String(f.valor || '') })]
                })
              ]
            })
        );
        children.push(new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows }));
      } else if (Array.isArray(sec.items)) {
        for (const item of sec.items) {
          children.push(new Paragraph({ text: `• ${item}` }));
        }
      }
      children.push(new Paragraph({ text: '' }));
    }

    const doc = new Document({ sections: [{ children }] });
    const buffer = await Packer.toBuffer(doc);

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="Ficha_Tecnica_${Date.now()}.docx"`);
    res.send(buffer);
  } catch (error) {
    console.error('❌ Error exportando DOCX:', error);
    res.status(500).json({ message: 'Error al generar el documento Word.' });
  }
};