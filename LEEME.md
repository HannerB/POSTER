# Póster en hojas

Divide una imagen en hojas Carta o A4 y arma el PDF para imprimir un póster grande.

| Archivo | Qué es |
|---|---|
| `index.html` | La página: subir imagen, recortar, opciones, vista previa y descarga |
| `motor.js` | El funcionamiento por separado: calcula las hojas y arma el PDF |
| `historial.js` | Guarda en el navegador las imágenes usadas y el registro de cada PDF |
| `pdf-lib.min.js` | Biblioteca que escribe el PDF (pdf-lib 1.17.1, licencia MIT) |

## Probarla

Abre `index.html` en el navegador. No hay que instalar nada.

## Tus pósters (lo que se guarda)

Todo queda en el navegador de quien usa la página (IndexedDB). Nada llega al servidor, y otro navegador u otro equipo no lo ve.

- **Imágenes:** cada imagen que se abre queda guardada una sola vez (se reconoce por su huella SHA-256 aunque cambie de nombre). Un clic la vuelve a abrir.
- **PDF creados:** de cada PDF se anota la imagen, el recorte, las hojas, el papel, la orientación, los bordes, la medida armada, la resolución, el peso, lo que tardó y cuántas veces se descargó. **Repetir** deja todo como estaba; el PDF no se guarda porque con esos datos sale igual.
- **Descargar registro (CSV):** el registro completo para Excel (punto y coma y coma decimal).
- **Dentro del PDF:** el asunto y las palabras clave de sus propiedades dicen de qué opciones salió, y el nombre del archivo lleva el tamaño y la fecha (`poster-4x3-carta-20261224-184901.pdf`).

Si se borran los datos del sitio en el navegador, esto se pierde.

## Ponerla en un servidor

Copia los cuatro archivos `.html` y `.js` juntos a la carpeta de tu sitio. No necesita PHP, Node ni base de datos: la imagen se procesa en el navegador de quien la usa y no llega al servidor.

Este repositorio se publica solo en `https://poster.hanner.dev`: cada push a `main` corre `.github/workflows/deploy.yml`, que copia esos archivos por rsync a `/home/srvp/poster` en srv01. La llave del secreto `DEPLOY_KEY` solo puede escribir en esa carpeta (`rrsync -wo` en `authorized_keys` de `srvp`).

## Usar el motor sin la página (un bot, una API, otro programa)

En Node, con `npm install pdf-lib sharp`:

```js
const fs = require('fs');
const sharp = require('sharp');
const Motor = require('./motor.js');

async function poster(entrada, salida, opciones) {
  const { data, info } = await sharp(entrada).rotate().toBuffer({ resolveWithObject: true });
  const plan = Motor.calcular({ imagen: { ancho: info.width, alto: info.height }, ...opciones });
  const pedazo = async ({ x, y, ancho, alto }) => ({
    formato: 'jpg',
    bytes: await sharp(data).extract({ left: x, top: y, width: ancho, height: alto }).flatten({ background: '#fff' }).jpeg({ quality: 95 }).toBuffer(),
  });
  const miniatura = {
    formato: 'jpg',
    bytes: await sharp(data).resize(900, 900, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#fff' }).jpeg().toBuffer(),
  };
  fs.writeFileSync(salida, await Motor.crearPdf(plan, { pedazo, miniatura, nombre: 'Póster en hojas' }));
  return plan.total;
}

poster('foto.jpg', 'poster.pdf', { hojas: 3, papel: 'carta', orientacion: 'vertical' })
  .then((n) => console.log(n + ' hojas'));
```

Opciones de `calcular`:

- `hojas`: de 1 a 10 de ancho. Las filas salen solas.
- `papel`: `'carta'` o `'a4'`.
- `orientacion`: `'vertical'` u `'horizontal'`.
- `bordes`: `{ arriba, derecha, abajo, izquierda }` en puntos, de 0 a 20. Si no lo pones, usa 10 por lado.
- `recorte`: `{ x, y, ancho, alto }` en píxeles de la imagen. Si lo usas, recorta también la miniatura. Sin él, usa la imagen completa.

## Cambiar cosas

- **Nombre:** `NOMBRE`, `<title>` y `<h1>` en `index.html`.
- **Colores:** las variables del comienzo de `index.html`.
- **Más papeles:** otra línea en `PAPELES`, en `motor.js`, y su botón en `index.html`.
- **Máximo de hojas y borde normal:** `HOJAS_MAXIMO` y `BORDE`, en `motor.js`.
