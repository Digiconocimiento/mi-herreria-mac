#!/usr/bin/env node
/**
 * Baja ANTES de compilar, con reintentos, lo que electron-builder bajaría en medio
 * del build de Mac:
 *
 *   · Electron para las dos arquitecturas (darwin-arm64 y darwin-x64)
 *   · la herramienta que arma el .dmg (dmgbuild), la de la arquitectura del runner
 *
 *   node scripts/precalentar-electron.mjs
 *   node scripts/precalentar-electron.mjs --solo-comprobar   # sin bajar nada
 *
 * Un "504 Gateway Time-out" del CDN en medio del build tira el trabajo hecho (a
 * veces después de haber firmado y notarizado una arquitectura). Se usa la misma
 * copia de @electron/get que usa electron-builder, así los zips quedan en la caché
 * donde él los busca, verificados contra las sumas que trae el paquete `electron`.
 * Además se deja el archivo de sumas en esa caché: con él, electron-builder no
 * vuelve a pedirlo a la red en cada build.
 *
 * Lo de Electron CORTA si no se pudo (sin eso no hay build). Lo de dmgbuild es de
 * mejor esfuerzo: su dirección y sus sumas viven dentro de dmg-builder y no son una
 * API pública; si cambia la forma, se avisa y lo baja electron-builder en el build.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(join(ROOT, 'package.json'))
const requireBuilder = createRequire(require.resolve('app-builder-lib/package.json'))
const soloComprobar = process.argv.includes('--solo-comprobar')

const mod = await import(pathToFileURL(requireBuilder.resolve('@electron/get')).href)
const downloadArtifact = mod.downloadArtifact ?? mod.default?.downloadArtifact
const { downloadBuilderToolset, defaultElectronGetCacheRoot } = require('app-builder-lib/out/util/electronGet')
const version = require('electron/package.json').version
const sumasElectron = require('electron/checksums.json')
const zips = ['arm64', 'x64'].map((arch) => ({ arch, archivo: `electron-v${version}-darwin-${arch}.zip` }))

if (typeof downloadArtifact !== 'function' || typeof downloadBuilderToolset !== 'function') {
  console.error('✗ Cambió la forma de @electron/get o de app-builder-lib: revisar este script.')
  process.exit(1)
}
for (const { archivo } of zips) {
  if (!sumasElectron[archivo]) {
    console.error(`✗ electron/checksums.json no tiene la suma de ${archivo}.`)
    process.exit(1)
  }
}

const INTENTOS = 6
const dormir = (ms) => new Promise((r) => setTimeout(r, ms))

/** Corre `tarea` hasta INTENTOS veces con espera creciente. Devuelve su resultado o lanza el último error. */
async function conReintentos(etiqueta, tarea) {
  for (let intento = 1; ; intento++) {
    try {
      return await tarea()
    } catch (e) {
      if (intento >= INTENTOS) throw new Error(`${etiqueta}: ${INTENTOS} intentos fallidos (${e.message})`)
      const espera = 15 * intento
      console.log(`  ${etiqueta}: intento ${intento} falló (${e.message}); reintento en ${espera} s`)
      await dormir(espera * 1000)
    }
  }
}

for (const { arch, archivo } of zips) {
  if (soloComprobar) {
    console.log(`· ${archivo}: suma conocida, no se baja (--solo-comprobar)`)
    continue
  }
  try {
    await conReintentos(`Electron ${version} darwin-${arch}`, () =>
      downloadArtifact({ version, platform: 'darwin', arch, artifactName: 'electron', checksums: sumasElectron })
    )
    console.log(`✓ Electron ${version} darwin-${arch} en la caché y verificado`)
  } catch (e) {
    console.error(`✗ No se pudo bajar ${e.message}`)
    process.exit(1)
  }
}

if (!soloComprobar) {
  const cache = defaultElectronGetCacheRoot()
  mkdirSync(cache, { recursive: true })
  writeFileSync(
    join(cache, `SHASUMS256.txt-${version}`),
    Object.entries(sumasElectron).map(([archivo, suma]) => `${suma} *${archivo}`).join('\n') + '\n'
  )
  console.log('✓ sumas de Electron guardadas junto a la caché')
}

/* ------------------------------- dmgbuild -------------------------------- */

try {
  const dmgUtil = join(dirname(require.resolve('dmg-builder/package.json')), 'out', 'dmgUtil.js')
  const fuente = readFileSync(dmgUtil, 'utf8')
  const release = fuente.match(/releaseName:\s*"([^"]+)"/)?.[1]
  const plantilla = fuente.match(/filenameWithExt:\s*`([^`]+)`/)?.[1]
  const sumas = Object.fromEntries([...fuente.matchAll(/"(dmgbuild-bundle-[^"]+\.tar\.gz)":\s*"([0-9a-f]{64})"/g)].map((m) => [m[1], m[2]]))
  // Misma regla que dmg-builder: arm64 o x86_64 según la máquina que compila.
  const arq = process.arch === 'arm64' ? 'arm64' : 'x86_64'
  const archivo = plantilla?.replace('${arch}', arq)
  if (!release || !archivo || !sumas[archivo]) {
    console.log('· dmgbuild: no reconocí la forma de dmg-builder; lo bajará electron-builder en el build.')
  } else if (soloComprobar) {
    console.log(`· dmgbuild: ${release} / ${archivo} con suma conocida, no se baja (--solo-comprobar)`)
  } else {
    await conReintentos(`dmgbuild ${arq}`, () =>
      downloadBuilderToolset({ releaseName: release, filenameWithExt: archivo, checksums: sumas })
    )
    console.log(`✓ dmgbuild (${release}, ${arq}) en la caché`)
  }
} catch (e) {
  console.log(`· dmgbuild: no se pudo precalentar (${e.message}); lo bajará electron-builder en el build.`)
}
