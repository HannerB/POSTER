/* historial.js: guarda en el servidor las imágenes usadas y cada PDF creado,
   en el espacio privado de este navegador.

   La primera vez el navegador crea un código secreto y lo recuerda; con él se
   piden y se guardan los datos (api/servidor.mjs). Quien tenga el código ve lo
   mismo, así que sirve para abrir lo guardado en otro equipo.
   - imágenes: el archivo original, con su huella SHA-256 como nombre (la misma
     imagen abierta dos veces se sube una sola vez) y una miniatura.
   - creaciones: cómo se armó cada PDF y cuántas veces se descargó. El PDF no se
     guarda: con esos datos sale igual. */
(function (raiz) {
  'use strict';

  const API = 'api/';
  const CLAVE = 'poster-en-hojas-codigo';
  const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
  const limpiar = (c) => String(c || '').replace(/[-\s]/g, '').toLowerCase();
  const valido = (c) => /^[a-z2-7]{32}$/.test(c);

  // 32 letras de base32 = 160 bits al azar (256 es múltiplo de 32: todas salen igual de probables).
  let codigo = null;
  try { codigo = localStorage.getItem(CLAVE); } catch {}
  if (!valido(codigo)) {
    codigo = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => BASE32[b % 32]).join('');
    try { localStorage.setItem(CLAVE, codigo); } catch {}
  }

  async function pedir(ruta, { metodo = 'GET', cuerpo, tipo, cabeceras = {} } = {}) {
    const r = await fetch(API + ruta, {
      method: metodo, body: cuerpo,
      headers: { Authorization: 'Bearer ' + codigo, ...(tipo && { 'Content-Type': tipo }), ...cabeceras },
    });
    if (!r.ok) {
      let mensaje = 'el servidor respondió ' + r.status;
      try { mensaje = (await r.json()).error || mensaje; } catch {}
      throw Object.assign(new Error(mensaje), { estado: r.status });
    }
    return r;
  }
  const json = async (ruta, opciones) => (await pedir(ruta, opciones)).json();
  const aBlob = (b64) => (b64 ? new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: 'image/jpeg' }) : null);
  async function aBase64(blob) {
    const b = new Uint8Array(await blob.arrayBuffer());
    let s = '';
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return btoa(s);
  }

  // Sin crypto.subtle (página sin https) no hay huella, y la imagen no se guarda.
  async function huella(archivo) {
    try {
      const h = await crypto.subtle.digest('SHA-256', await archivo.arrayBuffer());
      return Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      return null;
    }
  }

  raiz.Historial = {
    huella,
    codigo: () => codigo.match(/.{4}/g).join('-'),
    // Pasa al espacio de otro código (el de otro equipo). false si no es un código.
    usarCodigo(otro) {
      const c = limpiar(otro);
      if (!valido(c)) return false;
      codigo = c;
      try { localStorage.setItem(CLAVE, c); } catch {}
      return true;
    },

    // Si ya estaba, solo la marca como usada ahora: no se vuelve a subir.
    async guardarImagen({ id, archivo, nombre, ancho, alto, miniatura }) {
      try {
        return await pedir(`imagenes/${id}/usada`, { metodo: 'POST' });
      } catch (error) {
        if (error.estado !== 404) throw error;
      }
      await pedir('imagenes/' + id, {
        metodo: 'PUT', cuerpo: archivo, tipo: archivo.type || 'application/octet-stream',
        cabeceras: { 'X-Nombre': encodeURIComponent(nombre), 'X-Ancho': String(ancho), 'X-Alto': String(alto) },
      });
      if (miniatura) await pedir(`imagenes/${id}/miniatura`, { metodo: 'PUT', cuerpo: miniatura, tipo: 'image/jpeg' });
    },
    imagenes: async () => (await json('imagenes')).imagenes.map((g) => ({ ...g, miniatura: aBlob(g.miniatura) })),
    archivo: async (id) => (await pedir('imagenes/' + id)).blob(),
    usarImagen: (id) => pedir(`imagenes/${id}/usada`, { metodo: 'POST' }),
    borrarImagen: (id) => pedir('imagenes/' + id, { metodo: 'DELETE' }),

    // Devuelve el número de la creación, para anotarle las descargas.
    async guardarCreacion({ miniatura, ...datos }) {
      const cuerpo = JSON.stringify({ ...datos, miniatura: miniatura ? await aBase64(miniatura) : null });
      return (await json('creaciones', { metodo: 'POST', tipo: 'application/json', cuerpo })).id;
    },
    creaciones: async () => (await json('creaciones')).creaciones.map((c) => ({ ...c, miniatura: aBlob(c.miniatura) })),
    anotarDescarga: (id) => pedir(`creaciones/${id}/descarga`, { metodo: 'POST' }),
    borrarCreacion: (id) => pedir('creaciones/' + id, { metodo: 'DELETE' }),

    borrarTodo: () => pedir('todo', { metodo: 'DELETE' }),
    // { ocupado, cupo } en bytes: lo que pesan las imágenes de este código y su límite.
    espacio: () => json('espacio'),
  };
})(typeof self !== 'undefined' ? self : this);
