const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const { verificarToken, soloAdmin } = require('../middlewares/auth.middleware');
const {
  listarErrores,
  exportarErroresExcel,
  crearError,
  actualizarError,
  eliminarError
} = require('../controllers/errores.controller');

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, 'uploads_pendientes/'),
  filename: (req, file, cb) => {
    const sufijo = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, 'err-' + sufijo + path.extname(file.originalname));
  }
});


const upload = multer({ storage });

// Todas las rutas requieren token y rol ADMIN
router.use(verificarToken, soloAdmin);

router.get('/', listarErrores);
router.post('/', upload.single('evidencia'), crearError);
router.patch('/:id', upload.single('evidencia'), actualizarError);
router.delete('/:id', eliminarError);
router.get('/', listarErrores);
router.get('/exportar/excel', exportarErroresExcel);

module.exports = router;