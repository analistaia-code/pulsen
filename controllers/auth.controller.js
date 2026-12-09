const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../config/db');
const { registrarActividad } = require('../services/auditoria.service');

const AREAS_VALIDAS = [
  'Proyectos',
  'Cuentas por cobrar',
  'Licitaciones',
  'Entregas',
  'Compras y Cotizaciones',
  'Compras finales'
];

// Crea un usuario ADMIN inicial si aún no existe ningún usuario en la BD
async function asegurarAdminInicial() {
  try {
    const [[{ total }]] = await db.query('SELECT COUNT(*) AS total FROM usuarios');
    if (total === 0) {
      const hash = await bcrypt.hash('Admin123*', 10);
      await db.query(
        `INSERT INTO usuarios (nombre_completo, email, password_hash, rol, area) 
         VALUES ('Administrador General', 'admin@empresa.mx', ?, 'ADMIN', 'Proyectos')`,
        [hash]
      );
      console.log('👤 Usuario inicial creado -> Email: admin@empresa.mx | Pass: Admin123*');
    }
  } catch (error) {
    console.error('Error verificando usuario inicial:', error.message);
  }
}

// Iniciar sesión
async function login(req, res) {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ mensaje: 'Correo y contraseña obligatorios.' });
  }

  try {
    const [[usuario]] = await db.query(
      'SELECT * FROM usuarios WHERE email = ? AND activo = 1',
      [email.trim().toLowerCase()]
    );

    if (!usuario) {
      return res.status(401).json({ mensaje: 'Credenciales inválidas o usuario inactivo.' });
    }

    const valido = await bcrypt.compare(password, usuario.password_hash);
    if (!valido) {
      return res.status(401).json({ mensaje: 'Credenciales inválidas.' });
    }

    const token = jwt.sign(
      {
        id: usuario.id,
        email: usuario.email,
        rol: usuario.rol,
        area: usuario.area || 'Proyectos',
        nombre_completo: usuario.nombre_completo
      },
      process.env.JWT_SECRET,
      { expiresIn: '12h' }
    );

    res.json({
      token,
      usuario: {
        id: usuario.id,
        nombre_completo: usuario.nombre_completo,
        email: usuario.email,
        rol: usuario.rol,
        area: usuario.area || 'Proyectos'
      }
    });
  } catch (error) {
    console.error('Error en login:', error);
    res.status(500).json({ mensaje: 'Error interno al iniciar sesión.' });
  }
}

// 1. Listar personas
async function listarUsuarios(req, res) {
  try {
    if (req.user.rol === 'ADMIN') {
      const [rows] = await db.query(
        'SELECT id, nombre_completo, email, telefono, rol, area, activo, created_at FROM usuarios ORDER BY nombre_completo ASC'
      );
      return res.json(rows);
    } else {
      const [rows] = await db.query(
        'SELECT id, nombre_completo, email, telefono, rol, area, activo FROM usuarios WHERE id = ?',
        [req.user.id]
      );
      return res.json(rows);
    }
  } catch (error) {
    res.status(500).json({ mensaje: 'Error al obtener usuarios.' });
  }
}

// 2. Crear nueva persona / usuario (Solo ADMIN)
async function crearUsuario(req, res) {
  const { nombre_completo, email, telefono, password, rol, area } = req.body;
  if (!nombre_completo || !email || !password) {
    return res.status(400).json({ mensaje: 'Nombre, correo y contraseña son obligatorios.' });
  }

  try {
    const [existe] = await db.query('SELECT id FROM usuarios WHERE email = ?', [email.trim()]);
    if (existe.length > 0) {
      return res.status(400).json({ mensaje: 'Ya existe un usuario registrado con ese correo.' });
    }

    const hash = await bcrypt.hash(password.trim(), 10);
    const rolValido = rol === 'ADMIN' ? 'ADMIN' : 'USUARIO';
    const areaValida = AREAS_VALIDAS.includes(area) ? area : 'Proyectos';
    const telLimpio = telefono ? String(telefono).replace(/\D/g, '') : null;

    const [result] = await db.query(
      'INSERT INTO usuarios (nombre_completo, email, telefono, password_hash, rol, area) VALUES (?, ?, ?, ?, ?, ?)',
      [nombre_completo.trim(), email.trim(), telLimpio || null, hash, rolValido, areaValida]
    );

    registrarActividad(req, {
      accion: 'CREAR',
      modulo: 'USUARIOS',
      registroId: result.insertId,
      descripcion: `Registró al usuario ${nombre_completo.trim()} (${rolValido} - ${areaValida})`
    });

    res.status(201).json({ mensaje: 'Usuario registrado correctamente.' });
  } catch (error) {
    console.error('Error creando usuario:', error);
    res.status(500).json({ mensaje: 'Error al registrar el usuario.' });
  }
}

// Activar / Desactivar usuario (Solo ADMIN)
async function cambiarEstadoUsuario(req, res) {
  const { id } = req.params;
  const { activo } = req.body;
  try {
    await db.query('UPDATE usuarios SET activo = ? WHERE id = ?', [activo ? 1 : 0, id]);
    res.json({ mensaje: 'Estado del usuario actualizado.' });
  } catch (error) {
    res.status(500).json({ mensaje: 'Error al actualizar estado.' });
  }
}

// 3. Actualizar usuario (Solo ADMIN)
async function actualizarUsuario(req, res) {
  const { id } = req.params;
  const { nombre_completo, email, telefono, rol, area, activo, password } = req.body;

  if (!nombre_completo || !email) {
    return res.status(400).json({ mensaje: 'Nombre y correo son obligatorios.' });
  }

  try {
    const [duplicado] = await db.query(
      'SELECT id FROM usuarios WHERE email = ? AND id <> ?',
      [email.trim(), id]
    );
    if (duplicado.length > 0) {
      return res.status(400).json({ mensaje: 'Ese correo ya está registrado por otro usuario.' });
    }

    const rolValido = rol === 'ADMIN' ? 'ADMIN' : 'USUARIO';
    const areaValida = AREAS_VALIDAS.includes(area) ? area : 'Proyectos';
    const estadoActivo = activo === false || activo === 0 ? 0 : 1;
    const telLimpio = telefono ? String(telefono).replace(/\D/g, '') : null;

    if (password && password.trim().length > 0) {
      const hash = await bcrypt.hash(password.trim(), 10);
      await db.query(
        `UPDATE usuarios 
         SET nombre_completo = ?, email = ?, telefono = ?, rol = ?, area = ?, activo = ?, password_hash = ?
         WHERE id = ?`,
        [nombre_completo.trim(), email.trim(), telLimpio || null, rolValido, areaValida, estadoActivo, hash, id]
      );
    } else {
      await db.query(
        `UPDATE usuarios 
         SET nombre_completo = ?, email = ?, telefono = ?, rol = ?, area = ?, activo = ?
         WHERE id = ?`,
        [nombre_completo.trim(), email.trim(), telLimpio || null, rolValido, areaValida, estadoActivo, id]
      );
    }

    res.json({ mensaje: 'Usuario actualizado correctamente.' });
  } catch (error) {
    console.error('Error actualizando usuario:', error);
    res.status(500).json({ mensaje: 'Error al actualizar el usuario.' });
  }
}

// Eliminar usuario (Solo ADMIN)
async function eliminarUsuario(req, res) {
  const { id } = req.params;

  if (Number(id) === req.user.id) {
    return res.status(400).json({ mensaje: 'No puedes eliminar tu propio usuario en sesión.' });
  }

  try {
    await db.query('DELETE FROM usuarios WHERE id = ?', [id]);
    res.json({ mensaje: 'Usuario eliminado correctamente.' });
  } catch (error) {
    if (error.code === 'ER_ROW_IS_REFERENCED_2') {
      return res.status(400).json({
        mensaje: 'No se puede eliminar porque tiene pendientes o registros asignados. Edítalo y márcalo como Inactivo.'
      });
    }
    console.error('Error eliminando usuario:', error);
    res.status(500).json({ mensaje: 'Error al eliminar el usuario.' });
  }
}

module.exports = {
  asegurarAdminInicial,
  login,
  listarUsuarios,
  crearUsuario,
  cambiarEstadoUsuario,
  actualizarUsuario,
  eliminarUsuario
};