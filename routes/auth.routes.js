const express = require('express');
const router = express.Router();
const { 
	login, 
	listarUsuarios, 
	crearUsuario, 
	cambiarEstadoUsuario, 
	actualizarUsuario,
  	eliminarUsuario } = require('../controllers/auth.controller');
const { verificarToken, soloAdmin } = require('../middlewares/auth.middleware');

router.post('/login', login);
router.get('/usuarios', verificarToken, listarUsuarios);
router.post('/usuarios', verificarToken, soloAdmin, crearUsuario);
router.patch('/usuarios/:id/estado', verificarToken, soloAdmin, cambiarEstadoUsuario);
router.put('/usuarios/:id', verificarToken, soloAdmin, actualizarUsuario);
router.delete('/usuarios/:id', verificarToken, soloAdmin, eliminarUsuario);

module.exports = router;