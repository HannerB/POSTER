/* motor.js: divide una imagen en hojas y arma el PDF.

   No sabe nada de la página web: recibe números y pedazos de imagen, y
   devuelve un PDF. Sirve igual en un navegador (window.Motor) o en Node
   (require('./motor.js'), con el paquete pdf-lib instalado).

   Todas las medidas van en puntos: 1 punto = 1/72 de pulgada = 0,353 mm. */
(function (raiz, fabrica) {
  if (typeof module === 'object' && module.exports) module.exports = fabrica(require('pdf-lib'));
  else raiz.Motor = fabrica(raiz.PDFLib);
})(typeof self !== 'undefined' ? self : this, function (PDFLib) {
  'use strict';

  // Para agregar otro papel basta con otra línea aquí (medidas en vertical).
  const PAPELES = {
    carta: { nombre: 'Carta', ancho: 612, alto: 792 },
    a4: { nombre: 'A4', ancho: 595, alto: 842 },
  };
  const BORDE = 10;            // «con borde»: 10 puntos (3,5 mm) por lado
  const BORDE_MAXIMO = 20;     // «sin borde»: de 0 a 20 puntos por lado
  const HOJAS_MAXIMO = 10;
  const DESPRECIABLE = 0.5;    // una fila con menos de medio punto de imagen no se imprime

  const CON_BORDE = { arriba: BORDE, derecha: BORDE, abajo: BORDE, izquierda: BORDE };
  const aCm = (puntos) => (puntos / 72) * 2.54;
  const aPulgadas = (puntos) => puntos / 72;

  /* Reparte la imagen en hojas.
     El ancho de la imagen se divide entre las hojas pedidas; las filas salen
     de la proporción de la imagen. La última fila puede quedar incompleta. */
  function calcular({ imagen, recorte, hojas, orientacion = 'vertical', papel = 'carta', bordes = CON_BORDE }) {
    const p = PAPELES[papel];
    if (!p) throw new Error('Papel desconocido: ' + papel);
    if (!Number.isInteger(hojas) || hojas < 1 || hojas > HOJAS_MAXIMO) throw new Error('El ancho va de 1 a ' + HOJAS_MAXIMO + ' hojas');
    for (const lado of ['arriba', 'derecha', 'abajo', 'izquierda']) {
      if (!(bordes[lado] >= 0 && bordes[lado] <= BORDE_MAXIMO)) throw new Error('El borde «' + lado + '» va de 0 a ' + BORDE_MAXIMO);
    }
    const zona = recorte || { x: 0, y: 0, ancho: imagen.ancho, alto: imagen.alto };
    if (!(zona.ancho > 0 && zona.alto > 0)) throw new Error('La imagen está vacía');

    const horizontal = orientacion === 'horizontal';
    const hoja = { ancho: horizontal ? p.alto : p.ancho, alto: horizontal ? p.ancho : p.alto };
    const util = {
      x: bordes.izquierda,
      y: bordes.arriba,
      ancho: hoja.ancho - bordes.izquierda - bordes.derecha,
      alto: hoja.alto - bordes.arriba - bordes.abajo,
    };
    const escala = (util.ancho * hojas) / zona.ancho;     // puntos de papel por píxel
    const altoPoster = zona.alto * escala;
    const filas = Math.max(1, Math.ceil((altoPoster - DESPRECIABLE) / util.alto));

    const lista = [];
    for (let fila = 0; fila < filas; fila++) {
      const alto = Math.min(util.alto, altoPoster - fila * util.alto);
      for (let columna = 0; columna < hojas; columna++) {
        lista.push({
          numero: lista.length + 1,
          fila,
          columna,
          // qué parte de la imagen original lleva (píxeles)
          px: {
            x: zona.x + (columna * util.ancho) / escala,
            y: zona.y + (fila * util.alto) / escala,
            ancho: util.ancho / escala,
            alto: alto / escala,
          },
          // dónde va en la hoja (puntos, desde la esquina superior izquierda)
          pt: { x: util.x, y: util.y, ancho: util.ancho, alto },
        });
      }
    }
    return {
      papel, orientacion, bordes, zona, hoja, util, escala, filas,
      columnas: hojas,
      total: lista.length,
      hojas: lista,
      poster: { ancho: util.ancho * hojas, alto: altoPoster },
      ultimaFila: altoPoster - (filas - 1) * util.alto,
      ppp: 72 / escala,
    };
  }

  /* Arma el PDF: una guía de armado y luego las hojas en orden.
     pedazo({x, y, ancho, alto}) recibe píxeles enteros de la imagen original y
     devuelve (o promete) { bytes, formato: 'jpg' | 'png' }. */
  async function crearPdf(plan, { pedazo, miniatura, nombre = '', avance = () => {} }) {
    const { PDFDocument, pushGraphicsState, popGraphicsState, rectangle, clip, endPath } = PDFLib;
    const pdf = await nuevoPdf('Póster de ' + plan.columnas + ' × ' + plan.filas + ' hojas', nombre);
    // Cómo se armó, en las propiedades del archivo: el PDF dice de qué opciones salió.
    pdf.setSubject(resumen(plan));
    pdf.setKeywords(['póster', plan.columnas + 'x' + plan.filas, PAPELES[plan.papel].nombre, plan.orientacion]);
    const incrustar = (im) => (im.formato === 'png' ? pdf.embedPng(im.bytes) : pdf.embedJpg(im.bytes));

    await portada(pdf, plan, miniatura && (await incrustar(miniatura)), nombre);

    const finX = plan.zona.x + plan.zona.ancho;
    const finY = plan.zona.y + plan.zona.alto;
    for (const h of plan.hojas) {
      // Se toman píxeles enteros y se recorta la hoja en el punto exacto: así
      // ninguna unión pierde ni repite imagen aunque la división no sea exacta.
      const x0 = Math.floor(h.px.x + 1e-6);
      const y0 = Math.floor(h.px.y + 1e-6);
      const x1 = Math.min(finX, Math.ceil(h.px.x + h.px.ancho - 1e-6));
      const y1 = Math.min(finY, Math.ceil(h.px.y + h.px.alto - 1e-6));
      const imagen = await incrustar(await pedazo({ x: x0, y: y0, ancho: x1 - x0, alto: y1 - y0 }));

      const pagina = pdf.addPage([plan.hoja.ancho, plan.hoja.alto]);
      const arribaImagen = h.pt.y - (h.px.y - y0) * plan.escala;
      const altoImagen = (y1 - y0) * plan.escala;
      pagina.pushOperators(
        pushGraphicsState(),
        rectangle(h.pt.x, plan.hoja.alto - h.pt.y - h.pt.alto, h.pt.ancho, h.pt.alto),
        clip(),
        endPath()
      );
      pagina.drawImage(imagen, {
        x: h.pt.x - (h.px.x - x0) * plan.escala,
        y: plan.hoja.alto - arribaImagen - altoImagen,
        width: (x1 - x0) * plan.escala,
        height: altoImagen,
      });
      pagina.pushOperators(popGraphicsState());
      avance(h.numero, plan.total);
    }
    return pdf.save({ useObjectStreams: false });
  }

  async function nuevoPdf(titulo, nombre) {
    const pdf = await PDFLib.PDFDocument.create();
    pdf.setTitle(titulo, { showInWindowTitleBar: true });
    if (nombre) pdf.setCreator(nombre);
    pdf.setLanguage('es');
    // Le pide al visor que imprima al 100 %, sin ajustar a la página.
    pdf.catalog.getOrCreateViewerPreferences().setPrintScaling(PDFLib.PrintScaling.None);
    return pdf;
  }

  const numero = (n, decimales = 1) => n.toFixed(decimales).replace(/\.0+$/, '').replace('.', ',');
  const medida = (plan) => numero(aCm(plan.poster.ancho)) + ' × ' + numero(aCm(plan.poster.alto)) + ' cm';
  const textoBordes = (b) =>
    b.arriba === BORDE && b.derecha === BORDE && b.abajo === BORDE && b.izquierda === BORDE
      ? 'Con borde (3,5 mm por lado)'
      : 'Arriba\u00a0' + b.arriba + ', derecha\u00a0' + b.derecha + ', abajo\u00a0' + b.abajo + ', izquierda\u00a0' + b.izquierda;
  const resumen = (plan) =>
    plan.columnas + ' \u00d7 ' + plan.filas + ' = ' + plan.total + ' hojas. ' + PAPELES[plan.papel].nombre + ', ' + plan.orientacion + '. ' +
    textoBordes(plan.bordes) + '. Armado: ' + medida(plan) + '. Resoluci\u00f3n: ' + Math.round(plan.ppp) + ' ppp.';

  // Escribe con la y medida desde arriba y parte los renglones largos. Devuelve la y siguiente.
  function escritor(pagina, fuentes) {
    const altoHoja = pagina.getHeight();
    return function escribir(texto, x, y, { ancho = 1e4, cuerpo = 11, negrita = false, color = PDFLib.rgb(0.04, 0.11, 0.14), interlinea = 1.35, centrado = false } = {}) {
      const fuente = negrita ? fuentes.negrita : fuentes.normal;
      const renglones = [''];
      for (const palabra of texto.split(' ')) {
        const prueba = (renglones[renglones.length - 1] + ' ' + palabra).trim();
        if (fuente.widthOfTextAtSize(prueba, cuerpo) > ancho && renglones[renglones.length - 1]) renglones.push(palabra);
        else renglones[renglones.length - 1] = prueba;
      }
      for (const r of renglones) {
        const dx = centrado ? -fuente.widthOfTextAtSize(r, cuerpo) / 2 : 0;
        pagina.drawText(r, { x: x + dx, y: altoHoja - y - cuerpo, size: cuerpo, font: fuente, color });
        y += cuerpo * interlinea;
      }
      return y;
    };
  }

  async function letras(pdf) {
    return {
      normal: await pdf.embedFont(PDFLib.StandardFonts.Helvetica),
      negrita: await pdf.embedFont(PDFLib.StandardFonts.HelveticaBold),
    };
  }

  async function portada(pdf, plan, miniatura, nombre) {
    const { rgb } = PDFLib;
    const gris = rgb(0.36, 0.42, 0.45);
    const W = plan.hoja.ancho, H = plan.hoja.alto, M = 46;
    const pagina = pdf.addPage([W, H]);
    const escribir = escritor(pagina, await letras(pdf));
    const horizontal = W > H;
    const anchoTexto = horizontal ? 290 : W - 2 * M;

    let y = M;
    if (nombre) y = escribir(nombre, M, y, { cuerpo: 10, color: gris }) + 6;
    y = escribir('Guía para armar tu póster', M, y, { cuerpo: 22, negrita: true, ancho: anchoTexto, interlinea: 1.15 }) + 10;

    const datos = [
      ['Hojas', plan.columnas + ' de ancho × ' + plan.filas + ' de alto = ' + plan.total],
      ['Papel', PAPELES[plan.papel].nombre + ', ' + plan.orientacion],
      ['Bordes', textoBordes(plan.bordes)],
      ['Póster armado', medida(plan)],
    ];
    for (const [rotulo, valor] of datos) {
      escribir(rotulo, M, y, { color: gris });
      y = escribir(valor, M + 92, y, { negrita: true, ancho: anchoTexto - 92 }) + 2;
    }
    y += 10;

    const conBorde = Object.values(plan.bordes).some((b) => b > 0);
    const pasos = [
      'Imprime al 100 % o en «Tamaño real». No uses «Ajustar a la página».',
      'Ordena las hojas con el mapa: salen en ese orden, después de esta guía.',
      conBorde ? 'Recorta la franja blanca de cada hoja.' : 'Recorta la franja blanca que haya dejado la impresora.',
      'Ponlas boca abajo, júntalas sin montarlas y pégalas por detrás con cinta de papel.',
    ];
    pasos.forEach((paso, i) => {
      escribir(i + 1 + '.', M, y, { negrita: true });
      y = escribir(paso, M + 18, y, { ancho: anchoTexto - 18 }) + 3;
    });

    // Mapa: todas las hojas con su número, sobre la imagen en pequeño.
    const caja = horizontal
      ? { x: M + anchoTexto + 28, y: M, ancho: W - M - (M + anchoTexto + 28), alto: H - 2 * M }
      : { x: M, y: y + 14, ancho: W - 2 * M, alto: H - M - (y + 14) };
    const e = Math.min(caja.ancho / plan.poster.ancho, caja.alto / (plan.filas * plan.util.alto));
    const mapaAncho = plan.poster.ancho * e;
    const mx = caja.x + (caja.ancho - mapaAncho) / 2, my = caja.y;
    if (miniatura) {
      pagina.drawImage(miniatura, { x: mx, y: H - my - plan.poster.alto * e, width: mapaAncho, height: plan.poster.alto * e, opacity: 0.55 });
    }
    const w = plan.util.ancho * e, h = plan.util.alto * e;
    const cuerpo = Math.max(5, Math.min(26, Math.min(w, h) * 0.42));
    for (const hoja of plan.hojas) {
      const x = mx + hoja.columna * w, yy = my + hoja.fila * h;
      pagina.drawRectangle({ x, y: H - yy - h, width: w, height: h, borderWidth: 0.7, borderColor: rgb(0.04, 0.11, 0.14) });
      const r = cuerpo * 0.78;
      pagina.drawCircle({ x: x + w / 2, y: H - yy - h / 2, size: r, color: rgb(1, 1, 1) });
      escribir(String(hoja.numero), x + w / 2, yy + h / 2 - cuerpo * 0.62, { cuerpo: cuerpo * (hoja.numero > 99 ? 0.72 : 0.9), negrita: true, centrado: true });
    }
  }

  /* Hoja de calibración: flechas a 0, 1, 2… 20 puntos de cada orilla. La más
     baja que salga completa en cada lado es el número que va en ese lado. */
  async function crearCalibracion({ papel = 'carta', orientacion = 'vertical', nombre = '' } = {}) {
    const { rgb } = PDFLib;
    const p = PAPELES[papel];
    const horizontal = orientacion === 'horizontal';
    const W = horizontal ? p.alto : p.ancho, H = horizontal ? p.ancho : p.alto;
    const pdf = await nuevoPdf('Hoja de calibración ' + p.nombre + ' ' + orientacion, nombre);
    const pagina = pdf.addPage([W, H]);
    const fuentes = await letras(pdf);
    const escribir = escritor(pagina, fuentes);
    const tinta = rgb(0.04, 0.11, 0.14);

    // Flecha con la punta en (0, 0), apuntando hacia arriba (y hacia abajo).
    const FLECHA = 'M0 0 L7 9 L3 9 L3 19 L-3 19 L-3 9 L-7 9 Z';
    const giro = { arriba: 0, derecha: -90, abajo: 180, izquierda: 90 };
    const paso = 22;
    for (let i = 0; i <= BORDE_MAXIMO; i++) {
      const t = (i - BORDE_MAXIMO / 2) * paso;
      const puntas = {
        arriba: [W / 2 + t, i], abajo: [W / 2 + t, H - i],
        izquierda: [i, H / 2 + t], derecha: [W - i, H / 2 + t],
      };
      const rotulo = { arriba: [0, 22], abajo: [0, -31], izquierda: [27, -4.5], derecha: [-27, -4.5] };
      for (const lado in puntas) {
        const [x, y] = puntas[lado];
        pagina.drawSvgPath(FLECHA, { x, y: H - y, rotate: PDFLib.degrees(giro[lado]), color: tinta, borderWidth: 0 });
        escribir(String(i), x + rotulo[lado][0], y + rotulo[lado][1], { cuerpo: 8, centrado: true });
      }
    }

    const ancho = Math.min(400, W - 180), x = (W - ancho) / 2;
    let y = horizontal ? 104 : 150;
    y = escribir('Hoja de calibración', x, y, { cuerpo: 24, negrita: true, ancho }) + 2;
    y = escribir(p.nombre + ' ' + orientacion + '. Sirve para imprimir «sin borde».', x, y, { ancho }) + 14;
    const pasos = [
      'Imprime esta hoja al 100 % o en «Tamaño real», en la misma impresora y con el mismo papel del póster.',
      'Mira las flechas de cada orilla: algunas salen con la punta cortada.',
      'En cada lado busca la primera flecha con la punta completa. Ese es el número de ese lado.',
      'Escribe los cuatro números en la página, en «Sin borde».',
    ];
    pasos.forEach((texto, i) => {
      escribir(i + 1 + '.', x, y, { negrita: true, cuerpo: 12 });
      y = escribir(texto, x + 20, y, { ancho: ancho - 20, cuerpo: 12 }) + 5;
    });

    // Ejemplo ampliado: la 6 sale cortada, la 7 completa.
    y += 16;
    const e = 2.6, orilla = y + 6;
    const ejemplo = [[5, 'cortada'], [6, 'cortada'], [7, 'completa'], [8, 'completa']];
    pagina.drawLine({ start: { x, y: H - orilla }, end: { x: x + ancho, y: H - orilla }, thickness: 0.8, color: tinta, dashArray: [4, 3] });
    ejemplo.forEach(([n, estado], i) => {
      const cx = x + ancho * (i + 0.5) / 4;
      const corte = Math.max(0, 7 - n) * e;       // lo que se come la impresora
      const { pushGraphicsState, popGraphicsState, rectangle, clip, endPath } = PDFLib;
      pagina.pushOperators(pushGraphicsState(), rectangle(x, H - orilla - 90, ancho, 90), clip(), endPath());
      pagina.drawSvgPath(FLECHA, { x: cx, y: H - (orilla - corte + Math.max(0, n - 7) * e), scale: e, color: n === 7 ? rgb(0.83, 0, 0.42) : tinta, borderWidth: 0 });
      pagina.pushOperators(popGraphicsState());
      escribir(String(n), cx, orilla + 58, { cuerpo: 13, negrita: true, centrado: true });
      escribir(estado, cx, orilla + 74, { cuerpo: 9.5, centrado: true });
    });
    escribir('En este ejemplo el número es 7.', x + ancho / 2, orilla + 98, { cuerpo: 12, negrita: true, centrado: true });
    return pdf.save({ useObjectStreams: false });
  }

  return { PAPELES, BORDE, BORDE_MAXIMO, HOJAS_MAXIMO, CON_BORDE, calcular, crearPdf, crearCalibracion, aCm, aPulgadas, textoBordes, resumen };
});
