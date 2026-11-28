#!/usr/bin/env node
/**
 * Pasa el producto de la carpeta de desarrollo a este repositorio y lo cifra.
 *
 *   node scripts/sincronizar.mjs                  # compilar, copiar, cifrar y verificar
 *   node scripts/sincronizar.mjs --sin-compilar   # usa la web ya compilada
 *   node scripts/sincronizar.mjs --sin-cifrar     # sólo copiar
 *
 * La carpeta de desarrollo es ../Codigo (o la variable MI_HERRERIA_CODIGO). Sólo
 * corre en la máquina de desarrollo: el runner no tiene el código fuente.
 *
 * Qué hace:
 *   1. Compila la interfaz (npm run build -w @mi-herreria/web).
 *   2. Rehace src/ (la app de escritorio, sin las pruebas) y web-dist-current/
 *      (la interfaz compilada, sin mapas). Son las DOS ÚNICAS carpetas que borra:
 *      así no se acumulan archivos de compilaciones anteriores.
 *   3. Copia las pruebas unitarias de escritorio a pruebas/, ajustando sus rutas.
 *      Nunca borra nada de pruebas/ ni pisa un archivo que no haya generado él.
 *   4. Cifra los dos paquetes y verifica que correspondan a los originales.
 */
import { spawnSync } from 'node:child_process'
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync
} from 'node:fs'
import { basename, dirname, join, posix, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CODIGO = resolve(process.env.MI_HERRERIA_CODIGO || join(REPO, '..', 'Codigo'))
const ESCRITORIO = join(CODIGO, 'apps', 'desktop')
const FUENTE_SRC = join(ESCRITORIO, 'src')
const FUENTE_WEB = join(CODIGO, 'apps', 'web', 'dist')
const GENERADAS = ['src', 'web-dist-current']
const IGNORADOS = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])
const ES_PRUEBA = /\.test\.(cjs|mjs)$/
const MARCA = '// Copia generada por scripts/sincronizar.mjs. No editar acá: el original está en apps/desktop/src.'

const argumentos = process.argv.slice(2)
const conocidos = ['--sin-compilar', '--sin-cifrar']

function falla(mensaje) {
  console.error(`✗ ${mensaje}`)
  process.exit(1)
}

const desconocido = argumentos.find((a) => !conocidos.includes(a))
if (desconocido) falla(`Opción desconocida: ${desconocido}. Opciones: ${conocidos.join(', ')}.`)
if (process.env.GITHUB_ACTIONS === 'true') falla('sincronizar.mjs sólo corre en la máquina de desarrollo.')

const leerJson = (ruta) => JSON.parse(readFileSync(ruta, 'utf8'))
const posixDe = (p) => p.split(sep).join('/')

/* ------------------------------ comprobaciones ---------------------------- */

for (const f of [join(CODIGO, 'package.json'), join(ESCRITORIO, 'package.json'), join(FUENTE_SRC, 'main.cjs')]) {
  if (!existsSync(f)) falla(`No encuentro ${f}. ¿La carpeta de desarrollo es ${CODIGO}?`)
}
const repo = leerJson(join(REPO, 'package.json'))
const escritorio = leerJson(join(ESCRITORIO, 'package.json'))
if (repo.name !== 'mi-herreria' || leerJson(join(CODIGO, 'package.json')).name !== 'mi-herreria') {
  falla('Alguno de los dos package.json no es el de Mi Herrería.')
}
const dentro = (a, b) => (a + sep).toLowerCase().startsWith((b + sep).toLowerCase())
if (dentro(CODIGO, REPO) || dentro(REPO, CODIGO)) falla('La carpeta de desarrollo y el repositorio no pueden estar una dentro de la otra.')

// Lo que se compila en el runner tiene que ser lo mismo que se compila para Windows.
const diferencias = []
if (repo.version !== escritorio.version) diferencias.push(`version: repositorio ${repo.version}, escritorio ${escritorio.version}`)
for (const [nombre, version] of Object.entries(escritorio.dependencies ?? {})) {
  if (repo.dependencies?.[nombre] !== version) diferencias.push(`dependencia ${nombre}: escritorio ${version}, repositorio ${repo.dependencies?.[nombre] ?? '(falta)'}`)
}
for (const nombre of ['electron', 'electron-builder']) {
  const version = escritorio.devDependencies?.[nombre]
  if (repo.devDependencies?.[nombre] !== version) diferencias.push(`${nombre}: escritorio ${version}, repositorio ${repo.devDependencies?.[nombre] ?? '(falta)'}`)
}
if (repo.build.appId !== escritorio.build?.appId) diferencias.push('appId distinto')
// En Mac el nombre del paquete va SIN tildes: con tilde la app se cierra al
// arrancar. Windows la conserva; salvo por eso, tienen que ser el mismo nombre.
const sinTildes = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '')
if (repo.build.productName !== sinTildes(escritorio.build?.productName) || repo.productName !== repo.build.productName) {
  diferencias.push('productName: en el repositorio tiene que ser el del escritorio, sin tildes')
}
if (diferencias.length > 0) {
  falla(`package.json del repositorio quedó desparejo:\n  ${diferencias.join('\n  ')}\nAjustalo, corré "npm install" y volvé a sincronizar.`)
}

/* -------------------------------- compilar -------------------------------- */

if (!argumentos.includes('--sin-compilar')) {
  console.log('· Compilando la interfaz…')
  const desde = Date.now()
  const entorno = { ...process.env }
  delete entorno.ELECTRON_RUN_AS_NODE
  const r = spawnSync('npm run build -w @mi-herreria/web', { cwd: CODIGO, shell: true, stdio: 'inherit', env: entorno })
  if (r.status !== 0) falla('La compilación de la interfaz falló: no se tocó nada del repositorio.')
  if (!existsSync(join(FUENTE_WEB, 'index.html')) || statSync(join(FUENTE_WEB, 'index.html')).mtimeMs < desde - 5000) {
    falla(`La compilación no dejó un index.html nuevo en ${FUENTE_WEB}.`)
  }
} else {
  console.log('· Sin compilar: se usa la interfaz que ya está en apps/web/dist.')
}

/* ------------------------------- qué copiar ------------------------------- */

/** Archivos de una carpeta, recursivo, rutas relativas con `/`. */
function archivos(base, rel = '') {
  const salida = []
  for (const e of readdirSync(join(base, rel), { withFileTypes: true })) {
    if (IGNORADOS.has(e.name)) continue
    const hijo = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) salida.push(...archivos(base, hijo))
    else if (e.isFile()) salida.push(hijo)
    else falla(`${join(base, hijo)} no es un archivo común (¿enlace simbólico?).`)
  }
  return salida.sort()
}

if (!existsSync(join(FUENTE_WEB, 'index.html'))) falla(`No existe ${join(FUENTE_WEB, 'index.html')}: compilá la interfaz.`)
const todosSrc = archivos(FUENTE_SRC)
const deSrc = todosSrc.filter((f) => !ES_PRUEBA.test(f))
const pruebas = todosSrc.filter((f) => ES_PRUEBA.test(f))
const deWeb = archivos(FUENTE_WEB).filter((f) => !f.endsWith('.map'))
if (!deSrc.includes('main.cjs') || !deSrc.includes('preload.cjs')) falla('Faltan main.cjs o preload.cjs en apps/desktop/src.')

// La interfaz tiene que abrirse desde un archivo: rutas relativas y presentes.
const html = readFileSync(join(FUENTE_WEB, 'index.html'), 'utf8')
for (const [, ref] of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
  if (/^(data:|https?:|#)/.test(ref)) continue
  if (ref.startsWith('/')) falla(`index.html usa la ruta absoluta ${ref}: en la app empaquetada no carga.`)
  if (!deWeb.includes(posix.normalize(ref.split(/[?#]/)[0]))) falla(`index.html pide ${ref} y no está en la compilación.`)
}

/* --------------------------- rehacer las carpetas ------------------------- */

/** Borra SÓLO src/ o web-dist-current/ de este repositorio, que genera este script. */
function vaciarGenerada(nombre) {
  if (!GENERADAS.includes(nombre)) falla(`"${nombre}" no es una carpeta generada.`)
  const destino = join(REPO, nombre)
  if (!existsSync(destino)) return
  const info = lstatSync(destino)
  const real = realpathSync.native(destino)
  const esperado = join(realpathSync.native(REPO), nombre)
  if (info.isSymbolicLink() || !info.isDirectory() || real.toLowerCase() !== esperado.toLowerCase()) {
    falla(`${destino} no es una carpeta común del repositorio: no se borra.`)
  }
  rmSync(destino, { recursive: true, force: false, maxRetries: 5, retryDelay: 200 })
}

function copiar(base, lista, nombre) {
  vaciarGenerada(nombre)
  for (const rel of lista) {
    const destino = join(REPO, nombre, rel)
    mkdirSync(dirname(destino), { recursive: true })
    copyFileSync(join(base, rel), destino)
  }
  console.log(`✓ ${nombre}/ (${lista.length} archivos)`)
}

copiar(FUENTE_SRC, deSrc, 'src')
copiar(FUENTE_WEB, deWeb, 'web-dist-current')

/* --------------------------------- pruebas -------------------------------- */

/**
 * La copia vive en pruebas/, hermana de src/: las rutas relativas del original
 * (require, import, new URL y __dirname) se reescriben para que sigan apuntando a
 * lo mismo.
 */
function adaptarPrueba(texto, rel) {
  const carpeta = posix.dirname(posixDe(rel))
  const origen = posix.join('src', carpeta)
  let salida = texto.replace(
    /(\brequire(?:\.resolve)?\(\s*|\bimport\(\s*|\bfrom\s+|\bnew URL\(\s*)(["'`])(\.\.?\/[^"'`]*)\2/g,
    (_todo, antes, comilla, ruta) => {
      let nueva = posix.relative('pruebas', posix.join(origen, ruta))
      if (!nueva.startsWith('.')) nueva = `./${nueva}`
      return `${antes}${comilla}${nueva}${comilla}`
    }
  )
  const avisos = []
  if (/\b__dirname\b/.test(salida)) {
    if (rel.endsWith('.cjs')) {
      const definicion = `const __carpetaOriginal = require("node:path").join(__dirname, "..", ${JSON.stringify(origen)});`
      salida = salida.replace(/\b__dirname\b/g, '__carpetaOriginal')
      const estricto = salida.match(/^\s*(["'])use strict\1;?[^\n]*\n/)
      const corte = estricto ? estricto[0].length : 0
      salida = `${salida.slice(0, corte)}${definicion}\n${salida.slice(corte)}`
    } else avisos.push('usa __dirname')
  }
  if (/\b__filename\b/.test(salida)) avisos.push('usa __filename')
  if (/fileURLToPath\(\s*import\.meta\.url|import\.meta\.(dirname|filename)/.test(salida)) avisos.push('calcula rutas desde import.meta')
  return { texto: `${MARCA}\n${salida}`, avisos }
}

const CARPETA_PRUEBAS = join(REPO, 'pruebas')
mkdirSync(CARPETA_PRUEBAS, { recursive: true })
const nombres = new Set()
const copias = []
for (const rel of pruebas) {
  const nombre = basename(rel)
  if (nombres.has(nombre)) falla(`Hay dos pruebas que se llaman ${nombre}.`)
  nombres.add(nombre)
  const destino = join(CARPETA_PRUEBAS, nombre)
  if (existsSync(destino) && !readFileSync(destino, 'utf8').startsWith(MARCA)) {
    falla(`pruebas/${nombre} existe y no lo generó este script: no se pisa. Renombrá una de las dos.`)
  }
  const { texto, avisos } = adaptarPrueba(readFileSync(join(FUENTE_SRC, rel), 'utf8'), rel)
  copias.push({ destino, texto })
  for (const a of avisos) console.log(`· Aviso: ${nombre} ${a}; revisá que siga encontrando sus archivos desde pruebas/.`)
}
for (const { destino, texto } of copias) writeFileSync(destino, texto)
console.log(`✓ pruebas/ (${copias.length} pruebas unitarias copiadas)`)

for (const f of readdirSync(CARPETA_PRUEBAS)) {
  if (ES_PRUEBA.test(f) && !nombres.has(f) && readFileSync(join(CARPETA_PRUEBAS, f), 'utf8').startsWith(MARCA)) {
    console.log(`· Aviso: pruebas/${f} ya no existe en apps/desktop/src. Sacala de ci-lista.json y del disco si corresponde.`)
  }
}

const LISTA = join(CARPETA_PRUEBAS, 'ci-lista.json')
if (!existsSync(LISTA)) {
  writeFileSync(LISTA, `${JSON.stringify({ pruebas: [...nombres].sort() }, null, 2)}\n`)
  console.log('✓ pruebas/ci-lista.json creada')
} else {
  const listadas = leerJson(LISTA).pruebas ?? []
  const sinListar = [...nombres].filter((n) => !listadas.includes(n))
  if (sinListar.length > 0) console.log(`· Aviso: no están en ci-lista.json (el runner no las corre): ${sinListar.join(', ')}`)
}

/* --------------------------------- cifrar --------------------------------- */

if (!argumentos.includes('--sin-cifrar')) {
  for (const comando of ['cifrar', 'verificar']) {
    const r = spawnSync(process.execPath, [join(REPO, 'scripts', 'contenido-cifrado.mjs'), comando], { cwd: REPO, stdio: 'inherit' })
    if (r.status !== 0) falla(`"contenido-cifrado.mjs ${comando}" falló.`)
  }
}
console.log('✓ Repositorio sincronizado.')
