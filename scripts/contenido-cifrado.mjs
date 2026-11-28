#!/usr/bin/env node
/**
 * El producto, cifrado, para poder compilar en un repositorio PÚBLICO.
 *
 *   node scripts/contenido-cifrado.mjs generar-clave <archivo>   # una sola vez
 *   node scripts/contenido-cifrado.mjs cifrar       # en la máquina de desarrollo
 *   node scripts/contenido-cifrado.mjs descifrar    # en el runner, antes de compilar
 *   node scripts/contenido-cifrado.mjs verificar    # ¿el cifrado está al día?
 *   node scripts/contenido-cifrado.mjs sellar <archivo-o-carpeta> <salida.mfenc>
 *   node scripts/contenido-cifrado.mjs abrir <entrada.mfenc> <carpeta-destino>
 *
 * La clave se toma, en este orden, de:
 *   1. la opción  --clave-archivo <ruta>
 *   2. la variable de entorno MI_HERRERIA_CONTENIDO_KEY (así llega desde el secret)
 *   3. el archivo que indique  ../ruta-de-la-clave.txt  (un renglón con la ruta,
 *      absoluta o relativa a ese .txt; vive fuera del repositorio)
 *
 * ---------------------------------------------------------------------------
 * Por qué existe
 * ---------------------------------------------------------------------------
 *
 * El build de Mac corre en GitHub Actions, en un repositorio público (son los que
 * tienen minutos de macOS sin límite). En un repo público queda a la vista todo lo
 * que se sube y cualquiera puede bajar los artefactos de una corrida. Así que dos
 * cosas viajan cifradas:
 *
 *  · EL PRODUCTO, en dos paquetes:
 *      contenido-cifrado/app.mfenc      src/ y web-dist-current/ completos
 *      contenido-cifrado/pruebas.mfenc  pruebas/ completo (unitarias y de punta a
 *                                       punta, sin sus salidas)
 *    Los originales están en el .gitignore; el workflow los descifra al empezar.
 *  · LOS ARTEFACTOS (los .dmg, la carpeta de entrega, los registros y la
 *    evidencia): el workflow los sella antes de subirlos y se abren en la máquina
 *    de desarrollo con la misma clave.
 *
 * La clave NO está en el repo. Un fork no recibe los secrets, así que no puede
 * descifrar nada.
 *
 * AES-256-GCM: además de ocultar, detecta cualquier alteración. Un archivo tocado o
 * una clave equivocada no descifra "algo raro": falla.
 *
 * NUNCA se imprime la clave ni nada derivado de ella.
 *
 * ---------------------------------------------------------------------------
 * Las pruebas: pruebas/ci-lista.json
 * ---------------------------------------------------------------------------
 *
 * Tiene el campo "pruebas": los nombres de archivo de pruebas/ (*.test.cjs o
 * *.test.mjs) que corre el runner, en orden. Viaja cifrada: la lista no es pública.
 * Al paquete entra todo pruebas/ menos las carpetas de salida (salida*,
 * evidencia*, resultado*, captura*, registro*, tmp, node_modules) y los registros
 * sueltos.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const VARIABLE_CLAVE = 'MI_HERRERIA_CONTENIDO_KEY'
/** En la máquina de desarrollo: dónde está la clave. Fuera del repositorio. */
const PUNTERO_CLAVE = join(ROOT, '..', 'ruta-de-la-clave.txt')
const MARCA = Buffer.from('MHENC1')
const MARCA_PAQUETE = Buffer.from('MHPKG1')

export const LISTA_CI = 'pruebas/ci-lista.json'
export const PRUEBA_PUNTA_A_PUNTA = 'pruebas/e2e.mjs'

/**
 * Lo que viaja cifrado en el paquete del producto (carpetas relativas a la raíz,
 * con `/`). Si se agrega algo con código del producto, va acá Y en el .gitignore.
 */
const ENTRADAS_APP = ['src', 'web-dist-current']
const OBLIGATORIOS_APP = ['src/main.cjs', 'src/preload.cjs', 'web-dist-current/index.html']

/** Ruido del sistema que no se cifra ni se verifica. */
const IGNORADOS = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])
/** Salidas de las pruebas: se quedan donde se generaron. */
const CARPETAS_DE_SALIDA = /^(\.?tmp|node_modules|(salida|evidencia|resultado|captura|registro)s?([-_. ].*)?)$/i
const ARCHIVOS_DE_SALIDA = /\.(log|mfenc|dmg|zip|webm|mp4)$/i
/** Tope del paquete de pruebas: si se pasa, casi seguro se coló una salida. */
const MAX_PRUEBAS = 30 * 1024 * 1024

/** Nada que parezca un secreto entra a un paquete: se corta antes de cifrar. */
const PARECE_SECRETO =
  /\.(p12|pfx|pem|key|cer|b64|env|p8|mobileprovision|keychain)$|password|passwd|app-specific|credencial|para-entrega|para-venta/i

export const PAQUETES = {
  app: {
    archivo: 'contenido-cifrado/app.mfenc',
    listar: () => {
      const lista = []
      for (const e of ENTRADAS_APP) lista.push(...archivosDe(e))
      const rutas = [...new Set(lista)].sort()
      const faltan = OBLIGATORIOS_APP.filter((f) => !rutas.includes(f))
      if (faltan.length > 0) {
        throw new Error(`Faltan ${faltan.join(', ')}: corré "node scripts/sincronizar.mjs" antes de cifrar.`)
      }
      return rutas
    }
  },
  pruebas: {
    archivo: 'contenido-cifrado/pruebas.mfenc',
    listar: () => {
      if (!existsSync(join(ROOT, LISTA_CI))) {
        throw new Error(`Falta ${LISTA_CI}: es la lista de pruebas que corre el runner.`)
      }
      const lista = JSON.parse(readFileSync(join(ROOT, LISTA_CI), 'utf8'))
      const pruebas = Array.isArray(lista.pruebas) ? lista.pruebas : []
      if (pruebas.length === 0) throw new Error(`${LISTA_CI} no lista ninguna prueba.`)
      for (const p of pruebas) {
        if (typeof p !== 'string' || p.includes('/') || p.includes('\\') || !/\.test\.(cjs|mjs)$/.test(p)) {
          throw new Error(`${LISTA_CI}: "${p}" no es el nombre de un archivo *.test.cjs o *.test.mjs de pruebas/.`)
        }
        if (!existsSync(join(ROOT, 'pruebas', p))) throw new Error(`${LISTA_CI}: no existe pruebas/${p}.`)
      }
      const rutas = archivosDe('pruebas', { sinSalidas: true }).sort()
      for (const p of pruebas) {
        if (!rutas.includes(`pruebas/${p}`)) throw new Error(`pruebas/${p} quedó afuera del paquete.`)
      }
      const bytes = rutas.reduce((n, r) => n + statSync(join(ROOT, r)).size, 0)
      if (bytes > MAX_PRUEBAS) {
        throw new Error(
          `pruebas/ pesa ${(bytes / 1048576).toFixed(1)} MB (tope ${MAX_PRUEBAS / 1048576} MB): ` +
            'seguramente hay salidas de una corrida. Movelas a una carpeta salida/ o evidencia/.'
        )
      }
      return rutas
    }
  }
}

/* -------------------------------- clave --------------------------------- */

/** Opciones --clave-archivo, --destino y --forzar, sacadas de los argumentos. */
function opciones(argv) {
  const posicionales = []
  const o = { claveArchivo: null, destino: null, forzar: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--clave-archivo') o.claveArchivo = argv[++i]
    else if (argv[i] === '--destino') {
      o.destino = argv[++i]
      if (!o.destino) throw new Error('--destino necesita una carpeta.')
    } else if (argv[i] === '--forzar') o.forzar = true
    else posicionales.push(argv[i])
  }
  return { ...o, posicionales }
}

let claveArchivoOpcion = null

/** Ruta del archivo de clave anotada en el puntero local, o null si no hay puntero. */
function claveLocal() {
  if (!existsSync(PUNTERO_CLAVE)) return null
  const ruta = readFileSync(PUNTERO_CLAVE, 'utf8').trim()
  return ruta ? resolve(dirname(PUNTERO_CLAVE), ruta) : null
}

function clave() {
  let texto = ''
  let origen = ''
  if (claveArchivoOpcion) {
    if (!existsSync(claveArchivoOpcion)) throw new Error(`No existe el archivo de clave indicado: ${claveArchivoOpcion}`)
    texto = readFileSync(claveArchivoOpcion, 'utf8')
    origen = '--clave-archivo'
  } else if (process.env[VARIABLE_CLAVE]) {
    texto = process.env[VARIABLE_CLAVE]
    origen = VARIABLE_CLAVE
  } else {
    const local = claveLocal()
    if (local && existsSync(local)) {
      texto = readFileSync(local, 'utf8')
      origen = 'el archivo local'
    }
  }
  const k = Buffer.from(texto.trim(), 'base64')
  if (k.length !== 32) {
    throw new Error(
      'No hay clave de contenido válida (tienen que ser 32 bytes en base64). En el runner es el secret ' +
        `${VARIABLE_CLAVE}; en la máquina de desarrollo, la opción --clave-archivo o el archivo ` +
        'que indique ../ruta-de-la-clave.txt.' +
        (origen ? ` Se intentó con: ${origen}.` : '')
    )
  }
  return k
}

/* ------------------------------- cifrado -------------------------------- */

export function cifrar(buffer, k) {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', k, iv)
  const cuerpo = Buffer.concat([c.update(buffer), c.final()])
  return Buffer.concat([MARCA, iv, c.getAuthTag(), cuerpo])
}

export function descifrar(buffer, k) {
  if (buffer.length < MARCA.length + 28 || !buffer.subarray(0, MARCA.length).equals(MARCA)) {
    throw new Error('No es un archivo cifrado por este script.')
  }
  const iv = buffer.subarray(MARCA.length, MARCA.length + 12)
  const tag = buffer.subarray(MARCA.length + 12, MARCA.length + 28)
  const d = createDecipheriv('aes-256-gcm', k, iv, { authTagLength: 16 })
  d.setAuthTag(tag)
  try {
    return Buffer.concat([d.update(buffer.subarray(MARCA.length + 28)), d.final()])
  } catch {
    throw new Error('No se pudo descifrar: la clave no es la correcta o el archivo fue alterado.')
  }
}

const sha = (b) => createHash('sha256').update(b).digest('hex')

/* ---------------------- el paquete (varios archivos) ---------------------- */

/** Todos los archivos de una carpeta, recursivo, rutas relativas con `/`. */
function archivosDe(rel, { sinSalidas = false } = {}) {
  const abs = join(ROOT, rel)
  if (!existsSync(abs)) return []
  if (statSync(abs).isFile()) return [rel]
  const salida = []
  for (const e of readdirSync(abs, { withFileTypes: true })) {
    if (IGNORADOS.has(e.name)) continue
    const hijo = `${rel}/${e.name}`
    if (e.isDirectory()) {
      if (!(sinSalidas && CARPETAS_DE_SALIDA.test(e.name))) salida.push(...archivosDe(hijo, { sinSalidas }))
    } else if (e.isFile()) {
      if (!(sinSalidas && ARCHIVOS_DE_SALIDA.test(e.name))) salida.push(hijo)
    }
  }
  return salida
}

/** Formato: MARCA_PAQUETE, u32 cantidad, y por archivo: u16 largo de ruta, ruta
 *  (utf8), u32 tamaño, datos. Sin tar a propósito: es idéntico en cualquier
 *  sistema y no depende de qué tar haya instalado. */
function empaquetar(rutas) {
  const partes = [MARCA_PAQUETE]
  const n = Buffer.alloc(4)
  n.writeUInt32BE(rutas.length)
  partes.push(n)
  for (const rel of rutas) {
    if (PARECE_SECRETO.test(rel)) {
      throw new Error(`${rel} parece un secreto, una clave o material privado: no se cifra dentro de un paquete.`)
    }
    const datos = readFileSync(join(ROOT, rel))
    const ruta = Buffer.from(rel, 'utf8')
    const cab = Buffer.alloc(2)
    cab.writeUInt16BE(ruta.length)
    const tam = Buffer.alloc(4)
    tam.writeUInt32BE(datos.length)
    partes.push(cab, ruta, tam, datos)
  }
  return Buffer.concat(partes)
}

/** @returns {Map<string, Buffer>} ruta relativa → contenido */
function desempaquetar(buf) {
  if (buf.length < MARCA_PAQUETE.length + 4 || !buf.subarray(0, MARCA_PAQUETE.length).equals(MARCA_PAQUETE)) {
    throw new Error('El paquete descifrado no tiene el formato esperado.')
  }
  let o = MARCA_PAQUETE.length
  const n = buf.readUInt32BE(o)
  o += 4
  const mapa = new Map()
  for (let i = 0; i < n; i++) {
    const largo = buf.readUInt16BE(o)
    o += 2
    const ruta = buf.toString('utf8', o, o + largo)
    o += largo
    const tam = buf.readUInt32BE(o)
    o += 4
    // Defensa contra rutas que se escapen de la raíz: el paquete es autenticado,
    // pero un descifrado nunca debería poder escribir fuera de su destino.
    if (isAbsolute(ruta) || /^[A-Za-z]:/.test(ruta) || ruta.split('/').includes('..') || ruta.includes('\\')) {
      throw new Error(`El paquete trae una ruta no permitida: ${ruta}`)
    }
    mapa.set(ruta, buf.subarray(o, o + tam))
    o += tam
  }
  return mapa
}

function leerPaquete(id, k) {
  const archivo = join(ROOT, PAQUETES[id].archivo)
  if (!existsSync(archivo)) throw new Error(`Falta ${PAQUETES[id].archivo}.`)
  return desempaquetar(descifrar(readFileSync(archivo), k))
}

/* ------------------------------- comandos -------------------------------- */

function cmdGenerarClave(archivo) {
  const pedido = archivo || claveLocal()
  if (!pedido) throw new Error('Uso: generar-clave <archivo> (o anotá la ruta en ../ruta-de-la-clave.txt).')
  const destino = resolve(pedido)
  if (existsSync(destino)) throw new Error(`Ya existe ${destino}: no se pisa. Una clave perdida no se puede recuperar.`)
  mkdirSync(dirname(destino), { recursive: true })
  writeFileSync(destino, randomBytes(32).toString('base64'), { flag: 'wx', mode: 0o600 })
  console.log(`✓ clave nueva guardada en ${destino} (el contenido no se muestra)`)
}

function cmdCifrar() {
  const k = clave()
  // Primero se listan los dos: si falta algo, no queda un paquete nuevo y otro viejo.
  const listas = Object.keys(PAQUETES).map((id) => [id, PAQUETES[id].listar()])
  for (const [id, rutas] of listas) {
    const { archivo } = PAQUETES[id]
    const plano = empaquetar(rutas)
    const destino = join(ROOT, archivo)
    mkdirSync(dirname(destino), { recursive: true })
    // Si el cifrado vigente ya corresponde a este contenido, no se reescribe: cada
    // cifrado lleva un IV nuevo y ensuciaría el historial con un cambio que no es.
    if (existsSync(destino)) {
      try {
        if (descifrar(readFileSync(destino), k).equals(plano)) {
          console.log(`= ${archivo} (sin cambios, ${rutas.length} archivos)`)
          continue
        }
      } catch {
        /* se reescribe */
      }
    }
    writeFileSync(destino, cifrar(plano, k))
    console.log(`✓ ${rutas.length} archivos → ${archivo} (${plano.length} bytes en claro)`)
  }
  if (!existsSync(join(ROOT, PRUEBA_PUNTA_A_PUNTA))) {
    console.log(`· Aviso: todavía no existe ${PRUEBA_PUNTA_A_PUNTA}; "Probar en Mac" la necesita.`)
  }
}

/**
 * Descifra los dos paquetes. Sin `--destino` lo hace en la raíz del proyecto (así
 * lo usa el runner). Con `--destino <carpeta>` lo deja en otra carpeta, sin tocar
 * el proyecto: sirve para comprobar el cifrado sin pisar nada.
 */
function cmdDescifrar(forzar, destinoOpcion) {
  const k = clave()
  const base = destinoOpcion ? resolve(destinoOpcion) : ROOT
  const mapas = Object.keys(PAQUETES).map((id) => [id, leerPaquete(id, k)])
  // No se descifra encima de trabajo distinto: en la máquina de desarrollo pisaría
  // cambios recientes con la versión del último cifrado.
  const distintos = []
  for (const [, mapa] of mapas) {
    for (const [rel, datos] of mapa) {
      const destino = join(base, rel)
      if (existsSync(destino) && !readFileSync(destino).equals(datos)) distintos.push(rel)
    }
  }
  if (distintos.length > 0 && !forzar) {
    throw new Error(
      `Hay ${distintos.length} archivo(s) en claro que difieren de lo cifrado (${distintos.slice(0, 3).join(', ')}` +
        `${distintos.length > 3 ? ', …' : ''}). Si querés pisarlos, repetí con --forzar; si son cambios nuevos, corré "cifrar".`
    )
  }
  for (const [id, mapa] of mapas) {
    for (const [rel, datos] of mapa) {
      const destino = join(base, rel)
      mkdirSync(dirname(destino), { recursive: true })
      writeFileSync(destino, datos)
    }
    console.log(`✓ ${mapa.size} archivos restaurados desde ${PAQUETES[id].archivo}${destinoOpcion ? ' en ' + base : ''}`)
  }
}

/**
 * ¿El cifrado corresponde a los originales de hoy?
 *
 * El build de Mac compila con lo que está CIFRADO en el repo, no con el original.
 * Si alguien corrige algo y no vuelve a cifrar, Windows sale con el cambio y Mac
 * con la versión vieja, sin que nada lo avise. Compara cada original contra lo
 * cifrado, en las dos direcciones: archivos distintos, sobrantes y faltantes.
 */
function cmdVerificar() {
  const k = clave()
  for (const id of Object.keys(PAQUETES)) {
    const mapa = leerPaquete(id, k)
    const originales = PAQUETES[id].listar()
    const problemas = []
    for (const rel of originales) {
      if (!mapa.has(rel)) problemas.push(`${rel} (no está en el cifrado)`)
      else if (sha(readFileSync(join(ROOT, rel))) !== sha(mapa.get(rel))) problemas.push(`${rel} (cambió)`)
    }
    for (const rel of mapa.keys()) {
      if (!originales.includes(rel)) problemas.push(`${rel} (está cifrado pero ya no existe)`)
    }
    if (problemas.length > 0) {
      throw new Error(
        `El cifrado de ${PAQUETES[id].archivo} está desactualizado: ${problemas.slice(0, 5).join('; ')}` +
          `${problemas.length > 5 ? '; …' : ''}. Corré "npm run contenido:cifrar".`
      )
    }
    console.log(`✓ ${PAQUETES[id].archivo} está al día con los originales (${originales.length} archivos)`)
  }
}

/*
 * Para los artefactos: empaqueta con tar (está en macOS, Linux y Windows 10+) y
 * cifra el paquete. El tar va por la entrada y la salida estándar, con `cwd`, y
 * NUNCA recibe una ruta: el tar de GNU que trae Git para Windows toma "C:/…" como
 * un servidor remoto.
 */
const MAX_TAR = 2 ** 31 - 1

function cmdSellar(entrada, salida) {
  if (!entrada || !salida) throw new Error('Uso: sellar <archivo-o-carpeta> <salida.mfenc>')
  const k = clave()
  const abs = resolve(entrada)
  if (!existsSync(abs)) throw new Error(`No existe ${entrada}.`)
  // COPYFILE_DISABLE: sin los archivos "._*" que agrega el tar de macOS.
  const r = spawnSync('tar', ['-cf', '-', basename(abs)], {
    cwd: dirname(abs),
    maxBuffer: MAX_TAR,
    env: { ...process.env, COPYFILE_DISABLE: '1' }
  })
  if (r.status !== 0) throw new Error(`tar falló: ${String(r.stderr ?? r.error?.message ?? '').trim()}`)
  mkdirSync(dirname(resolve(salida)), { recursive: true })
  writeFileSync(salida, cifrar(r.stdout, k))
  console.log(`✓ ${basename(abs)} → ${basename(salida)} (${(statSync(salida).size / 1048576).toFixed(1)} MB, cifrado)`)
}

function cmdAbrir(entrada, destino) {
  if (!entrada || !destino) throw new Error('Uso: abrir <entrada.mfenc> <carpeta-destino>')
  const plano = descifrar(readFileSync(entrada), clave())
  mkdirSync(destino, { recursive: true })
  const r = spawnSync('tar', ['-xf', '-'], { cwd: destino, input: plano, maxBuffer: MAX_TAR })
  if (r.status !== 0) throw new Error(`tar falló al extraer: ${String(r.stderr ?? r.error?.message ?? '').trim()}`)
  console.log(`✓ ${basename(entrada)} abierto en ${resolve(destino)}`)
}

// ¿Se ejecutó este archivo directamente? Las dos rutas se comparan ya resueltas:
// en macOS la carpeta temporal es un enlace y, sin resolverlo, la comparación daba
// falso y el script salía sin hacer nada.
const esPrincipal = (() => {
  try {
    return !!process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()

if (esPrincipal) {
  try {
    const { claveArchivo, destino, forzar, posicionales } = opciones(process.argv.slice(2))
    claveArchivoOpcion = claveArchivo ? resolve(claveArchivo) : null
    const [cmd, a, b] = posicionales
    if (cmd === 'generar-clave') cmdGenerarClave(a)
    else if (cmd === 'cifrar') cmdCifrar()
    else if (cmd === 'descifrar') cmdDescifrar(forzar, destino)
    else if (cmd === 'verificar') cmdVerificar()
    else if (cmd === 'sellar') cmdSellar(a, b)
    else if (cmd === 'abrir') cmdAbrir(a, b)
    else {
      throw new Error(
        'Comandos: generar-clave <archivo> | cifrar | descifrar [--forzar] [--destino <carpeta>] | verificar | sellar <entrada> <salida> | abrir <entrada> <destino>  (opción: --clave-archivo <ruta>)'
      )
    }
  } catch (e) {
    console.error(`✗ ${e.message}`)
    process.exit(1)
  }
}
