#!/usr/bin/env node
/**
 * Genera build/icon.icns, el ícono de la app en macOS, con la marca vigente (la
 * misma geometría y los mismos colores que el ícono de Windows).
 *
 *   node scripts/hacer-icono-mac.mjs [salida.icns] [--png <vista-1024.png>]
 *
 * Node puro, sin dependencias: cada tamaño se dibuja de forma nativa (no se
 * achica el de 1024) con 4 x 4 muestras por píxel. La grilla es la de macOS: el
 * cuadrado redondeado mide 824 px dentro de un lienzo de 1024, con 100 px de
 * margen transparente a cada lado (sin ese margen el ícono se ve más grande que
 * los demás en el Dock). El .icns se commitea: esto no corre en el runner.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/* La marca, en un lienzo de 100 x 100. El fondo va de 3 a 97 con radio 21. */
const FONDO = { x: 3, y: 3, lado: 94, radio: 21 }
const ACERO = [[49, 90, 114], [35, 63, 80]] // gradiente a 45 grados
const BLANCO = [250, 248, 244]
const NARANJA = [[226, 119, 8], [200, 92, 0]] // gradiente horizontal
const BARRAS = [[21, 19, 21, 62], [59, 19, 21, 62]]
const HUECOS = [[26, 24, 11, 17], [26, 66, 11, 10], [64, 24, 11, 17], [64, 66, 11, 10]]
const TRAVESANO = [[24, 45], [78, 45], [66, 57], [24, 57]]

const mezcla = ([a, b], t) => a.map((v, i) => v + (b[i] - v) * t)
const enRect = (x, y, [rx, ry, w, h]) => x >= rx && x < rx + w && y >= ry && y < ry + h

function enFondo(x, y) {
  const { x: fx, y: fy, lado, radio } = FONDO
  if (x < fx || y < fy || x > fx + lado || y > fy + lado) return false
  const dx = Math.max(fx + radio - x, 0, x - (fx + lado - radio))
  const dy = Math.max(fy + radio - y, 0, y - (fy + lado - radio))
  return dx * dx + dy * dy <= radio * radio
}

/** Polígono convexo con los vértices en sentido horario (eje Y hacia abajo). */
function enPoligono(x, y, p) {
  for (let i = 0; i < p.length; i++) {
    const [ax, ay] = p[i]
    const [bx, by] = p[(i + 1) % p.length]
    if ((bx - ax) * (y - ay) - (by - ay) * (x - ax) < 0) return false
  }
  return true
}

/** Color de la marca en un punto, o null si es transparente. */
function color(x, y) {
  if (!enFondo(x, y)) return null
  if (enPoligono(x, y, TRAVESANO)) return mezcla(NARANJA, x / 100)
  if (HUECOS.some((r) => enRect(x, y, r))) return mezcla(ACERO, (x + y) / 200)
  if (BARRAS.some((r) => enRect(x, y, r))) return BLANCO
  return mezcla(ACERO, (x + y) / 200)
}

function dibujar(lado) {
  const MUESTRAS = 4
  const pixeles = Buffer.alloc(lado * lado * 4)
  const escala = 824 / FONDO.lado // píxeles de un lienzo de 1024 por unidad de la marca
  const aMarca = (px) => FONDO.x + ((px * 1024) / lado - 100) / escala
  for (let j = 0; j < lado; j++) {
    for (let i = 0; i < lado; i++) {
      let r = 0, g = 0, b = 0, n = 0
      for (let sj = 0; sj < MUESTRAS; sj++) {
        const y = aMarca(j + (sj + 0.5) / MUESTRAS)
        for (let si = 0; si < MUESTRAS; si++) {
          const c = color(aMarca(i + (si + 0.5) / MUESTRAS), y)
          if (!c) continue
          r += c[0]; g += c[1]; b += c[2]; n++
        }
      }
      if (n === 0) continue
      const o = (j * lado + i) * 4
      pixeles[o] = Math.round(r / n)
      pixeles[o + 1] = Math.round(g / n)
      pixeles[o + 2] = Math.round(b / n)
      pixeles[o + 3] = Math.round((n * 255) / (MUESTRAS * MUESTRAS))
    }
  }
  return pixeles
}

/* ---------------------------------- PNG ---------------------------------- */

const TABLA_CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc32 = (b) => {
  let c = 0xffffffff
  for (const v of b) c = TABLA_CRC[(c ^ v) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function trozo(tipo, datos) {
  const largo = Buffer.alloc(4)
  largo.writeUInt32BE(datos.length)
  const cuerpo = Buffer.concat([Buffer.from(tipo, 'ascii'), datos])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(cuerpo))
  return Buffer.concat([largo, cuerpo, crc])
}

function png(lado) {
  const pixeles = dibujar(lado)
  const fila = lado * 4
  // Filtro 2 (diferencia con la fila de arriba): comprime mucho mejor los planos.
  const crudo = Buffer.alloc((fila + 1) * lado)
  for (let j = 0; j < lado; j++) {
    const base = j * (fila + 1)
    crudo[base] = 2
    for (let k = 0; k < fila; k++) {
      const arriba = j > 0 ? pixeles[(j - 1) * fila + k] : 0
      crudo[base + 1 + k] = (pixeles[j * fila + k] - arriba) & 0xff
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(lado, 0)
  ihdr.writeUInt32BE(lado, 4)
  ihdr[8] = 8 // bits por canal
  ihdr[9] = 6 // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    trozo('IHDR', ihdr),
    trozo('IDAT', deflateSync(crudo, { level: 9 })),
    trozo('IEND', Buffer.alloc(0))
  ])
}

/* ---------------------------------- ICNS --------------------------------- */

/* Cabecera 'icns' + largo total (big endian) y una lista de trozos
   [tipo de 4 letras][largo del trozo][PNG]. ic07=128, ic08=256, ic09=512,
   ic10=1024 (512@2x), ic11=16@2x, ic12=32@2x, ic13=128@2x, ic14=256@2x. */
const TIPOS = [['ic11', 32], ['ic12', 64], ['ic07', 128], ['ic13', 256], ['ic08', 256], ['ic14', 512], ['ic09', 512], ['ic10', 1024]]

const argumentos = process.argv.slice(2)
const iPng = argumentos.indexOf('--png')
const vista = iPng >= 0 ? argumentos.splice(iPng, 2)[1] : null
const salida = resolve(argumentos[0] ?? join(ROOT, 'build', 'icon.icns'))

const porLado = new Map()
for (const [, lado] of TIPOS) if (!porLado.has(lado)) porLado.set(lado, png(lado))

const trozos = TIPOS.map(([tipo, lado]) => {
  const datos = porLado.get(lado)
  const cab = Buffer.alloc(8)
  cab.write(tipo, 0, 'ascii')
  cab.writeUInt32BE(datos.length + 8, 4)
  return Buffer.concat([cab, datos])
})
const cabecera = Buffer.alloc(8)
cabecera.write('icns', 0, 'ascii')
cabecera.writeUInt32BE(8 + trozos.reduce((n, b) => n + b.length, 0), 4)

mkdirSync(dirname(salida), { recursive: true })
writeFileSync(salida, Buffer.concat([cabecera, ...trozos]))
console.log(`✓ ${salida} (${TIPOS.length} tamaños, hasta 1024 x 1024)`)
if (vista) {
  mkdirSync(dirname(resolve(vista)), { recursive: true })
  writeFileSync(resolve(vista), porLado.get(1024))
  console.log(`✓ vista de 1024 en ${resolve(vista)}`)
}
