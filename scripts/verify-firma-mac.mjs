#!/usr/bin/env node
/**
 * Portero de la firma, la notarización y el contenido. Se corre DESPUÉS de
 * electron-builder y corta el build si los .app que acaba de generar no están
 * firmados con Developer ID, notarizados y completos.
 *
 *   node scripts/verify-firma-mac.mjs      # o `npm run verify:firma-mac`
 *
 * POR QUÉ EXISTE: app-builder-lib no corta si faltan las variables de
 * notarización; imprime "skipped macOS notarization" y termina en verde con dos
 * .dmg sin notarizar. El usuario vería el cartel de Gatekeeper.
 *
 * Qué mira, en cada arquitectura:
 *   · la firma (Developer ID, cadena hasta Apple, sello de tiempo, hardened
 *     runtime) del .app y de los Helpers, y los entitlements efectivos
 *   · el Info.plist (identificador, versión, macOS mínimo, permisos), el ícono y
 *     la arquitectura del ejecutable
 *   · que el app.asar traiga exactamente el producto descifrado, y nada de pruebas
 *     ni material de desarrollo
 *   · el ticket de notarización y lo que contesta Gatekeeper
 * y que estén los dos .dmg.
 *
 * El log de un repo público lo lee cualquiera: por la consola sale sólo qué se
 * comprobó. El detalle (salidas de codesign y spctl, nombres de archivos) va al
 * archivo MI_HERRERIA_LOG_FIRMA (o $RUNNER_TEMP/verify-firma.log), que el workflow
 * sella. Fuera de GitHub Actions también se muestra.
 *
 * Lee APPLE_TEAM_ID del entorno. Si está, exige que la firma declare ESE Team ID.
 *
 * Sale 0 si está todo; 1 si algo falló; 2 si no hay nada que mirar o no es macOS.
 *
 * El nombre del .app lleva tilde y en macOS puede venir en NFD (electron-builder
 * normaliza así los nombres de archivo en Mac): los nombres se buscan en el disco y
 * se comparan normalizados.
 */
import { appendFileSync, existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SALIDA = join(ROOT, 'dist')
const nfc = (s) => String(s ?? '').normalize('NFC')

/* ------------------------------ el contenido ----------------------------- */

/** Archivos de una carpeta, recursivo, rutas relativas con `/`. */
function archivos(base, rel) {
  const abs = join(base, rel)
  if (!existsSync(abs)) return []
  return readdirSync(abs, { withFileTypes: true }).flatMap((e) => {
    if (e.name === '.DS_Store') return []
    const hijo = `${rel}/${e.name}`
    return e.isDirectory() ? archivos(base, hijo) : [hijo]
  })
}

/**
 * Revisa un app.asar contra el producto descifrado del proyecto.
 * @returns {Array<{que: string, bien: boolean, detalle: string}>}
 */
export function revisarAsar(rutaAsar, raiz, pkg) {
  const asar = createRequire(join(raiz, 'package.json'))('@electron/asar')
  const resultados = []
  const anotar = (bien, que, detalle = '') => resultados.push({ que, bien, detalle })

  /** ruta normalizada → ruta tal como figura en el paquete (sólo archivos) */
  const dentro = new Map()
  for (const p of asar.listPackage(rutaAsar, { isPack: false })) {
    const interno = p.split(sep).join('/').replace(/^\/+/, '')
    if (asar.statFile(rutaAsar, interno.split('/').join(sep)).files) continue
    dentro.set(nfc(interno), interno)
  }
  const leer = (rel) => asar.extractFile(rutaAsar, dentro.get(nfc(rel)).split('/').join(sep))

  const minimos = ['package.json', 'src/main.cjs', 'src/preload.cjs', 'web-dist-current/index.html', 'node_modules/electron-updater/package.json']
  const sinMinimos = minimos.filter((f) => !dentro.has(f))
  anotar(sinMinimos.length === 0, 'app.asar: trae el programa, la interfaz y sus dependencias', `faltan: ${sinMinimos.join(', ')}`)

  const esperados = [...archivos(raiz, 'src'), ...archivos(raiz, 'web-dist-current')].filter(
    (f) => !/\.test\.(cjs|mjs)$/.test(f) && !f.endsWith('.map')
  )
  anotar(esperados.length > 0, 'proyecto: el producto está descifrado para comparar', 'no hay src/ ni web-dist-current/')
  const faltan = esperados.filter((f) => !dentro.has(nfc(f)))
  anotar(faltan.length === 0, 'app.asar: están todos los archivos del producto', `faltan ${faltan.length}: ${faltan.slice(0, 10).join(', ')}`)
  const distintos = esperados.filter((f) => dentro.has(nfc(f)) && !leer(f).equals(readFileSync(join(raiz, f))))
  anotar(distintos.length === 0, 'app.asar: cada archivo es idéntico al descifrado', `difieren ${distintos.length}: ${distintos.slice(0, 10).join(', ')}`)

  const conocidos = new Set(esperados.map(nfc))
  const sobrantes = [...dentro.keys()].filter(
    (p) =>
      (!p.startsWith('node_modules/') && p !== 'package.json' && !conocidos.has(p)) ||
      /\.test\.(cjs|mjs)$/.test(p) && !p.startsWith('node_modules/') ||
      /\.miherreria$|mi-herreria-data\.json|para-entrega|para-venta/i.test(p)
  )
  anotar(sobrantes.length === 0, 'app.asar: no viaja nada más (pruebas, mapas ni datos)', `sobran ${sobrantes.length}: ${sobrantes.slice(0, 10).join(', ')}`)

  let meta = null
  try {
    meta = JSON.parse(leer('package.json').toString('utf8'))
  } catch {
    /* se informa abajo */
  }
  anotar(
    nfc(meta?.productName) === nfc(pkg.productName) && meta?.version === pkg.version && meta?.main === pkg.main,
    'app.asar: el package.json de adentro es el de esta versión',
    `productName=${meta?.productName} version=${meta?.version} main=${meta?.main}`
  )
  anotar(
    Boolean(meta) && !('scripts' in meta) && !('devDependencies' in meta) && !('build' in meta),
    'app.asar: el package.json de adentro no trae scripts ni configuración de desarrollo',
    `claves: ${Object.keys(meta ?? {}).join(', ')}`
  )
  return resultados
}

/* ----------------------------- la verificación ---------------------------- */

function verificar() {
  if (process.platform !== 'darwin') {
    console.error('[firma] Sólo corre en macOS: usa codesign, spctl y xcrun stapler.')
    process.exit(2)
  }

  const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const TEAM_ID = (process.env.APPLE_TEAM_ID ?? '').trim()
  const publico = process.env.GITHUB_ACTIONS === 'true'
  const DETALLE = process.env.MI_HERRERIA_LOG_FIRMA || join(process.env.RUNNER_TEMP || tmpdir(), 'verify-firma.log')
  writeFileSync(DETALLE, '')

  const detallar = (texto) => {
    appendFileSync(DETALLE, `${texto}\n`)
    if (!publico) console.log(texto.replace(/^/gm, '        '))
  }

  // No se corta en el primer problema: se juntan todos. "No está firmado" y "está
  // firmado pero sin sello de tiempo" se arreglan distinto.
  let fallas = 0
  let seccion = ''
  const titulo = (t) => {
    seccion = t
    console.log(`\n[firma] ${t}`)
    appendFileSync(DETALLE, `\n[${t}]\n`)
  }
  const check = (condicion, que, detalle = '') => {
    console.log(`  ${condicion ? 'OK   ' : 'FALLA'} ${que}`)
    appendFileSync(DETALLE, `${condicion ? 'OK   ' : 'FALLA'} ${que}\n`)
    if (!condicion) {
      fallas++
      if (detalle) detallar(`  (${seccion}) ${que}\n    ${detalle}`)
    }
    return condicion
  }
  const aviso = (que) => console.log(`  AVISO ${que}`)

  const sh = (cmd, args) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    // codesign y spctl escriben en stderr incluso cuando salen bien: se junta todo.
    const salida = `${r.stdout ?? ''}${r.stderr ?? ''}`
    appendFileSync(DETALLE, `$ ${cmd} ${args.join(' ')}\n${salida}\n`)
    return { status: r.status, stdout: r.stdout ?? '', salida }
  }

  /* qué .app hay que mirar: las carpetas llevan el sufijo que pone electron-builder
     (`mac-arm64` para Apple Silicon y `mac` a secas para Intel) */
  const bundles = (existsSync(SALIDA) ? readdirSync(SALIDA) : [])
    .filter((d) => d === 'mac' || d.startsWith('mac-'))
    .flatMap((d) =>
      readdirSync(join(SALIDA, d))
        .filter((f) => nfc(f) === nfc(`${PKG.productName}.app`))
        .map((f) => ({ carpeta: d, app: join(SALIDA, d, f) }))
    )
  if (bundles.length === 0) {
    console.error('[firma] No encontré ningún .app del producto en dist/. Este script va después del empaquetado.')
    process.exit(2)
  }
  titulo('compilación')
  check(
    bundles.map((b) => b.carpeta).sort().join(',') === 'mac,mac-arm64',
    'están las dos arquitecturas (Apple Silicon e Intel)',
    bundles.map((b) => b.carpeta).join(', ')
  )

  /** Cada cosa por separado: "sin firmar" y "sin hardened runtime" se arreglan distinto. */
  const verificarFirma = (etiqueta, ruta) => {
    const { salida } = sh('codesign', ['-dv', '--verbose=4', ruta])
    check(!/Signature=adhoc/.test(salida), `${etiqueta}: no quedó con la firma ad-hoc`,
      'electron-builder no encontró el certificado: revisar CSC_LINK, CSC_KEY_PASSWORD y CSC_NAME')
    check(/^Authority=Developer ID Application: /m.test(salida), `${etiqueta}: firmado con Developer ID Application`)
    check(/Apple Root CA/.test(salida), `${etiqueta}: la cadena llega hasta Apple Root CA`,
      'si hay una sola línea Authority, al .p12 le faltan los intermedios de Apple')
    check(/^Timestamp=/m.test(salida), `${etiqueta}: tiene sello de tiempo seguro`)
    check(/flags=\S*runtime/.test(salida), `${etiqueta}: hardened runtime activado`)
    if (!TEAM_ID) {
      check(/^TeamIdentifier=(?!not set)/m.test(salida), `${etiqueta}: declara un Team ID`)
      return
    }
    check(salida.includes(`TeamIdentifier=${TEAM_ID}`), `${etiqueta}: el Team ID es el esperado`, 'no coincide con APPLE_TEAM_ID')
    const requisito = sh('codesign', ['--verify', '--strict', '-R', `=anchor apple generic and certificate leaf[subject.OU] = "${TEAM_ID}"`, ruta])
    check(requisito.status === 0, `${etiqueta}: ancla en Apple con el equipo esperado`)
  }

  const entitlementsDe = (ruta) => {
    for (const args of [['-d', '--entitlements', '-', '--xml', ruta], ['-d', '--entitlements', ':-', ruta]]) {
      const r = sh('codesign', args)
      if (r.stdout.includes('<plist')) return r.stdout
    }
    return ''
  }

  for (const { carpeta, app } of bundles) {
    const arquitectura = carpeta === 'mac' ? 'x86_64' : 'arm64'
    titulo(`app ${arquitectura}`)

    const plist = sh('plutil', ['-convert', 'json', '-o', '-', join(app, 'Contents', 'Info.plist')])
    let info = null
    try {
      info = JSON.parse(plist.stdout)
    } catch {
      /* se informa abajo */
    }
    check(Boolean(info), 'se puede leer el Info.plist')

    verificarFirma('la app', app)
    // El sello del .app incluye el hash de todo Contents/: si algo cambió después de
    // firmar, acá aparece "a sealed resource is missing or invalid".
    check(sh('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app]).status === 0,
      'la firma verifica en todo el bundle (--deep --strict)')

    const frameworks = join(app, 'Contents', 'Frameworks')
    const helpers = existsSync(frameworks) ? readdirSync(frameworks).filter((f) => / Helper.*\.app$/.test(f)) : []
    check(helpers.length >= 4, 'están los Helpers de Electron', `encontré ${helpers.length}: ${helpers.join(', ')}`)
    for (const h of helpers) verificarFirma(`Helper${h.replace(/^.* Helper/, '').replace(/\.app$/, '')}`, join(frameworks, h))

    const ejecutable = join(app, 'Contents', 'MacOS', info?.CFBundleExecutable ?? PKG.productName)
    check(nfc(info?.CFBundleExecutable) === nfc(PKG.productName) && existsSync(ejecutable),
      'el ejecutable existe y se llama como el producto', `CFBundleExecutable=${info?.CFBundleExecutable}`)

    const renderer = helpers.find((h) => /\(Renderer\)/.test(h))
    check(Boolean(renderer), 'está el Helper (Renderer)')
    for (const [etiqueta, ruta] of [['la app', app], ['Helper (Renderer)', renderer ? join(frameworks, renderer) : null]]) {
      if (!ruta) continue
      const ent = entitlementsDe(ruta)
      if (!ent) {
        aviso(`${etiqueta}: no pude leer los entitlements firmados`)
        continue
      }
      for (const clave of ['allow-jit', 'allow-unsigned-executable-memory', 'disable-library-validation']) {
        check(new RegExp(`com\\.apple\\.security\\.cs\\.${clave}</key>\\s*<true/>`).test(ent), `${etiqueta}: lleva ${clave}`)
      }
      check(!ent.includes('com.apple.security.app-sandbox'), `${etiqueta}: sin App Sandbox`)
    }

    const mac = PKG.build.mac
    check(info?.CFBundleIdentifier === PKG.build.appId, 'identificador correcto', `vale ${info?.CFBundleIdentifier}`)
    check(info?.CFBundleShortVersionString === PKG.version, `versión ${PKG.version}`, `vale ${info?.CFBundleShortVersionString}`)
    check(info?.LSMinimumSystemVersion === mac.minimumSystemVersion, `macOS mínimo ${mac.minimumSystemVersion}`,
      `vale ${info?.LSMinimumSystemVersion}`)
    check(nfc(info?.CFBundleName) === nfc(PKG.productName), 'nombre visible del producto', `vale ${info?.CFBundleName}`)
    check(info?.LSApplicationCategoryType === mac.category, 'categoría declarada', `vale ${info?.LSApplicationCategoryType}`)
    for (const [k, v] of Object.entries(mac.extendInfo ?? {})) {
      check(JSON.stringify(info?.[k]) !== undefined && nfc(JSON.stringify(info?.[k])) === nfc(JSON.stringify(v)),
        `Info.plist declara ${k}`, `vale ${JSON.stringify(info?.[k])}`)
    }

    const recursos = join(app, 'Contents', 'Resources')
    const icono = join(recursos, 'icon.icns')
    // Sin el ícono propio electron-builder usa el de Electron y el build sale en verde.
    check(existsSync(icono) && readFileSync(icono).equals(readFileSync(join(ROOT, mac.icon))), 'trae el ícono del producto')
    check(!existsSync(join(recursos, 'app-update.yml')), 'sin actualización automática (no hay app-update.yml)')

    const lipo = sh('lipo', ['-archs', ejecutable])
    check(lipo.status === 0 && lipo.stdout.trim() === arquitectura, `el ejecutable es ${arquitectura}`, lipo.salida.trim())

    const asar = join(recursos, 'app.asar')
    if (check(existsSync(asar) && statSync(asar).size > 0, 'trae app.asar')) {
      try {
        for (const r of revisarAsar(asar, ROOT, PKG)) check(r.bien, r.que, r.detalle)
      } catch (e) {
        check(false, 'se puede leer el app.asar', e.message)
      }
    }

    // `stapler validate` prueba que el ticket está PEGADO al bundle, que es lo que
    // hace que la Mac del usuario lo acepte incluso sin internet.
    check(sh('xcrun', ['stapler', 'validate', app]).status === 0, 'tiene el ticket de notarización pegado',
      'la notarización no corrió o no se pegó (buscar "skipped macOS notarization" en el registro)')
    const spctl = sh('spctl', ['-a', '-t', 'exec', '-vvv', app])
    check(spctl.status === 0, 'Gatekeeper la acepta')
    check(/source=Notarized Developer ID/.test(spctl.salida), 'Gatekeeper la reconoce como notarizada')
  }

  titulo('instaladores')
  const dmgs = existsSync(SALIDA) ? readdirSync(SALIDA).filter((f) => f.endsWith('.dmg')) : []
  const esperados = ['arm64', 'x64'].map((a) =>
    PKG.build.dmg.artifactName.replace('${version}', PKG.version).replace('${arch}', a).replace('${ext}', 'dmg')
  )
  check(dmgs.length === 2 && esperados.every((n) => dmgs.includes(n)), 'se generaron los dos .dmg con sus nombres',
    `esperaba ${esperados.join(' y ')}; hay ${dmgs.join(', ') || 'ninguno'}`)

  console.log('')
  if (fallas > 0) {
    console.log(`[firma] ${fallas} verificación(es) fallaron: los .dmg NO se pueden entregar.`)
    console.log('[firma] El detalle está en los registros (sellados en GitHub Actions).')
    process.exit(1)
  }
  console.log('[firma] Firma, notarización y contenido verificados: los .dmg se pueden entregar.')
}

// ¿Se ejecutó directamente? (importado, sólo expone revisarAsar).
const esPrincipal = (() => {
  try {
    return !!process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()
if (esPrincipal) verificar()
