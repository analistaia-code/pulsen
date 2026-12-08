const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { verificarToken } = require('../middlewares/auth.middleware');
const fichasController = require('../controllers/fichas.controller');

const uploadDir = path.join(__dirname, '..', 'uploads_fichas');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (_, __, cb) => cb(null, uploadDir),
  filename: (_, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `ficha_${Date.now()}_${Math.round(Math.random() * 1e6)}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 15 * 1024 * 1024 }
});

router.get('/', verificarToken, fichasController.listarFichas);
router.get('/:id', verificarToken, fichasController.obtenerFichaPorId);
router.delete('/:id', verificarToken, fichasController.eliminarFicha);

router.post(
  '/generar',
  verificarToken,
  upload.fields([
    { name: 'ejemplo', maxCount: 1 },
    { name: 'fotos', maxCount: 6 }
  ]),
  fichasController.generarFichaTecnica
);

router.post('/exportar-docx', verificarToken, fichasController.exportarDocx);

module.exports = router;