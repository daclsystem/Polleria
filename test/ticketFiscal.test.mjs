import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createServer } from 'vite'

let server, buildTicketDoc, renderText, renderEscPos, ticketHtml, DEFAULT_PRINTER
before(async () => {
  server = await createServer({
    configFile: false,
    appType: 'custom',
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  })
  ;({ buildTicketDoc, renderText, renderEscPos } = await server.ssrLoadModule('/src/lib/ticket-doc.ts'))
  ;({ ticketHtml } = await server.ssrLoadModule('/src/lib/print.ts'))
  ;({ DEFAULT_PRINTER } = await server.ssrLoadModule('/src/types.ts'))
})
after(async () => { await server?.close() })

const settings = { name: 'LOCAL FICTICIO', address: 'LIMA', ruc: '20100066603', igvRate: 0.18 }
const comprobante = {
  tipo: 'factura', serie: 'F003', numero: 27, status: 'pendiente',
  fechaEmision: '2026-11-28T17:00:00.000Z', rucEmisor: '20100066603',
  clienteDoc: '20600000005', clienteNombre: 'EMPRESA FICTICIA',
}
const representacion = {
  ruc: '20100066603', razonSocial: 'CORPORACION FICTICIA SOCIEDAD COMERCIAL DE RESPONSABILIDAD LIMITADA',
  direccionFiscal: 'AVENIDA FISCAL NUMERO 123, URBANIZACION DE PRUEBA, IMPERIAL, CAÑETE, LIMA',
  tipo: '01', serie: 'F003', numero: 27, fecha: '2026-11-28T12:00:00-05:00',
  cliente: { tipo: '6', documento: '20600000005', nombre: 'EMPRESA COMPRADORA CON NOMBRE COMPLETO PARA COMPROBANTE' },
  clienteDireccion: 'CALLE DEL CLIENTE 456, SAN VICENTE, CAÑETE',
  lineas: [{ descripcion: 'Pollo con papas y ensalada especial familiar con todos sus complementos', cantidad: 3, precio: 16.6666666667, base: 42.37, igv: 7.63 }],
  tasa: 18, base: 42.37, igv: 7.63, total: 50, totalLetras: 'SON CINCUENTA CON 00/100 SOLES',
  qr: '20100066603|01|F003|27|7.63|50.00|2026-11-28|6|20600000005|firma-ficticia=',
}
function order(overrides = {}) {
  return {
    id: 'pedido-ficticio', number: 9187, type: 'llevar', status: 'entregado',
    customerName: 'Cliente ficticio', createdBy: 'Cajero',
    items: [{ name: 'Pollo entero', qty: 1, price: 50 }],
    subtotal: 42.37, igv: 7.63, total: 50, discount: 0,
    paymentMethod: 'efectivo', paid: true, docTipo: 'factura',
    docNumero: '20600000005', docNombre: 'EMPRESA FICTICIA', comprobante,
    ...overrides,
  }
}

for (const cols of [32, 48]) {
  test(`la factura térmica de ${cols} columnas conserva el título y la numeración fiscal`, () => {
    const doc = buildTicketDoc(order(), settings, 'caja', cols)
    const text = renderText(doc)
    assert.match(text, /FACTURA DE VENTA ELECTRÓNICA/)
    assert.match(text, /F003-00000027/)
    assert.match(text, /Pedido #9187/)
    assert.match(text, /RUC 20600000005/)
    assert.match(text, /EMPRESA FICTICIA/)
    assert.match(text, /S\/ 50\.00/)
    const bytes = renderEscPos(doc, { ...DEFAULT_PRINTER, cols })
    assert.ok(Buffer.from(bytes).includes(Buffer.from('F003-00000027')))
  })
}

test('el ticket HTML muestra la misma factura electrónica y su correlativo', () => {
  const html = ticketHtml(order(), settings, 'caja')
  assert.match(html, /FACTURA DE VENTA ELECTRÓNICA/)
  assert.match(html, /F003-00000027/)
  assert.match(html, /RUC 20600000005/)
})

test('una factura sin emitir identifica el pendiente y no inventa numeración', () => {
  const pendiente = order({ comprobante: undefined })
  for (const output of [renderText(buildTicketDoc(pendiente, settings, 'caja')), ticketHtml(pendiente, settings, 'caja')]) {
    assert.match(output, /TICKET DE VENTA/)
    assert.match(output, /Factura pendiente de emisión/)
    assert.doesNotMatch(output, /FACTURA DE VENTA ELECTRÓNICA|F003-00000027/)
  }
})

test('la boleta conserva su título y su propia serie', () => {
  const boleta = order({ docTipo: 'boleta_dni', comprobante: { ...comprobante, tipo: 'boleta', serie: 'B003', clienteDoc: '98765432' } })
  const text = renderText(buildTicketDoc(boleta, settings, 'caja'))
  assert.match(text, /BOLETA DE VENTA ELECTRÓNICA/)
  assert.match(text, /B003-00000027/)
  assert.match(text, /DNI 98765432/)
  assert.doesNotMatch(text, /FACTURA DE VENTA ELECTRÓNICA/)
})

test('una precuenta no se presenta como factura emitida', () => {
  const text = renderText(buildTicketDoc(order(), settings, 'cuenta'))
  assert.match(text, /PRE-CUENTA/)
  assert.doesNotMatch(text, /FACTURA DE VENTA ELECTRÓNICA|F003-00000027/)
})

for (const tipo of ['boleta', 'factura']) {
  for (const cols of [32, 48]) {
    test(`${tipo} de ${cols} columnas imprime los datos emitidos aunque cambie el pedido`, () => {
      const factura = tipo === 'factura'
      const data = {
        ...representacion, tipo: factura ? '01' : '03', serie: factura ? 'F003' : 'B003',
        qr: representacion.qr.replace('|01|F003|', factura ? '|01|F003|' : '|03|B003|'),
      }
      const paid = order({
        // El comprobante debe conservar los montos, detalle y cliente originales.
        items: [{ name: 'PRODUCTO POSTERIOR', qty: 1, price: 99 }], total: 99, subtotal: 83.9, igv: 15.1,
        docTipo: factura ? 'factura' : 'boleta_dni', docNombre: 'CLIENTE POSTERIOR', docAddress: 'DIRECCION POSTERIOR',
        comprobante: { ...comprobante, tipo, serie: data.serie, representacion: data },
      })
      const modifiedSettings = { ...settings, address: 'DOMICILIO POSTERIOR', ruc: '20999999999', igvRate: 0.1 }
      const doc = buildTicketDoc(paid, modifiedSettings, 'caja', cols)
      const text = renderText(doc)
      const normalized = text.replace(/\s+/g, ' ')
      for (const value of [data.razonSocial, data.direccionFiscal, data.cliente.nombre, data.clienteDireccion, data.lineas[0].descripcion, data.totalLetras]) {
        assert.ok(normalized.includes(value), `Falta el dato completo: ${value}`)
      }
      assert.match(text, /Op\. gravadas\s+S\/ 42\.37/)
      assert.match(text, /IGV \(18 %\)\s+S\/ 7\.63/)
      assert.match(text, /S\/ 50\.00/)
      assert.match(text, /16\.6667/)
      assert.doesNotMatch(text, /POSTERIOR|S\/ 99\.00|20999999999/)
      assert.ok(doc.lines.some((line) => line.t === 'qr' && line.data === data.qr))
      assert.ok(text.split('\n').every((line) => line.length <= cols))

      const bytes = Buffer.from(renderEscPos(doc, { ...DEFAULT_PRINTER, cols }))
      const command = Buffer.from([0x1d, 0x28, 0x6b, data.qr.length + 3, 0, 49, 80, 48])
      const start = bytes.indexOf(command)
      assert.ok(start >= 0, 'Falta la orden para almacenar el QR en ESC/POS')
      assert.equal(bytes.subarray(start + command.length, start + command.length + data.qr.length).toString(), data.qr)
      assert.ok(bytes.includes(Buffer.from([0x1d, 0x28, 0x6b, 3, 0, 49, 81, 48])), 'Falta la orden para imprimir el QR')

      const html = ticketHtml(paid, modifiedSettings, 'caja', cols)
      for (const value of [data.razonSocial, data.direccionFiscal, data.cliente.nombre, data.clienteDireccion, data.totalLetras, 'Op. gravadas', 'IGV (18 %)']) assert.ok(html.includes(value), value)
      assert.match(html, /<svg[^>]+aria-label="QR del comprobante"/)
      assert.match(html, /Representación impresa del comprobante electrónico/)
      assert.ok(html.includes(`size: ${cols === 32 ? '58mm' : '80mm'} auto`))
      assert.doesNotMatch(html, /POSTERIOR|S\/ 99\.00|20999999999/)
    })
  }
}

test('la boleta sin identificación imprime CLIENTES VARIOS y mantiene el IGV', () => {
  const data = { ...representacion, clienteDireccion: undefined, tipo: '03', serie: 'B003', cliente: { tipo: '-', documento: '-', nombre: 'CLIENTES VARIOS' } }
  const paid = order({ docTipo: 'boleta_simple', docAddress: 'DIRECCION POSTERIOR', comprobante: { ...comprobante, tipo: 'boleta', serie: 'B003', representacion: data } })
  const text = renderText(buildTicketDoc(paid, settings, 'caja'))
  assert.match(text, /CLIENTES VARIOS/)
  assert.match(text, /IGV \(18 %\)/)
  assert.doesNotMatch(text, /RUC 20600000005|DNI -|DIRECCION POSTERIOR/)
})
