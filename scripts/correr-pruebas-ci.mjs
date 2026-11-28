#!/usr/bin/env node
/**
 * Corre las pruebas unitarias del runner de Mac, una por una, y deja un renglón por
 * prueba.
 *
 *   node scripts/correr-pruebas-ci.mjs            # todas las de pruebas/ci-lista.json
 *   node scripts/correr-pruebas-ci.mjs update     # sólo las que empiezan con ese texto
 *
 * Por qué existe en vez de un `for` en el workflow:
 *
 *  · La lista de pruebas vive en pruebas/ci-lista.json, que viaja CIFRADA. El
 *    repositorio es público: el script no la nombra y el log de la corrida tampoco
 *    (en GitHub Actions cada prueba sale con su número, no con su nombre).
 *  · La salida completa de cada prueba describe el funcionamiento del programa, así
 *    que va a un archivo y a la consola sólo va el conteo. Los archivos quedan en
 *    la carpeta de registros para sellarlos y subirlos como artefacto:
 *      MI_HERRERIA_LOGS_PRUEBAS, o $RUNNER_TEMP/logs-unitarios, o <temporal>/logs-unitarios
 *  · Si una prueba se cae, en el log sólo sale el tipo de error, nunca el mensaje ni
 *    una línea del código.
 *
 * En la máquina de desarrollo (sin GITHUB_ACTIONS) se muestran los nombres. Con
 * --sin-nombres se ocultan igual.
 *
 * Sale 0 si pasaron todas; 1 si alguna falló; 2 si la lista no está o no se puede leer.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const LISTA = join(ROOT, 'pruebas', 'ci-lista.json')
/** Tope por prueba: corta una colgada. */
const TOPE_MS = 5 * 60 * 1000

const argumentos = process.argv.slice(2)
const ocultarNombres = process.env.GITHUB_ACTIONS === 'true' || argumentos.includes('--sin-nombres')
const filtro = argumentos.find((a) => !a.startsWith('--')) ?? ''

if (!existsSync(LISTA)) {
  console.error('No encuentro pruebas/ci-lista.json: ¿se descifró el paquete de pruebas? (node scripts/contenido-cifrado.mjs descifrar)')
  process.exit(2)
}

let pruebas
try {
  pruebas = JSON.parse(readFileSync(LISTA, 'utf8')).pruebas
  if (!Array.isArray(pruebas) || pruebas.length === 0) throw new Error('lista vacía')
} catch (e) {
  console.error(`pruebas/ci-lista.json no se pudo leer: ${e.message}`)
  process.exit(2)
}
if (filtro) pruebas = pruebas.filter((p) => p.startsWith(filtro))
if (pruebas.length === 0) {
  console.error(`Ninguna prueba de la lista empieza con "${filtro}".`)
  process.exit(2)
}

const carpetaLogs = process.env.MI_HERRERIA_LOGS_PRUEBAS || join(process.env.RUNNER_TEMP || tmpdir(), 'logs-unitarios')
mkdirSync(carpetaLogs, { recursive: true })

// Las pruebas corren con Node, no con Electron; si la variable viene puesta se quita.
const entorno = { ...process.env }
delete entorno.ELECTRON_RUN_AS_NODE

/** Los totales que escribe node:test (informe TAP), o null si no llegó a escribirlos. */
function totalesDe(texto) {
  const ultimo = (nombre) => {
    const m = [...texto.matchAll(new RegExp(`^# ${nombre} (\\d+)\\s*$`, 'gm'))].pop()
    return m ? Number(m[1]) : null
  }
  const total = ultimo('tests')
  if (total === null) return null
  return { total, bien: ultimo('pass') ?? 0, mal: (ultimo('fail') ?? 0) + (ultimo('cancelled') ?? 0) }
}

/** Sólo el tipo del error, por ejemplo «AssertionError»; nunca el mensaje. */
function tipoDeErrorDe(texto) {
  const m = texto.match(/^\s*(?:#\s*)?(?:Uncaught\s+)?([A-Z][A-Za-z]*Error)\b/m) ?? texto.match(/\b(ERR_[A-Z_]+)\b/)
  return m ? m[1] : null
}

let fallaron = 0
const ancho = String(pruebas.length).length
pruebas.forEach((nombre, i) => {
  const n = `${String(i + 1).padStart(ancho, '0')}/${pruebas.length}`
  const etiqueta = ocultarNombres ? `prueba ${n}` : `${n} ${nombre.replace(/\.test\.(cjs|mjs)$/, '')}`
  const registro = join(carpetaLogs, `${nombre}.log`)
  if (!existsSync(join(ROOT, 'pruebas', nombre))) {
    fallaron++
    console.log(`${etiqueta} | FALLÓ: el archivo de la lista no existe`)
    return
  }
  const t0 = Date.now()
  const r = spawnSync(process.execPath, ['--no-warnings', '--test-reporter=tap', join('pruebas', nombre)], {
    cwd: ROOT,
    env: entorno,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    timeout: TOPE_MS
  })
  const salida = `${r.stdout ?? ''}${r.stderr ?? ''}`
  const seg = ((Date.now() - t0) / 1000).toFixed(1)
  writeFileSync(registro, salida)
  const codigo = r.error?.code === 'ETIMEDOUT' ? 'TIMEOUT' : (r.status ?? 'señal')
  const t = totalesDe(salida)
  const conteo = t ? `${t.bien} de ${t.total} casos` : '(sin conteo)'
  // Sólo aprueba con el informe de node:test completo: un archivo que termina el
  // proceso antes de informar, o que no corre ningún caso, no cuenta como aprobado.
  if (codigo === 0 && t && t.total > 0 && t.mal === 0) {
    console.log(`${etiqueta} exit=0 ${seg}s | ${conteo}`)
  } else {
    fallaron++
    const tipo = tipoDeErrorDe(salida)
    console.log(`${etiqueta} exit=${codigo} ${seg}s | FALLÓ ${conteo}${tipo ? ' (' + tipo + ')' : ''}; el detalle está en los registros`)
  }
})

console.log('')
console.log(fallaron === 0 ? `${pruebas.length} de ${pruebas.length} pruebas pasan.` : `${fallaron} de ${pruebas.length} pruebas fallaron.`)
process.exit(fallaron === 0 ? 0 : 1)
