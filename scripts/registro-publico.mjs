#!/usr/bin/env node
/**
 * Muestra en el log público sólo los hitos de un registro de electron-builder.
 *
 *   node scripts/registro-publico.mjs <registro>
 *
 * El log de un repositorio público lo lee cualquiera, y el de electron-builder
 * puede nombrar al titular del certificado, el Team ID, correos o archivos del
 * producto. Por eso funciona con LISTA BLANCA: sale el nombre de cada paso conocido
 * (y la arquitectura), nunca el resto del renglón. Los errores sólo se cuentan. El
 * registro completo viaja sellado.
 */
import { readFileSync } from 'node:fs'

const CONOCIDOS = new Set([
  'electron-builder',
  'loaded configuration',
  'writing effective config',
  'searching for node modules',
  'duplicate dependency references',
  'packaging',
  'downloading',
  'downloaded',
  'using cached artifact',
  'updating asar integrity executable resource',
  'signing',
  'executing @electron/notarize',
  'notarization successful',
  'building',
  'building block map',
  'skipped macOS notarization',
  'skipped macOS code signing',
  'skipped macOS application code signing'
])

const archivo = process.argv[2]
if (!archivo) {
  console.error('Uso: node scripts/registro-publico.mjs <registro>')
  process.exit(2)
}

let texto
try {
  texto = readFileSync(archivo, 'utf8')
} catch {
  console.log('(no hay registro del empaquetado)')
  process.exit(0)
}

const renglones = texto.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)
let errores = 0
let omitidos = 0
for (const renglon of renglones) {
  if (!renglon.trim()) continue
  if (/^\s*⨯/.test(renglon)) {
    errores++
    continue
  }
  const m = renglon.match(/^\s*•\s+(.*)$/)
  // El mensaje termina donde empiezan los datos (dos espacios o más).
  const mensaje = m?.[1].split(/\s{2,}/)[0].trim()
  if (!mensaje || !CONOCIDOS.has(mensaje)) {
    omitidos++
    continue
  }
  const arquitectura = renglon.match(/\barch=(arm64|x64)\b/)?.[1]
  console.log(`  • ${mensaje}${arquitectura ? ` (${arquitectura})` : ''}`)
}
if (errores > 0) console.log(`  ⨯ ${errores} error(es): el detalle está en los registros sellados.`)
console.log(`  (${omitidos} renglones más en el registro sellado)`)
