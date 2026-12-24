/* historial.js: guarda en este navegador las imágenes usadas y cada PDF creado.

   Va todo en IndexedDB y nada sale del navegador. Dos almacenes:
   - imagenes: el archivo original con su huella SHA-256 como clave (la misma
     imagen abierta dos veces se guarda una vez) y una miniatura.
   - creaciones: cómo se armó cada PDF (opciones, recorte, medidas, peso) y
     cuántas veces se descargó. El PDF no se guarda: con esos datos sale igual.

   Si el navegador no deja guardar (ventana privada, datos bloqueados), las
   funciones fallan y la página sigue funcionando sin historial. */
(function (raiz) {
  'use strict';

  let base = null;
  function abrir() {
    if (!base) {
      base = new Promise((ok, mal) => {
        const pedido = indexedDB.open('poster-en-hojas', 1);
        pedido.onupgradeneeded = () => {
          pedido.result.createObjectStore('imagenes', { keyPath: 'id' });
          pedido.result.createObjectStore('creaciones', { keyPath: 'id', autoIncrement: true });
        };
        pedido.onsuccess = () => {
          pedido.result.onversionchange = () => pedido.result.close();
          ok(pedido.result);
        };
        pedido.onerror = () => mal(pedido.error);
      });
      base.catch(() => { base = null; });
    }
    return base;
  }

  // Corre `accion` sobre un almacén; resuelve con el resultado de su pedido cuando todo quedó escrito.
  async function con(almacen, modo, accion) {
    const db = await abrir();
    return new Promise((ok, mal) => {
      const t = db.transaction(almacen, modo);
      const pedido = accion(t.objectStore(almacen));
      t.oncomplete = () => ok(pedido && pedido.result);
      t.onerror = t.onabort = () => mal(t.error);
    });
  }
  const cambiar = (almacen, id, cambio) => con(almacen, 'readwrite', (a) => {
    const pedido = a.get(id);
    pedido.onsuccess = () => { if (pedido.result) a.put(cambio(pedido.result)); };
  });
  const todos = async (almacen, campo) => (await con(almacen, 'readonly', (a) => a.getAll())).sort((x, y) => y[campo] - x[campo]);

  async function huella(archivo) {
    try {
      const h = await crypto.subtle.digest('SHA-256', await archivo.arrayBuffer());
      return Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      return [archivo.name, archivo.size, archivo.lastModified].join('|');   // sin crypto.subtle (página sin https)
    }
  }

  let persistente = false;
  raiz.Historial = {
    huella,

    // Guarda la imagen si es nueva; si ya estaba, solo la marca como usada ahora.
    guardarImagen(datos) {
      if (!persistente) {
        persistente = true;
        // Pide que el navegador no borre esto por su cuenta cuando le falte espacio.
        navigator.storage?.persist?.().catch(() => {});
      }
      const ahora = Date.now();
      return con('imagenes', 'readwrite', (a) => {
        const pedido = a.get(datos.id);
        pedido.onsuccess = () => a.put(pedido.result ? { ...pedido.result, usada: ahora } : { ...datos, agregada: ahora, usada: ahora });
      });
    },
    imagenes: () => todos('imagenes', 'usada'),
    imagen: (id) => con('imagenes', 'readonly', (a) => a.get(id)),
    usarImagen: (id) => cambiar('imagenes', id, (r) => ({ ...r, usada: Date.now() })),
    borrarImagen: (id) => con('imagenes', 'readwrite', (a) => a.delete(id)),

    // Devuelve el número de la creación, para anotarle las descargas.
    guardarCreacion: (datos) => con('creaciones', 'readwrite', (a) => a.add({ ...datos, creada: Date.now(), descargas: 0, ultimaDescarga: null })),
    creaciones: () => todos('creaciones', 'creada'),
    anotarDescarga: (id) => cambiar('creaciones', id, (r) => ({ ...r, descargas: r.descargas + 1, ultimaDescarga: Date.now() })),
    borrarCreacion: (id) => con('creaciones', 'readwrite', (a) => a.delete(id)),

    borrarTodo: () => Promise.all([con('imagenes', 'readwrite', (a) => a.clear()), con('creaciones', 'readwrite', (a) => a.clear())]),
    // Bytes que ocupa este sitio en el navegador, o undefined si no lo dice.
    espacio: async () => (await navigator.storage?.estimate?.())?.usage,
  };
})(typeof self !== 'undefined' ? self : this);
