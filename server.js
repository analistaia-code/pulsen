const manejarErrorNoFatalWhatsApp = (err) => {
  if (err?.code === 'EBUSY' || err?.message?.includes('whatsapp_session')) {
    console.warn('⚠️ Advertencia no fatal en sesión de WhatsApp:', err.message);
    return true;
  }
  return false;
};

process.on('uncaughtException', (err) => {
  if (manejarErrorNoFatalWhatsApp(err)) return;
  console.error('❌ Error no capturado:', err);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  if (manejarErrorNoFatalWhatsApp(reason)) return;
  console.error('❌ Promesa rechazada no manejada:', reason);
});

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const { asegurarAdminInicial } = require('./controllers/auth.controller');
const authRoutes = require('./routes/auth.routes');
const pendienteRoutes = require('./routes/pendiente.routes');
const erroresRoutes = require('./routes/errores.routes');
const { verificarToken, soloAdmin } = require('./middlewares/auth.middleware');
const { listarLogs } = require('./controllers/auditoria.controller');
const { iniciarRecordatoriosCada24Horas } = require('./services/notificaciones.service');
const licitacionesRoutes = require('./routes/licitaciones.routes');
const { iniciarBuscadorAutomaticoLicitaciones } = require('./services/scraperLicitaciones.service');
const fichasRoutes = require('./routes/fichas.routes'); // <-- AGREGAR ESTA LÍNEA

const app = express();
const PORT = process.env.PORT || 3001;

const uploadDir = path.join(__dirname, 'uploads_pendientes');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

app.use(cors());
app.use(express.json());

//Para generar QR
app.get('/qr', (req, res) => {
  if (!global.qrImage) {
    return res.send('<h2>WhatsApp ya está conectado o aún está cargando. Recarga en 5 segundos.</h2>');
  }
  res.send(`
    <html>
      <body style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;font-family:sans-serif;background:#f4f4f4;">
        <div style="background:white;padding:30px;border-radius:12px;box-shadow:0 4px 12px rgba(0,0,0,0.1);text-align:center;">
          <h2>Vincula tu WhatsApp</h2>
          <img src="${global.qrImage}" width="280" height="280" />
          <p style="color:#666;">Si el código caduca, recarga esta página (F5).</p>
        </div>
      </body>
    </html>
  `);
});


// 1. Archivos subidos y rutas de la API (SIEMPRE antes de servir el frontend)
app.use('/uploads_pendientes', express.static(uploadDir));
app.use('/api/auth', authRoutes);
app.use('/api/pendientes', pendienteRoutes);
app.use('/api/errores', erroresRoutes);
app.get('/api/auditoria', verificarToken, soloAdmin, listarLogs);
app.use('/api/licitaciones', licitacionesRoutes);
app.use('/uploads_fichas', express.static(path.join(__dirname, 'uploads_fichas')));
app.use('/api/fichas-tecnicas', fichasRoutes);



// Evitar devolver index.html si una ruta de API no existe
app.use('/api', (req, res) => {
  res.status(404).json({ message: 'Endpoint de API no encontrado' });
});

// 2. Servir el frontend compilado de Angular desde la carpeta /public
const publicDir = path.join(__dirname, 'public');
app.use(express.static(publicDir));

// Redirigir cualquier ruta de Angular (/tablero, /licitaciones, /errores, /usuarios) al index.html
app.use((req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

// Escuchar en 0.0.0.0 para aceptar conexiones de toda la red local
app.listen(PORT, '0.0.0.0', async () => {
  console.log(`🚀 Sistema disponible en red local en el puerto ${PORT}`);
  await asegurarAdminInicial();
  iniciarRecordatoriosCada24Horas();
  iniciarBuscadorAutomaticoLicitaciones();
});