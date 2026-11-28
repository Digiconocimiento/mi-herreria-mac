#!/usr/bin/env node
/**
 * Arma la carpeta "Entrega Mac" con los dos .dmg, con los nombres que ve el
 * comprador.
 *
 *   node scripts/armar-entrega-mac.mjs                       # dist/ → "Entrega Mac"/
 *   node scripts/armar-entrega-mac.mjs <origen> <destino>    # otras carpetas
 *
 * En el runner corre después de compilar; la carpeta se sella y se sube como
 * artefacto. En la máquina de desarrollo sirve para renombrar los .dmg de una
 * compilación de prueba ya abierta.
 *
 * Los nombres son sólo ASCII a propósito: tar en macOS y en Windows no se ponen de
 * acuerdo con la normalización de los acentos (NFC contra NFD) y un nombre con
 * tildes puede llegar partido en dos archivos.
 *
 * La guía de instalación (un PDF) no pasa por el repositorio ni por el runner: se
 * deja en la carpeta de entrega en la máquina de desarrollo. Este script no la
 * exige ni la toca, y no borra nada.
 *
 * Corta si no hay exactamente dos .dmg, uno por arquitectura, o si alguno no puede
 * ser la aplicación entera.
 */
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ORIGEN = resolve(process.argv[2] ?? join(ROOT, 'dist'))
const DESTINO = resolve(process.argv[3] ?? join(ROOT, 'Entrega Mac'))
const MIN_BYTES = 50 * 1024 * 1024

const NOMBRES = [
  { patron: /-macOS-arm64\.dmg$/, nombre: 'Mi Herreria - Mac con chip Apple (M1, M2, M3, M4).dmg' },
  { patron: /-macOS-x64\.dmg$/, nombre: 'Mi Herreria - Mac con procesador Intel.dmg' }
]
const GUIA = 'Como instalar Mi Herreria en Mac.pdf'

function falla(mensaje) {
  console.error(`✗ ${mensaje}`)
  process.exit(1)
}

/** Una imagen de disco de Apple termina con un bloque de 512 bytes que empieza con "koly". */
function esImagenDeDisco(ruta, bytes) {
  if (bytes < 512) return false
  const marca = Buffer.alloc(4)
  const archivo = openSync(ruta, 'r')
  try {
    readSync(archivo, marca, 0, 4, bytes - 512)
  } finally {
    closeSync(archivo)
  }
  return marca.toString('ascii') === 'koly'
}

if (!existsSync(ORIGEN)) falla(`No existe ${ORIGEN}: primero hay que compilar (npm run build:mac).`)
const dmgs = readdirSync(ORIGEN).filter((f) => f.endsWith('.dmg'))
if (dmgs.length !== 2) falla(`Tiene que haber exactamente dos .dmg de origen y hay ${dmgs.length}: ${dmgs.join(', ') || 'ninguno'}.`)

// Primero se comprueban los dos: no queda una entrega a medias.
const copias = NOMBRES.map(({ patron, nombre }) => {
  const coincidencias = dmgs.filter((f) => patron.test(f))
  if (coincidencias.length !== 1) falla(`Esperaba un .dmg que coincida con ${patron} y encontré ${coincidencias.length}.`)
  const origen = join(ORIGEN, coincidencias[0])
  const bytes = statSync(origen).size
  if (bytes < MIN_BYTES) falla(`${coincidencias[0]} pesa ${(bytes / 1048576).toFixed(1)} MB: es demasiado chico para ser la aplicación.`)
  if (!esImagenDeDisco(origen, bytes)) falla(`${coincidencias[0]} no es una imagen de disco completa.`)
  return { origen, nombre, bytes }
})

mkdirSync(DESTINO, { recursive: true })
for (const { origen, nombre, bytes } of copias) {
  copyFileSync(origen, join(DESTINO, nombre))
  console.log(`✓ ${nombre} (${(bytes / 1048576).toFixed(1)} MB)`)
}

console.log(`✓ Entrega Mac lista: ${copias.length} instaladores`)
console.log(existsSync(join(DESTINO, GUIA)) ? `✓ La guía (${GUIA}) está en la carpeta.` : `· La guía (${GUIA}) se agrega en la máquina de desarrollo.`)
