/* servidor.mjs: guarda en el servidor las imágenes y el registro de PDF de cada código.

   Cada navegador crea un código secreto de 160 bits y lo manda en cada pedido
   (Authorization: Bearer <código>). Aquí solo se guarda su huella SHA-256, que
   separa los datos de cada uno: sin el código no hay forma de verlos.

   Sin dependencias: Node 24 trae http, crypto y sqlite. En DATOS:
   - poster.db: la lista de imágenes y de creaciones.
   - archivos/<dueño>/<huella>: la imagen original; <huella>.jpg, su miniatura;
     c<n>.jpg, la miniatura de la creación n. */
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, writeFile, readFile, rename, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';

const DATOS = process.env.DATOS || '/datos';
const PUERTO = Number(process.env.PUERTO) || 4040;
const MB = 2 ** 20;
const MAX_IMAGEN = 40 * MB;               // nginx corta antes, en 45m
const MAX_MINIATURA = 400 * 1024;
const MAX_CREACION = 700 * 1024;          // el JSON lleva su miniatura en base64
const MAX_CREACIONES = 5000;              // por código
const CUPO = 300 * MB;                    // de imágenes, por código
const LIBRE_MINIMO = 8 * 1024 * MB;       // con menos libre en el disco no entran imágenes nuevas

// La versión es la huella de este archivo: el despliegue la compara para saber que ya arrancó el nuevo.
const VERSION = createHash('sha256').update(await readFile(new URL(import.meta.url))).digest('hex').slice(0, 12);

await mkdir(join(DATOS, 'archivos'), { recursive: true });
const db = new DatabaseSync(join(DATOS, 'poster.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS imagenes (
    dueno TEXT NOT NULL, id TEXT NOT NULL, nombre TEXT NOT NULL, tipo TEXT NOT NULL,
    ancho INTEGER NOT NULL, alto INTEGER NOT NULL, peso INTEGER NOT NULL, miniatura INTEGER NOT NULL DEFAULT 0,
    agregada INTEGER NOT NULL, usada INTEGER NOT NULL, PRIMARY KEY (dueno, id));
  CREATE TABLE IF NOT EXISTS creaciones (
    id INTEGER PRIMARY KEY AUTOINCREMENT, dueno TEXT NOT NULL, creada INTEGER NOT NULL,
    descargas INTEGER NOT NULL DEFAULT 0, ultima_descarga INTEGER, datos TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS creaciones_por_dueno ON creaciones (dueno, creada);`);
const sql = (texto) => db.prepare(texto);
const q = {
  imagenes: sql('SELECT id, nombre, tipo, ancho, alto, peso, miniatura, agregada, usada FROM imagenes WHERE dueno = ? ORDER BY usada DESC'),
  imagen: sql('SELECT tipo FROM imagenes WHERE dueno = ? AND id = ?'),
  nuevaImagen: sql('INSERT OR IGNORE INTO imagenes (dueno, id, nombre, tipo, ancho, alto, peso, agregada, usada) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  usada: sql('UPDATE imagenes SET usada = ? WHERE dueno = ? AND id = ?'),
  conMiniatura: sql('UPDATE imagenes SET miniatura = 1 WHERE dueno = ? AND id = ?'),
  borrarImagen: sql('DELETE FROM imagenes WHERE dueno = ? AND id = ?'),
  ocupado: sql('SELECT COALESCE(SUM(peso), 0) AS bytes FROM imagenes WHERE dueno = ?'),
  creaciones: sql('SELECT id, creada, descargas, ultima_descarga, datos FROM creaciones WHERE dueno = ? ORDER BY creada DESC'),
  cuantas: sql('SELECT COUNT(*) AS n FROM creaciones WHERE dueno = ?'),
  nuevaCreacion: sql('INSERT INTO creaciones (dueno, creada, datos) VALUES (?, ?, ?)'),
  descarga: sql('UPDATE creaciones SET descargas = descargas + 1, ultima_descarga = ? WHERE dueno = ? AND id = ?'),
  borrarCreacion: sql('DELETE FROM creaciones WHERE dueno = ? AND id = ?'),
  borrarTodo: [sql('DELETE FROM imagenes WHERE dueno = ?'), sql('DELETE FROM creaciones WHERE dueno = ?')],
};

class Fallo extends Error {
  constructor(estado, mensaje) { super(mensaje); this.estado = estado; }
}

// El código son 32 letras de base32 (a-z, 2-7); los guiones solo ayudan a leerlo.
function dueno(pedido) {
  const codigo = /^Bearer (.+)$/.exec(pedido.headers.authorization || '')?.[1].replace(/[-\s]/g, '').toLowerCase();
  if (!codigo || !/^[a-z2-7]{32}$/.test(codigo)) return null;
  return createHash('sha256').update('poster:' + codigo).digest('hex');
}

function cuerpo(pedido, limite) {
  if (Number(pedido.headers['content-length']) > limite) return Promise.reject(new Fallo(413, 'El archivo es demasiado grande'));
  return new Promise((ok, mal) => {
    const partes = [];
    let largo = 0;
    pedido.on('data', (parte) => { largo += parte.length; if (largo <= limite) partes.push(parte); });
    pedido.on('end', () => (largo > limite ? mal(new Fallo(413, 'El archivo es demasiado grande')) : ok(Buffer.concat(partes))));
    pedido.on('error', mal);
  });
}

// Por los primeros bytes, no por lo que diga el navegador.
function tipoDe(b) {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

const carpeta = (d) => join(DATOS, 'archivos', d);
const huella = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function guardar(d, nombre, bytes) {
  await mkdir(carpeta(d), { recursive: true });
  const ruta = join(carpeta(d), nombre), temporal = ruta + '.' + process.pid + '.tmp';
  await writeFile(temporal, bytes);
  await rename(temporal, ruta);       // nunca queda un archivo a medias
}
const leer64 = (d, nombre) => readFile(join(carpeta(d), nombre)).then((b) => b.toString('base64'), () => null);

/* ---------- Validación del registro de cada PDF ---------- */
const entero = (min, max) => (v) => Number.isInteger(v) && v >= min && v <= max;
const numero = (min, max) => (v) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const texto = (max) => (v) => typeof v === 'string' && v.length <= max;
const uno = (...valores) => (v) => valores.includes(v);
const nulo = (prueba) => (v) => v === null || prueba(v);
const objeto = (forma) => (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(forma).every((k) => forma[k](v[k]));
const CREACION = {
  archivo: texto(120), peso: entero(0, 2 ** 31), segundos: numero(0, 3600),
  imagen: nulo((v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)), nombreImagen: texto(200),
  imagenAncho: entero(1, 1e5), imagenAlto: entero(1, 1e5),
  recorte: nulo(objeto({ x: entero(0, 1e5), y: entero(0, 1e5), ancho: entero(1, 1e5), alto: entero(1, 1e5) })),
  borde: uno('con', 'sin'), papel: (v) => typeof v === 'string' && /^[a-z0-9]{1,10}$/.test(v), orientacion: uno('vertical', 'horizontal'),
  bordes: objeto({ arriba: numero(0, 100), derecha: numero(0, 100), abajo: numero(0, 100), izquierda: numero(0, 100) }),
  columnas: entero(1, 100), filas: entero(1, 1e4), total: entero(1, 1e6),
  poster: objeto({ ancho: numero(0, 1e7), alto: numero(0, 1e7) }), ppp: numero(0, 1e5),
};

/* ---------- Rutas ---------- */
const HUELLA = '([0-9a-f]{64})';
const rutas = [
  ['GET', '/api/salud', async () => ({ json: { ok: true, version: VERSION } }), true],

  ['GET', '/api/espacio', async (_, d) => ({ json: { ocupado: q.ocupado.get(d).bytes, cupo: CUPO } })],

  ['GET', '/api/imagenes', async (_, d) => ({
    json: { imagenes: await Promise.all(q.imagenes.all(d).map(async ({ miniatura, ...g }) => ({ ...g, miniatura: miniatura ? await leer64(d, g.id + '.jpg') : null }))) },
  })],

  ['PUT', `/api/imagenes/${HUELLA}`, async (pedido, d, id) => {
    const medida = (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 1 || n > 1e5) throw new Fallo(400, 'Medidas de imagen no válidas'); return n; };
    const ancho = medida(pedido.headers['x-ancho']), alto = medida(pedido.headers['x-alto']);
    let nombre = 'imagen';
    try { nombre = decodeURIComponent(pedido.headers['x-nombre'] || '').trim().slice(0, 200) || nombre; } catch {}
    const libre = await statfs(DATOS).then((s) => s.bavail * s.bsize);
    if (libre < LIBRE_MINIMO) throw new Fallo(507, 'El servidor no tiene espacio para imágenes nuevas');
    const bytes = await cuerpo(pedido, MAX_IMAGEN);
    const tipo = tipoDe(bytes);
    if (!tipo) throw new Fallo(415, 'Solo se guardan imágenes JPG, PNG o WebP');
    if (huella(bytes) !== id) throw new Fallo(400, 'La imagen no coincide con su huella');
    if (q.imagen.get(d, id)) return { estado: 200, json: { id } };
    if (q.ocupado.get(d).bytes + bytes.length > CUPO) throw new Fallo(507, `Tu espacio está lleno (${CUPO / MB} MB). Borra imágenes que ya no uses.`);
    await guardar(d, id, bytes);
    const ahora = Date.now();
    q.nuevaImagen.run(d, id, nombre, tipo, ancho, alto, bytes.length, ahora, ahora);
    return { estado: 201, json: { id } };
  }],

  ['GET', `/api/imagenes/${HUELLA}`, async (_, d, id) => {
    const g = q.imagen.get(d, id);
    if (!g) throw new Fallo(404, 'Esa imagen no está guardada');
    // La huella es el contenido: la misma dirección nunca cambia de imagen.
    return { bytes: await readFile(join(carpeta(d), id)), tipo: g.tipo, cache: 'private, max-age=31536000, immutable' };
  }],

  ['PUT', `/api/imagenes/${HUELLA}/miniatura`, async (pedido, d, id) => {
    const bytes = await cuerpo(pedido, MAX_MINIATURA);
    if (!q.imagen.get(d, id)) throw new Fallo(404, 'Esa imagen no está guardada');
    if (tipoDe(bytes) !== 'image/jpeg') throw new Fallo(415, 'La miniatura va en JPG');
    await guardar(d, id + '.jpg', bytes);
    q.conMiniatura.run(d, id);
    return { estado: 204 };
  }],

  ['POST', `/api/imagenes/${HUELLA}/usada`, async (_, d, id) => {
    if (!q.usada.run(Date.now(), d, id).changes) throw new Fallo(404, 'Esa imagen no está guardada');
    return { estado: 204 };
  }],

  ['DELETE', `/api/imagenes/${HUELLA}`, async (_, d, id) => {
    q.borrarImagen.run(d, id);
    await Promise.all([id, id + '.jpg'].map((n) => rm(join(carpeta(d), n), { force: true })));
    return { estado: 204 };
  }],

  ['GET', '/api/creaciones', async (_, d) => ({
    json: {
      creaciones: await Promise.all(q.creaciones.all(d).map(async (c) => ({
        ...JSON.parse(c.datos), id: c.id, creada: c.creada, descargas: c.descargas, ultimaDescarga: c.ultima_descarga,
        miniatura: await leer64(d, `c${c.id}.jpg`),
      }))),
    },
  })],

  ['POST', '/api/creaciones', async (pedido, d) => {
    let entrada;
    try { entrada = JSON.parse(await cuerpo(pedido, MAX_CREACION)); } catch (error) { throw error instanceof Fallo ? error : new Fallo(400, 'No es JSON'); }
    const malo = Object.keys(CREACION).find((k) => !CREACION[k](entrada?.[k]));
    if (malo) throw new Fallo(400, 'Dato no válido: ' + malo);
    if (q.cuantas.get(d).n >= MAX_CREACIONES) throw new Fallo(507, 'Ya hay demasiados PDF anotados. Borra algunos.');
    let miniatura = null;
    if (entrada.miniatura) {
      miniatura = typeof entrada.miniatura === 'string' ? Buffer.from(entrada.miniatura, 'base64') : null;
      if (!miniatura || miniatura.length > MAX_MINIATURA || tipoDe(miniatura) !== 'image/jpeg') throw new Fallo(400, 'Miniatura no válida');
    }
    const datos = Object.fromEntries(Object.keys(CREACION).map((k) => [k, entrada[k]]));
    const id = Number(q.nuevaCreacion.run(d, Date.now(), JSON.stringify(datos)).lastInsertRowid);
    if (miniatura) await guardar(d, `c${id}.jpg`, miniatura);
    return { estado: 201, json: { id } };
  }],

  ['POST', '/api/creaciones/(\\d+)/descarga', async (_, d, id) => {
    if (!q.descarga.run(Date.now(), d, Number(id)).changes) throw new Fallo(404, 'Ese PDF no está anotado');
    return { estado: 204 };
  }],

  ['DELETE', '/api/creaciones/(\\d+)', async (_, d, id) => {
    q.borrarCreacion.run(d, Number(id));
    await rm(join(carpeta(d), `c${Number(id)}.jpg`), { force: true });
    return { estado: 204 };
  }],

  ['DELETE', '/api/todo', async (_, d) => {
    for (const s of q.borrarTodo) s.run(d);
    await rm(carpeta(d), { recursive: true, force: true });
    return { estado: 204 };
  }],
].map(([metodo, ruta, atender, publica]) => ({ metodo, patron: new RegExp('^' + ruta + '$'), atender, publica }));

function enviar(respuesta, { estado = 200, json, bytes, tipo, cache = 'no-store' }) {
  if (json !== undefined) { bytes = Buffer.from(JSON.stringify(json)); tipo = 'application/json; charset=utf-8'; }
  const cabeceras = { 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' };
  if (bytes) Object.assign(cabeceras, { 'Content-Type': tipo, 'Content-Length': bytes.length });
  respuesta.writeHead(estado, cabeceras);
  respuesta.end(bytes);
}

const servidor = createServer(async (pedido, respuesta) => {
  try {
    const camino = new URL(pedido.url, 'http://local').pathname;
    const ruta = rutas.find((r) => r.metodo === pedido.method && r.patron.test(camino));
    if (!ruta) throw new Fallo(404, 'No existe');
    const d = dueno(pedido);
    if (!d && !ruta.publica) throw new Fallo(401, 'Falta el código');
    enviar(respuesta, await ruta.atender(pedido, d, ...ruta.patron.exec(camino).slice(1)));
  } catch (error) {
    if (!(error instanceof Fallo)) console.error(error);
    if (!respuesta.headersSent) enviar(respuesta, { estado: error.estado || 500, json: { error: error.estado ? error.message : 'Error del servidor' } });
  }
});
servidor.listen(PUERTO, () => console.log(`poster-api ${VERSION} escuchando en el puerto ${PUERTO}`));
for (const senal of ['SIGTERM', 'SIGINT']) {
  process.on(senal, () => {
    servidor.close(() => { db.close(); process.exit(0); });
    servidor.closeIdleConnections();    // las conexiones abiertas sin pedido no lo dejan cerrar
  });
}
