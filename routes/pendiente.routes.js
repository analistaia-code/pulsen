const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const { verificarToken, soloAdmin } = require('../middlewares/auth.middleware');



const {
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
} = require('../controllers/pendiente.controller');

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, 'uploads_pendientes/'),
  filename: (req, file, cb) => {
    const sufijo = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, sufijo + path.extname(file.originalname));
  }
});

const upload = multer({ storage });

router.get('/', verificarToken, listarPendientes);
router.get('/exportar/excel', verificarToken, exportarPendientesExcel);
router.get('/:id', verificarToken, obtenerDetallePendiente);
router.post('/', verificarToken, upload.array('documentos', 10), crearPendiente);
router.put('/:id', verificarToken, soloAdmin, actualizarPendiente);
router.post('/:id/documentos', verificarToken, upload.array('documentos', 10), subirDocumentosPendiente);
router.patch('/:id/validar', verificarToken, validarTerminado);
router.patch('/:id/cerrar', verificarToken, soloAdmin, cerrarPendiente);
router.post('/:id/comentarios', verificarToken, agregarComentario);
router.delete('/:id', verificarToken, soloAdmin, eliminarPendiente);


module.exports = router;