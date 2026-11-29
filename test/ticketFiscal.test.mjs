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
