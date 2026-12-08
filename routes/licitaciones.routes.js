const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const { verificarToken } = require('../middlewares/auth.middleware');
const licitacionesCtrl = require('../controllers/licitaciones.controller');

const { sincronizarPortales } = require('../services/scraperLicitaciones.service');

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, 'uploads_pendientes/'),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `lic_${Date.now()}${ext}`);
  }
});
const upload = multer({ storage });

router.use(verificarToken);

// Consultas y CRUD de licitaciones
router.get('/', licitacionesCtrl.listarLicitaciones);
router.post('/', upload.single('archivo_bases'), licitacionesCtrl.crearLicitacion);
router.put('/:id', upload.single('archivo_bases'), licitacionesCtrl.actualizarLicitacion);

// Conversión directa a tarea en Pendientes
router.post('/:id/convertir-pendiente', licitacionesCtrl.convertirAPendiente);

// Alertas por palabra clave
router.get('/alertas/mis-alertas', licitacionesCtrl.listarAlertas);
router.post('/alertas', licitacionesCtrl.crearAlerta);
router.delete('/alertas/:id', licitacionesCtrl.eliminarAlerta);


router.post('/sincronizar', verificarToken, async (req, res) => {
  const resultado = await sincronizarPortales();
  res.json({
    message: `Búsqueda completada (DOF + ComprasMX): ${resultado.nuevas} licitaciones nuevas importadas.`,
    ...resultado
  });
});

module.exports = router;