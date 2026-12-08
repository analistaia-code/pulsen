const cron = require('node-cron');
const axios = require('axios');
const cheerio = require('cheerio');
const https = require('https');
const fs = require('fs');
const puppeteer = require('puppeteer-core');
const db = require('../config/db');
const { enviarWhatsApp } = require('./whatsapp.service');

const httpsAgent = new https.Agent({ rejectUnauthorized: false });

// Detectar Chrome o Edge local en Windows para Puppeteer
const rutasNavegador = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];
const executablePath = rutasNavegador.find((ruta) => fs.existsSync(ruta));

/**
 * Busca coincidencias con las alertas activas y notifica por WhatsApp
 */
async function evaluarAlertasNuevaLicitacion(licitacion) {
  try {
    const [alertas] = await db.query(
      `SELECT a.palabra_clave, a.entidad_federativa, u.nombre_completo, u.telefono
       FROM licitacion_alertas a
       INNER JOIN usuarios u ON a.usuario_id = u.id
       WHERE a.activa = 1 AND u.activo = 1 AND u.telefono IS NOT NULL`
    );

    const textoBusqueda = `${licitacion.titulo} ${licitacion.dependencia} ${licitacion.resumen || ''}`.toLowerCase();

    for (const alerta of alertas) {
      const palabra = alerta.palabra_clave.toLowerCase().trim();
      if (!palabra || !textoBusqueda.includes(palabra)) continue;

      if (
        alerta.entidad_federativa &&
        alerta.entidad_federativa.toLowerCase() !== 'nacional' &&
        !licitacion.entidad_federativa.toLowerCase().includes(alerta.entidad_federativa.toLowerCase())
      ) {
        continue;
      }

      const msg =
        `🔔 *Nueva Licitación Detectada (${alerta.palabra_clave})*\n\n` +
        `📄 *Folio:* ${licitacion.numero_procedimiento}\n` +
        `🏛️ *Dependencia:* ${licitacion.dependencia}\n` +
        `📌 *Objeto:* ${licitacion.titulo}\n` +
        `🔗 *Enlace:* ${licitacion.url_origen || 'Consulta en el sistema'}`;

      await enviarWhatsApp(alerta.telefono, msg);
    }
  } catch (err) {
    console.error('⚠️ Error evaluando alertas de licitación:', err.message);
  }
}

/**
 * Helper común para guardar en MySQL si no existe y disparar alertas
 */
async function guardarSiEsNueva(lic) {
  const [[existe]] = await db.query(
    'SELECT id FROM licitaciones WHERE numero_procedimiento = ? LIMIT 1',
    [lic.numero_procedimiento]
  );

  if (existe) return false;

  await db.query(
    `INSERT INTO licitaciones
     (numero_procedimiento, titulo, dependencia, entidad_federativa, tipo_contratacion, caracter, fecha_publicacion, fecha_apertura, estatus, url_origen, resumen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'VIGENTE', ?, ?)`,
    [
      lic.numero_procedimiento,
      lic.titulo,
      lic.dependencia,
      lic.entidad_federativa || 'Nacional',
      lic.tipo_contratacion || 'LICITACION_PUBLICA',
      lic.caracter || 'NACIONAL',
      lic.fecha_publicacion || null,
      lic.fecha_apertura || null,
      lic.url_origen || null,
      lic.resumen || ''
    ]
  );

  await evaluarAlertasNuevaLicitacion(lic);
  return true;
}

/**
 * FUENTE 1: Diario Oficial de la Federación (DOF)
 */
async function sincronizarDOF() {
  console.log('🔎 [1/2] Buscando convocatorias del día en DOF...');
  let nuevas = 0;
  let encontradas = 0;

  try {
    const hoy = new Date();
    const dd = String(hoy.getDate()).padStart(2, '0');
    const mm = String(hoy.getMonth() + 1).padStart(2, '0');
    const yyyy = hoy.getFullYear();

    const urlSumario = `https://www.dof.gob.mx/index.php?year=${yyyy}&month=${mm}&day=${dd}`;
    const { data: html } = await axios.get(urlSumario, {
      httpsAgent,
      timeout: 20000,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
    });

    const $ = cheerio.load(html);
    const candidatos = [];

    $('a[href*="nota_detalle.php"]').each((_, el) => {
      const tituloNota = $(el).text().replace(/\s+/g, ' ').trim();
      const href = $(el).attr('href');
      if (!tituloNota || !href) return;

      const esConvocatoria =
        /convocatoria|licitaci[oó]n|invitaci[oó]n a cuando menos tres|concurso p[uú]blico/i.test(tituloNota) ||
        /\b(LA|LO|IA|IO|AD)-[A-Z0-9-]+\b/i.test(tituloNota);

      if (esConvocatoria) {
        const matchFolio = tituloNota.match(/\b((?:LA|LO|IA|IO|AD|LPN|LPI)-[A-Z0-9-]+)\b/i);
        const urlCompleta = href.startsWith('http')
          ? href
          : `https://www.dof.gob.mx/${href.replace(/^\//, '')}`;

        const matchCodigo = urlCompleta.match(/codigo=(\d+)/);
        const folio = matchFolio
          ? matchFolio[1].toUpperCase()
          : `DOF-${yyyy}${mm}${dd}-${matchCodigo ? matchCodigo[1] : Math.floor(Math.random() * 10000)}`;

        candidatos.push({
          numero_procedimiento: folio,
          titulo: tituloNota.slice(0, 490),
          dependencia: 'Gobierno Federal (DOF)',
          entidad_federativa: 'Nacional',
          tipo_contratacion: /invitaci[oó]n/i.test(tituloNota) ? 'INVITACION_A_3' : 'LICITACION_PUBLICA',
          caracter: /internacional/i.test(tituloNota) ? 'INTERNACIONAL' : 'NACIONAL',
          fecha_publicacion: `${yyyy}-${mm}-${dd}`,
          url_origen: urlCompleta,
          resumen: 'Importada automáticamente desde el Diario Oficial de la Federación (DOF).'
        });
      }
    });

    encontradas = candidatos.length;
    for (const lic of candidatos) {
      if (await guardarSiEsNueva(lic)) nuevas++;
    }
  } catch (err) {
    console.error('⚠️ Error en scraper DOF:', err.message);
  }

  return { encontradas, nuevas };
}

/**
 * FUENTE 2: ComprasMX (Portal de Contrataciones Públicas Federales) vía Puppeteer
 */
async function sincronizarComprasMX() {
  console.log('🔎 [2/2] Buscando procedimientos vigentes en ComprasMX con Puppeteer...');
  let nuevas = 0;
  let encontradas = 0;

  if (!executablePath) {
    console.warn('⚠️ No se encontró Chrome/Edge local para ejecutar Puppeteer en ComprasMX.');
    return { encontradas: 0, nuevas: 0 };
  }

  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath,
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu'
      ]
    });

    const page = await browser.newPage();
    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
    );

    // Navegar al buscador público de procedimientos de ComprasMX
    await page.goto('https://comprasmx.buengobierno.gob.mx/sitiopublico/#/', {
      waitUntil: 'networkidle2',
      timeout: 45000
    });

    // Esperar a que cargue la tabla dinámica o tarjetas de procedimientos
    await page.waitForSelector('table tbody tr, .mat-mdc-row, .p-datatable-tbody tr', {
      timeout: 20000
    }).catch(() => {});

    // Extraer filas visibles de la tabla de procedimientos
    const registros = await page.evaluate(() => {
      const filas = Array.from(
        document.querySelectorAll('table tbody tr, .mat-mdc-row, .p-datatable-tbody tr')
      );

      return filas
        .map((tr) => {
          const celdas = Array.from(tr.querySelectorAll('td, .mat-mdc-cell')).map((td) =>
            td.innerText.replace(/\s+/g, ' ').trim()
          );
          const linkEl = tr.querySelector('a[href]');
          return {
            celdas,
            href: linkEl ? linkEl.href : window.location.href
          };
        })
        .filter((item) => item.celdas.length >= 3);
    });

    const hoyISO = new Date().toISOString().slice(0, 10);

    for (const row of registros) {
      const textoCompleto = row.celdas.join(' | ');
      // Identificar folio estándar de ComprasMX (ej. LA-012-000-999-N-10-2026)
      const matchFolio = textoCompleto.match(/\b((?:LA|LO|IA|IO|AD|LPN|LPI)-[A-Z0-9-]+)\b/i);
      const folio = matchFolio
        ? matchFolio[1].toUpperCase()
        : row.celdas[0]?.slice(0, 80) || '';

      if (!folio || folio.length < 5) continue;

      // Extraer dependencia y descripción de las columnas más largas
      const columnasTexto = row.celdas.filter((c) => c !== folio && c.length > 8);
      const dependencia = (columnasTexto[0] || 'Dependencia Federal (ComprasMX)').slice(0, 240);
      const titulo = (columnasTexto[1] || columnasTexto[0] || folio).slice(0, 490);

      encontradas++;
      const lic = {
        numero_procedimiento: folio,
        titulo,
        dependencia,
        entidad_federativa: 'Nacional',
        tipo_contratacion: /invitaci[oó]n/i.test(textoCompleto)
          ? 'INVITACION_A_3'
          : /adjudicaci[oó]n/i.test(textoCompleto)
          ? 'ADJUDICACION_DIRECTA'
          : 'LICITACION_PUBLICA',
        caracter: /internacional/i.test(textoCompleto) ? 'INTERNACIONAL' : 'NACIONAL',
        fecha_publicacion: hoyISO,
        url_origen: row.href,
        resumen: `Importada automáticamente desde ComprasMX. Datos detectados: ${textoCompleto.slice(0, 350)}`
      };

      if (await guardarSiEsNueva(lic)) nuevas++;
    }
  } catch (err) {
    console.error('⚠️ Error en scraper ComprasMX (Puppeteer):', err.message);
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }

  return { encontradas, nuevas };
}

/**
 * Orquestador principal: ejecuta DOF y ComprasMX y consolida resultados
 */
async function sincronizarPortales() {
  const resDOF = await sincronizarDOF();
  const resComprasMX = await sincronizarComprasMX();

  const totalEncontradas = resDOF.encontradas + resComprasMX.encontradas;
  const totalNuevas = resDOF.nuevas + resComprasMX.nuevas;

  console.log(
    `✅ Sincronización completa -> DOF: ${resDOF.nuevas} nuevas | ComprasMX: ${resComprasMX.nuevas} nuevas`
  );

  return {
    encontradas: totalEncontradas,
    nuevas: totalNuevas,
    detalle: { dof: resDOF, comprasmx: resComprasMX }
  };
}

/**
 * Programa la ejecución automática de lunes a viernes a las 8:30 AM y 2:00 PM
 */
function iniciarBuscadorAutomaticoLicitaciones() {
  cron.schedule(
    '30 8,14 * * 1-5',
    async () => {
      await sincronizarPortales();
    },
    { timezone: 'America/Mexico_City' }
  );

  console.log('🕒 Buscador automático (DOF + ComprasMX) programado L-V 08:30 y 14:00 hrs.');
}

module.exports = {
  iniciarBuscadorAutomaticoLicitaciones,
  sincronizarPortales
};