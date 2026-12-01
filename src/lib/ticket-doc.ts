/**
 * Representación intermedia de un ticket: una lista de líneas con estilo.
 *
 * Desde este modelo se generan las tres salidas que necesita el POS:
 *   - bytes ESC/POS (USB, red, RawBT)
 *   - texto plano (compartir a apps de impresión)
 *   - imagen PNG (compartir por WhatsApp o a apps que imprimen imágenes)
 */

import { EscPosBuilder, rowText } from './escpos'
import QRCode from 'qrcode'
import { formatDate, formatTime, padOrder, reconcileOrderMoney, solesPrint } from './format'
import { publicWebHost } from './paths'
import { ticketPublicPhone } from './webSite'
import type { Order, PrinterConfig, Settings } from '../types'
import { PAY_LABEL, TYPE_LABEL } from '../types'

export type TicketKind = 'caja' | 'cocina' | 'cuenta'

type Align = 'left' | 'center' | 'right'
type Size = 'normal' | 'wide' | 'double'

type Style = { align: Align; bold: boolean; size: Size }

export type TicketLine =
  | ({ t: 'text'; text: string } & Partial<Style>)
  | ({ t: 'row'; left: string; right: string } & Partial<Style>)
  | { t: 'sep'; char?: string }
  | { t: 'feed'; n?: number }
  | { t: 'qr'; data: string }

export interface TicketDoc {
  title: string
  kind: TicketKind
  cols: number
  beep: boolean
  openDrawer: boolean
  lines: TicketLine[]
}

// ─── Construcción ───────────────────────────────────────────────────────────

function header(settings: Settings, full: boolean, ruc = settings.ruc): TicketLine[] {
  const lines: TicketLine[] = [
    { t: 'text', text: settings.name, align: 'center', bold: true, size: 'double' },
  ]
  const slogan = (settings.slogan || '').trim()
  if (full && slogan.length >= 4 && !/^api\s*ok$/i.test(slogan)) {
    lines.push({ t: 'text', text: slogan, align: 'center' })
  }
  lines.push({ t: 'text', text: settings.address, align: 'center' })
  if (full) {
    const rucDigits = (ruc || '').replace(/\D/g, '')
    if (rucDigits.length >= 8) {
      lines.push({ t: 'text', text: `RUC ${ruc}`, align: 'center' })
    }
  }
  const phone = ticketPublicPhone()
  if (phone) lines.push({ t: 'text', text: `Tel. ${phone}`, align: 'center' })
  lines.push({ t: 'text', text: publicWebHost(), align: 'center' })
  lines.push({ t: 'sep', char: '=' })
  return lines
}

function orderMeta(
  order: Order,
  opts: { phone?: boolean; address?: boolean; boldNumber?: boolean; caja?: boolean; fechaEmision?: string } = {},
): TicketLine[] {
  const printedAt = opts.fechaEmision || new Date().toISOString()
  const lines: TicketLine[] = [
    {
      t: 'text',
      text: `${opts.caja ? 'Pedido ' : ''}${padOrder(order.number)} · ${formatDate(printedAt)}`,
      align: 'center',
      bold: opts.boldNumber,
    },
    {
      t: 'text',
      text: `Hora ${formatTime(printedAt)}`,
      align: 'center',
      bold: true,
    },
  ]
  if (order.tableNumber) {
    lines.push({
      t: 'text',
      text: `MESA ${order.tableNumber}`,
      align: 'center',
      bold: true,
      size: 'double',
    })
  } else if (order.type === 'salon') {
    lines.push({ t: 'text', text: 'SALON', align: 'center', bold: true, size: 'double' })
  } else {
    lines.push({
      t: 'text',
      text: order.type === 'llevar' ? 'RECOJO' : 'DELIVERY',
      align: 'center',
      bold: true,
      size: 'double',
    })
  }
  lines.push({
    t: 'text',
    text: TYPE_LABEL[order.type],
    align: 'center',
    bold: !order.tableNumber,
  })
  lines.push({ t: 'text', text: `Cliente: ${order.customerName || '—'}`, bold: true })
  if (opts.phone && order.customerPhone && order.customerPhone !== '0') {
    lines.push({ t: 'text', text: `Cel: ${order.customerPhone}` })
  }
  if (opts.address && order.address) {
    lines.push({ t: 'text', text: order.address })
  }
  lines.push({ t: 'text', text: `Mozo: ${order.createdBy || '—'}`, bold: true })
  return lines
}

function totals(order: Order, settings: Settings, factura = order.docTipo === 'factura'): TicketLine[] {
  const lines: TicketLine[] = [{ t: 'sep' }]
  if (factura) {
    lines.push({ t: 'row', left: 'Op. gravadas', right: solesPrint(order.subtotal) })
    if (order.discount) {
      lines.push({ t: 'row', left: 'Descuento', right: `- ${solesPrint(order.discount)}` })
    }
    lines.push({
      t: 'row',
      left: `IGV ${(settings.igvRate * 100).toFixed(0)}% (incluido)`,
      right: solesPrint(order.igv),
    })
  } else if (order.discount) {
    lines.push({ t: 'row', left: 'Descuento', right: `- ${solesPrint(order.discount)}` })
  }
  lines.push({ t: 'row', left: 'TOTAL', right: solesPrint(order.total), bold: true, size: 'double' })
  return lines
}

export function comprobanteTicket(order: Order) {
  const comprobante = order.paid ? order.comprobante : undefined
  const boletaSolicitada = order.docTipo === 'boleta_dni' || order.docTipo === 'boleta_simple'
  const factura = comprobante ? comprobante.tipo === 'factura' : order.docTipo === 'factura'
  const titulo = comprobante
    ? (factura ? 'FACTURA DE VENTA ELECTRÓNICA' : 'BOLETA DE VENTA ELECTRÓNICA')
    : 'TICKET DE VENTA'
  const referencia = comprobante ? `${comprobante.serie}-${String(comprobante.numero).padStart(8, '0')}` : ''
  const estado = comprobante?.status === 'rechazada' ? 'Rechazada por SUNAT'
    : !comprobante && order.paid && factura ? 'Factura pendiente de emisión'
    : !comprobante && order.paid && boletaSolicitada ? 'Boleta pendiente de emisión' : ''
  const numero = comprobante ? comprobante.clienteDoc
    : factura || order.docTipo === 'boleta_dni' ? order.docNumero : undefined
  const documento = numero && numero !== '-' ? `${factura || numero.length === 11 ? 'RUC' : 'DNI'} ${numero}` : ''
  const nombre = comprobante ? comprobante.clienteNombre : factura || boletaSolicitada ? order.docNombre : undefined
  const direccion = comprobante?.representacion
    ? comprobante.representacion.clienteDireccion
    : factura || boletaSolicitada ? order.docAddress : undefined
  return { titulo, referencia, estado, documento, nombre, direccion, factura, comprobante }
}

function buildComprobante(order: Order, settings: Settings, cols: number): TicketDoc {
  const fiscal = comprobanteTicket(order)
  const data = fiscal.comprobante?.representacion
  const cliente = data?.cliente
  const document = cliente
    ? cliente.tipo === '-' ? '' : `${cliente.tipo === '6' ? 'RUC' : 'DNI'} ${cliente.documento}`
    : fiscal.documento
  const lines: TicketLine[] = [
    { t: 'text', text: settings.name, align: 'center', bold: true },
    ...(data ? [{ t: 'text' as const, text: data.razonSocial, align: 'center' as const, bold: true }] : []),
    { t: 'text', text: data?.direccionFiscal || settings.address, align: 'center' },
    { t: 'text', text: `RUC ${data?.ruc || fiscal.comprobante?.rucEmisor || settings.ruc}`, align: 'center' },
    { t: 'sep', char: '=' },
    { t: 'text', text: fiscal.titulo, align: 'center', bold: true },
    { t: 'text', text: fiscal.referencia, align: 'center', bold: true },
    { t: 'text', text: `Emisión ${formatDate(data?.fecha || fiscal.comprobante!.fechaEmision)} ${formatTime(data?.fecha || fiscal.comprobante!.fechaEmision)}`, align: 'center' },
    { t: 'text', text: 'Contado · Soles', align: 'center' },
  ]
  if (fiscal.estado) lines.push({ t: 'text', text: fiscal.estado, align: 'center', bold: true })
  if (!data) lines.push({ t: 'text', text: 'Datos fiscales incompletos. Consulte el PDF del comprobante.', align: 'center' })
  lines.push({ t: 'sep' })
  if (document) lines.push({ t: 'text', text: document })
  lines.push({ t: 'text', text: cliente?.nombre || fiscal.nombre || 'CLIENTES VARIOS', bold: true })
  if (fiscal.direccion) lines.push({ t: 'text', text: fiscal.direccion })
  lines.push({ t: 'sep' }, { t: 'text', text: 'Descripción', bold: true })
  lines.push({ t: 'row', left: 'Cant.', right: 'P. unit.     Importe', bold: true })
  const items = data?.lineas || order.items.map((item) => ({
    descripcion: item.name, cantidad: item.qty, precio: item.price, base: item.qty * item.price, igv: 0,
  }))
  for (const item of items) {
    lines.push({ t: 'text', text: item.descripcion })
    const precio = item.precio.toFixed(4).replace(/(\.\d{2}\d*?)0+$/, '$1')
    lines.push({ t: 'row', left: String(item.cantidad), right: `${precio}   ${solesPrint(item.base + item.igv)}` })
  }
  lines.push({ t: 'sep' })
  lines.push({ t: 'row', left: 'Op. gravadas', right: solesPrint(data?.base ?? order.subtotal) })
  lines.push({ t: 'row', left: `IGV (${data?.tasa ?? settings.igvRate * 100} %)`, right: solesPrint(data?.igv ?? order.igv) })
  lines.push({ t: 'row', left: 'TOTAL', right: solesPrint(data?.total ?? order.total), bold: true, size: 'double' })
  if (data?.totalLetras) lines.push({ t: 'text', text: data.totalLetras })
  if (data?.qr) lines.push({ t: 'feed' }, { t: 'qr', data: data.qr })
  lines.push({ t: 'text', text: 'Representación impresa del comprobante electrónico', align: 'center' })
  lines.push({ t: 'sep' })
  lines.push({ t: 'text', text: `Pedido ${padOrder(order.number)} · ${TYPE_LABEL[order.type]}` })
  if (order.tableNumber) lines.push({ t: 'text', text: `Mesa ${order.tableNumber}` })
  lines.push({ t: 'text', text: `Mozo: ${order.createdBy || '—'}` })
  lines.push({ t: 'text', text: `${PAY_LABEL[order.paymentMethod]} · PAGADO`, align: 'center' })
  lines.push({ t: 'text', text: 'Gracias por su visita', align: 'center' }, { t: 'feed', n: 2 })
  return { title: `${fiscal.titulo} ${fiscal.referencia}`, kind: 'caja', cols, beep: false, openDrawer: true, lines }
}

function buildCaja(order: Order, settings: Settings, cols: number): TicketDoc {
  const fiscal = comprobanteTicket(order)
  if (fiscal.comprobante) return buildComprobante(order, settings, cols)
  const datosCliente = [fiscal.documento, fiscal.nombre, fiscal.direccion].filter((dato): dato is string => Boolean(dato))
  const lines: TicketLine[] = [
    ...header(settings, true),
    { t: 'text', text: fiscal.titulo, align: 'center', bold: true },
  ]
  if (fiscal.referencia) lines.push({ t: 'text', text: fiscal.referencia, align: 'center', bold: true })
  if (fiscal.estado) lines.push({ t: 'text', text: fiscal.estado, align: 'center' })
  lines.push(...orderMeta(order, { phone: true, address: true, caja: true }), { t: 'sep' })
  if (datosCliente.length) {
    for (const dato of datosCliente) lines.push({ t: 'text', text: dato })
    lines.push({ t: 'sep' })
  }

  for (const item of order.items) {
    lines.push({ t: 'row', left: `${item.qty} ${item.name}`, right: solesPrint(item.qty * item.price) })
    if (item.notes) lines.push({ t: 'text', text: `   ** ${item.notes}` })
  }
  if (order.notes) lines.push({ t: 'text', text: `Nota: ${order.notes}` })

  lines.push(...totals(order, settings, fiscal.factura))
  lines.push({ t: 'feed', n: 1 })
  lines.push({
    t: 'text',
    text: `${PAY_LABEL[order.paymentMethod]} · ${order.paid ? 'PAGADO' : 'POR COBRAR'}`,
    align: 'center',
  })
  lines.push({ t: 'feed', n: 1 })
  lines.push({ t: 'text', text: 'Gracias por su visita', align: 'center' })
  lines.push({ t: 'text', text: '- - - - -', align: 'center' })
  lines.push({ t: 'feed', n: 1 })

  return {
    title: `Ticket ${padOrder(order.number)}`,
    kind: 'caja',
    cols,
    beep: false,
    openDrawer: true,
    lines,
  }
}

function buildCocina(order: Order, settings: Settings, cols: number): TicketDoc {
  const heading = order.notes?.includes('ADICIONAL') ? 'COMANDA ADICIONAL' : 'COMANDA COCINA'
  const lines: TicketLine[] = [
    { t: 'text', text: heading, align: 'center', bold: true, size: 'double' },
    { t: 'text', text: settings.name, align: 'center', bold: true },
    { t: 'text', text: `Tel. ${ticketPublicPhone()}`, align: 'center' },
    { t: 'text', text: publicWebHost(), align: 'center' },
    { t: 'sep', char: '=' },
    ...orderMeta(order, { boldNumber: true }),
    { t: 'sep' },
  ]

  for (const item of order.items) {
    lines.push({ t: 'text', text: `${item.qty} ${item.name}`, bold: true, size: 'wide' })
    if (item.notes) lines.push({ t: 'text', text: `   >> ${item.notes}` })
  }

  if (order.notes) {
    lines.push({ t: 'sep' })
    lines.push({ t: 'text', text: `NOTA: ${order.notes}`, bold: true })
  }

  lines.push({ t: 'sep' })
  lines.push({ t: 'text', text: 'Preparar con receta de la casa', align: 'center' })
  lines.push({ t: 'feed', n: 2 })

  return {
    title: `${heading} ${padOrder(order.number)}`,
    kind: 'cocina',
    cols,
    beep: true,
    openDrawer: false,
    lines,
  }
}

function buildCuenta(order: Order, settings: Settings, cols: number): TicketDoc {
  const lines: TicketLine[] = [
    ...header(settings, false),
    { t: 'text', text: 'PRE-CUENTA', align: 'center', bold: true },
    ...orderMeta(order),
    { t: 'sep' },
  ]

  for (const item of order.items) {
    lines.push({ t: 'row', left: `${item.qty} ${item.name}`, right: solesPrint(item.qty * item.price) })
  }

  lines.push(...totals(order, settings))
  lines.push({ t: 'feed', n: 1 })
  lines.push({ t: 'text', text: 'Acérquese a caja para pagar', align: 'center' })
  lines.push({ t: 'text', text: 'Gracias por su preferencia', align: 'center' })
  lines.push({ t: 'feed', n: 2 })

  return {
    title: `Pre-cuenta ${padOrder(order.number)}`,
    kind: 'cuenta',
    cols,
    beep: false,
    openDrawer: false,
    lines,
  }
}

export function buildTicketDoc(
  order: Order,
  settings: Settings,
  kind: TicketKind,
  cols = 48,
): TicketDoc {
  order = reconcileOrderMoney(order, settings.igvRate)
  if (kind === 'cocina') return buildCocina(order, settings, cols)
  if (kind === 'cuenta') return buildCuenta(order, settings, cols)
  return buildCaja(order, settings, cols)
}

export function testTicketDoc(label: string, cols: number): TicketDoc {
  return {
    title: 'Test de impresión',
    kind: 'caja',
    cols,
    beep: true,
    openDrawer: true,
    lines: [
      { t: 'text', text: 'TEST DE IMPRESION', align: 'center', bold: true, size: 'double' },
      { t: 'text', text: label, align: 'center' },
      { t: 'sep' },
      { t: 'text', text: 'Si ves este ticket, la' },
      { t: 'text', text: 'impresora está configurada' },
      { t: 'text', text: 'correctamente.' },
      { t: 'feed', n: 1 },
      { t: 'text', text: 'Chifa-Pollería Lopez', align: 'center' },
      { t: 'feed', n: 2 },
    ],
  }
}

// ─── Salida: ESC/POS ────────────────────────────────────────────────────────

/** Un carácter de doble ancho ocupa dos columnas, así que el ancho útil se parte. */
function widthFor(cols: number, size: Size) {
  return size === 'normal' ? cols : Math.floor(cols / 2)
}

function wrapText(text: string, width: number): string[] {
  return text.split('\n').flatMap((paragraph) => {
    const lines: string[] = []
    let rest = paragraph.trim()
    while (rest.length > width) {
      const space = rest.lastIndexOf(' ', width)
      const end = space > 0 ? space : width
      lines.push(rest.slice(0, end))
      rest = rest.slice(end).trimStart()
    }
    lines.push(rest)
    return lines
  })
}

function wrapRow(left: string, right: string, width: number): string[] {
  if (left.length + right.length < width) return [rowText(left, right, width)]
  const available = width - right.length - 1
  if (available < 1) return [...wrapText(left, width), ...wrapText(right, width)]
  const lines = wrapText(left, available)
  return [...lines.slice(0, -1), rowText(lines.at(-1) || '', right, width)]
}

export function ticketQrSvg(data: string): string {
  const matrix = QRCode.create(data, { errorCorrectionLevel: 'M' }).modules
  const side = matrix.size + 8
  const path: string[] = []
  for (let row = 0; row < matrix.size; row++) {
    for (let col = 0; col < matrix.size; col++) {
      if (matrix.get(row, col)) path.push(`M${col + 4} ${row + 4}h1v1h-1z`)
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${side} ${side}" width="160" height="160" role="img" aria-label="QR del comprobante" shape-rendering="crispEdges"><rect width="${side}" height="${side}" fill="white"/><path d="${path.join('')}" fill="black"/></svg>`
}

export function renderEscPos(doc: TicketDoc, config: PrinterConfig): Uint8Array {
  const p = new EscPosBuilder(doc.cols)
  if (doc.beep && config.beepOnPrint) p.beep()

  const cur: Style = { align: 'left', bold: false, size: 'normal' }
  const apply = (want: Partial<Style>) => {
    const align = want.align ?? 'left'
    const bold = want.bold ?? false
    const size = want.size ?? 'normal'
    if (align !== cur.align) {
      if (align === 'center') p.center()
      else if (align === 'right') p.right()
      else p.left()
      cur.align = align
    }
    if (bold !== cur.bold) {
      p.bold(bold)
      cur.bold = bold
    }
    if (size !== cur.size) {
      if (size === 'double') p.double(true)
      else if (size === 'wide') p.wide(true)
      else p.double(false)
      cur.size = size
    }
    return size
  }

  for (const l of doc.lines) {
    if (l.t === 'sep') {
      apply({})
      p.separator(l.char ?? '-')
    } else if (l.t === 'feed') {
      p.feed(l.n ?? 1)
    } else if (l.t === 'qr') {
      apply({ align: 'center' })
      p.qr(l.data, doc.cols <= 32 ? 4 : 5)
    } else if (l.t === 'text') {
      const size = apply(l)
      for (const text of wrapText(l.text, widthFor(doc.cols, size))) p.line(text)
    } else {
      const size = apply(l)
      for (const text of wrapRow(l.left, l.right, widthFor(doc.cols, size))) p.line(text)
    }
  }

  apply({})
  if (doc.openDrawer && config.openDrawer) p.openDrawer()
  if (config.autoCut) p.cut()
  return p.build()
}

// ─── Salida: texto plano ────────────────────────────────────────────────────

function padLine(text: string, align: Align, width: number) {
  const t = text.length > width ? text.slice(0, width) : text
  if (align === 'center') return ' '.repeat(Math.floor((width - t.length) / 2)) + t
  if (align === 'right') return ' '.repeat(width - t.length) + t
  return t
}

export function renderText(doc: TicketDoc): string {
  const out: string[] = []
  for (const l of doc.lines) {
    if (l.t === 'sep') out.push((l.char ?? '-').repeat(doc.cols))
    else if (l.t === 'feed') for (let i = 0; i < (l.n ?? 1); i++) out.push('')
    else if (l.t === 'qr') out.push('[QR del comprobante]', ...wrapText(l.data, doc.cols))
    else if (l.t === 'text') {
      const width = widthFor(doc.cols, l.size ?? 'normal')
      for (const text of wrapText(l.text, width)) out.push(padLine(text, l.align ?? 'left', width))
    } else {
      out.push(...wrapRow(l.left, l.right, widthFor(doc.cols, l.size ?? 'normal')))
    }
  }
  return out.join('\n')
}

// ─── Salida: imagen PNG ─────────────────────────────────────────────────────

const BASE_FONT = 24
const FONT_FAMILY = '"Courier New", ui-monospace, monospace'
const LINE_GAP = 1.35
const PADDING = 24

/** `wide` es doble ancho con altura normal; `double` es doble en ambos ejes. */
function metricsFor(size: Size) {
  if (size === 'double') return { px: BASE_FONT * 2, scaleX: 1, cw: 2 }
  if (size === 'wide') return { px: BASE_FONT, scaleX: 2, cw: 2 }
  return { px: BASE_FONT, scaleX: 1, cw: 1 }
}

export function renderCanvas(doc: TicketDoc): HTMLCanvasElement {
  const measure = document.createElement('canvas').getContext('2d')!
  measure.font = `${BASE_FONT}px ${FONT_FAMILY}`
  const charW = measure.measureText('0').width
  const sheet = doc.cols * charW
  const width = Math.ceil(sheet) + PADDING * 2

  type Drawn = { text: string; x: number; px: number; bold: boolean; scaleX: number; h: number; qr?: ReturnType<typeof QRCode.create>['modules'] }
  const drawn: Drawn[] = []

  for (const l of doc.lines) {
    if (l.t === 'qr') {
      const qr = QRCode.create(l.data, { errorCorrectionLevel: 'M' }).modules
      const unit = Math.max(1, Math.floor(Math.min(sheet, 320) / (qr.size + 8)))
      const h = (qr.size + 8) * unit
      drawn.push({ text: '', x: PADDING + (sheet - h) / 2, px: 0, bold: false, scaleX: 1, h, qr })
      continue
    }
    if (l.t === 'feed') {
      for (let i = 0; i < (l.n ?? 1); i++) {
        drawn.push({ text: '', x: 0, px: BASE_FONT, bold: false, scaleX: 1, h: BASE_FONT * LINE_GAP })
      }
      continue
    }

    const size: Size = l.t === 'sep' ? 'normal' : (l.size ?? 'normal')
    const bold = l.t === 'sep' ? false : (l.bold ?? false)
    const { px, scaleX, cw } = metricsFor(size)
    const usable = widthFor(doc.cols, size)

    let texts: string[]
    let align: Align = 'left'
    if (l.t === 'sep') {
      texts = [(l.char ?? '-').repeat(doc.cols)]
    } else if (l.t === 'text') {
      texts = wrapText(l.text, usable)
      align = l.align ?? 'left'
    } else {
      texts = wrapRow(l.left, l.right, usable)
    }

    for (const text of texts) {
      const w = text.length * cw * charW
      const x =
        align === 'center' ? PADDING + (sheet - w) / 2 : align === 'right' ? PADDING + sheet - w : PADDING
      drawn.push({ text, x, px, bold, scaleX, h: px * LINE_GAP })
    }
  }

  const height = Math.ceil(drawn.reduce((acc, d) => acc + d.h, 0)) + PADDING * 2

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = '#000000'
  ctx.textBaseline = 'top'

  let y = PADDING
  for (const d of drawn) {
    if (d.qr) {
      const unit = d.h / (d.qr.size + 8)
      for (let row = 0; row < d.qr.size; row++) {
        for (let col = 0; col < d.qr.size; col++) {
          if (d.qr.get(row, col)) ctx.fillRect(d.x + (col + 4) * unit, y + (row + 4) * unit, unit, unit)
        }
      }
    } else if (d.text) {
      ctx.save()
      ctx.translate(d.x, y + (d.h - d.px) / 2)
      ctx.scale(d.scaleX, 1)
      ctx.font = `${d.bold ? '700 ' : ''}${d.px}px ${FONT_FAMILY}`
      ctx.fillText(d.text, 0, 0)
      ctx.restore()
    }
    y += d.h
  }
  return canvas
}

export function renderPng(doc: TicketDoc): Promise<Blob> {
  return new Promise((resolve, reject) => {
    renderCanvas(doc).toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('No se pudo generar la imagen'))),
      'image/png',
    )
  })
}
