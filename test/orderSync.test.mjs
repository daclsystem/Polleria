import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyServerOrderUpdate,
  confirmServerOrder,
  isOrderClosed,
  mergeOrderSnapshots,
  normalizeOrderId,
  normalizeOrderStatus,
  normalizeServerOrderUpdate,
} from '../src/lib/orderSync.ts'

const ORDER_ID = '452B5E9E-441D-45BA-B946-26C4C3EF02D7'
const ID = ORDER_ID.toLowerCase()
const EARLIER = '2026-11-26T20:00:00.000Z'
const CONFIRMED = '2026-11-26T20:01:00.000Z'
const LATER = '2026-11-26T20:02:00.000Z'

function item(overrides = {}) {
  return { id: 'item-1', productId: 'pollo', name: 'Pollo a la brasa', qty: 1, price: 20, kitchenStatus: 'pendiente', ...overrides }
}

function order(overrides = {}) {
  return {
    id: ID, number: 17, type: 'salon', status: 'nuevo', customerName: 'Mesa 3',
    items: [item()], discount: 0, subtotal: 16.95, igv: 3.05, total: 20,
    paymentMethod: 'efectivo', paid: false, paidAmount: 0,
    createdAt: EARLIER, updatedAt: EARLIER, createdBy: 'Cajero', source: 'pos',
    ...overrides,
  }
}

function serverUpdate(payload) {
  const update = normalizeServerOrderUpdate(payload)
  assert.ok(update, 'El evento del servidor debe convertirse en una actualización válida')
  return update
}

function deliveredConfirmation(revision = 5) {
  return confirmServerOrder(undefined, serverUpdate({
    Id: ORDER_ID, Status: 'entregado', UpdatedAt: CONFIRMED,
  }), revision, [item()])
}

test('normaliza GUID y estados de SQL sin convertir estados desconocidos en activos', () => {
  assert.equal(normalizeOrderId(` ${ORDER_ID} `), ID)
  for (const status of ['nuevo', 'en_cocina', 'listo', 'entregado', 'cancelado', 'eliminado']) {
    assert.equal(normalizeOrderStatus(` ${status.toUpperCase()} `), status)
  }
  assert.equal(normalizeOrderStatus(' CANCELADA '), 'cancelado')
  assert.equal(normalizeOrderStatus(' ELIMINADA '), 'eliminado')
  assert.equal(normalizeOrderStatus(' ANULADO '), 'cancelado')
  assert.equal(normalizeOrderStatus('estado-desconocido'), undefined)
  assert.equal(normalizeOrderStatus(null), undefined)
  for (const status of ['ENTREGADO', ' cancelada ', 'eliminada', 'ANULADO']) {
    assert.equal(isOrderClosed(status), true)
  }
  for (const status of ['nuevo', 'en_cocina', 'listo']) assert.equal(isOrderClosed(status), false)
})

test('convierte evento e ítems PascalCase en campos del pedido local', () => {
  const update = serverUpdate({
    Id: ` ${ORDER_ID} `, Status: ' EN_COCINA ', Paid: true, PaidAmount: 20, UpdatedAt: CONFIRMED,
    Items: [{ Id: 'ITEM-1', ProductId: 'POLLO', Name: 'Pollo a la brasa', Qty: 2, Price: 10, KitchenStatus: 'LISTO' }],
  })
  assert.equal(update.id, ID)
  assert.equal(update.status, 'en_cocina')
  assert.equal(update.paid, true)
  assert.equal(update.paidAmount, 20)
  assert.equal(update.updatedAt, CONFIRMED)
  assert.equal(update.items.length, 1)
  assert.equal(update.items[0].id, 'ITEM-1')
  assert.equal(update.items[0].productId, 'POLLO')
  assert.equal(update.items[0].name, 'Pollo a la brasa')
  assert.equal(update.items[0].qty, 2)
  assert.equal(update.items[0].price, 10)
  assert.equal(update.items[0].kitchenStatus, 'listo')
  assert.equal(normalizeServerOrderUpdate(null), null)
  assert.equal(normalizeServerOrderUpdate({ Status: 'entregado' }), null)
})

test('la entrega del servidor cierra inmediatamente aunque el reloj optimista del cliente esté adelantado', () => {
  const current = order({ updatedAt: '2040-01-01T00:00:00.000Z' })
  const untouched = order({ id: 'otro-pedido', number: 18 })
  const result = applyServerOrderUpdate([current, untouched], serverUpdate({
    Id: ORDER_ID, Status: 'entregado', UpdatedAt: CONFIRMED,
  }))
  assert.equal(result.length, 2)
  assert.equal(result[0].status, 'entregado')
  assert.equal(isOrderClosed(result[0].status), true)
  assert.equal(result[1], untouched)
  assert.equal(current.status, 'nuevo', 'No debe mutar el estado anterior de React')
})

test('la aplicación de eventos conserva los IDs originales usados por mesas, ítems y productos', () => {
  const mesa = { CurrentOrderId: ORDER_ID }
  const previous = order({ id: ORDER_ID, items: [item({ id: 'ITEM-1', productId: 'POLLO' })] })
  const [merged] = applyServerOrderUpdate([previous], serverUpdate({
    id: ID, status: 'entregado', updatedAt: CONFIRMED,
    items: [
      { id: 'item-1', productId: 'pollo', name: 'Pollo a la brasa', qty: 1, price: 20, kitchenStatus: 'listo' },
      { Id: 'ITEM-2', ProductId: 'GASEOSA', Name: 'Gaseosa', Qty: 1, Price: 5, KitchenStatus: 'pendiente' },
    ],
  }))
  assert.equal(merged.id, mesa.CurrentOrderId)
  assert.equal(merged.items[0].id, 'ITEM-1')
  assert.equal(merged.items[0].productId, 'POLLO')
  assert.equal(merged.items[0].kitchenStatus, 'listo')
  assert.equal(merged.items[1].id, 'ITEM-2')
  assert.equal(merged.items[1].productId, 'GASEOSA')
  const [snapshot] = mergeOrderSnapshots([previous], new Map([[ID, deliveredConfirmation()]]), 4)
  assert.equal(snapshot.id, mesa.CurrentOrderId)
})

for (const updatedAt of [EARLIER, CONFIRMED]) {
  test(`un bootstrap activo con hora ${updatedAt === EARLIER ? 'anterior' : 'del mismo segundo'} no pisa una entrega confirmada`, () => {
    const confirmations = new Map([[ID, deliveredConfirmation()]])
    for (const startedRevision of [4, 5]) {
      const stale = order({ id: ORDER_ID, status: 'nuevo', updatedAt })
      const [merged] = mergeOrderSnapshots([stale], confirmations, startedRevision)
      assert.equal(merged.status, 'entregado')
      assert.equal(isOrderClosed(merged.status), true)
    }
  })
}

test('un pedido nuevo prepagado permanece activo y conserva su pago confirmado', () => {
  const update = serverUpdate({ Id: ORDER_ID, Status: 'nuevo', Paid: true, PaidAmount: 20, UpdatedAt: CONFIRMED })
  const [merged] = applyServerOrderUpdate([order()], update)
  assert.equal(merged.status, 'nuevo')
  assert.equal(merged.paid, true)
  assert.equal(merged.paidAmount, 20)
  assert.equal(isOrderClosed(merged.status), false)
})

for (const updatedAt of [LATER, CONFIRMED]) {
  test(`un ítem nuevo permite una reapertura legítima con hora ${updatedAt === LATER ? 'posterior' : 'del mismo segundo'}`, () => {
    const reopened = order({
      id: ORDER_ID, status: 'nuevo', updatedAt,
      items: [item(), item({ id: 'item-2', name: 'Porción adicional' })],
    })
    const [merged] = mergeOrderSnapshots([reopened], new Map([[ID, deliveredConfirmation()]]), 5)
    assert.equal(merged.status, 'nuevo')
    assert.equal(merged.items.length, 2)
    assert.equal(isOrderClosed(merged.status), false)
  })
}

test('un snapshot de servidor más nuevo manda aunque la confirmación haya llegado durante su lectura', () => {
  const [merged] = mergeOrderSnapshots([
    order({ status: 'nuevo', updatedAt: LATER }),
  ], new Map([[ID, deliveredConfirmation(5)]]), 4)
  assert.equal(merged.status, 'nuevo')
  assert.equal(merged.updatedAt, LATER)
})

test('un snapshot sin fecha no resucita un pedido cerrado durante la lectura', () => {
  const [merged] = mergeOrderSnapshots([
    order({ status: 'nuevo', updatedAt: undefined }),
  ], new Map([[ID, deliveredConfirmation(5)]]), 4)
  assert.equal(merged.status, 'entregado')
})

test('el casing diferente de un ítem existente no se interpreta como un adicional que reabre el pedido', () => {
  const [merged] = mergeOrderSnapshots([
    order({ status: 'nuevo', updatedAt: CONFIRMED, items: [item({ id: 'ITEM-1' })] }),
  ], new Map([[ID, deliveredConfirmation()]]), 5)
  assert.equal(merged.status, 'entregado')
})

test('una confirmación atrasada no revierte otra confirmación con fecha de servidor más nueva', () => {
  const previous = confirmServerOrder(undefined, serverUpdate({
    Id: ORDER_ID, Status: 'entregado', UpdatedAt: LATER,
  }), 5, [item()])
  const confirmed = confirmServerOrder(previous, serverUpdate({
    id: ID, status: 'nuevo', updatedAt: EARLIER,
  }), 6, [item()])
  assert.equal(confirmed.update.status, 'entregado')
  assert.equal(confirmed.update.updatedAt, LATER)
})

test('registrar un snapshot reabierto impide que una entrega atrasada vuelva a cerrarlo', () => {
  const delivered = deliveredConfirmation(5)
  const reopened = order({
    status: 'nuevo', updatedAt: LATER,
    items: [item(), item({ id: 'ITEM-2', name: 'Porción adicional' })],
  })
  const [acceptedSnapshot] = mergeOrderSnapshots([reopened], new Map([[ID, delivered]]), 5)
  const baseline = confirmServerOrder(delivered, serverUpdate(acceptedSnapshot), 6, acceptedSnapshot.items)
  const delayed = confirmServerOrder(baseline, serverUpdate({
    Id: ORDER_ID, Status: 'entregado', UpdatedAt: CONFIRMED,
  }), 7, acceptedSnapshot.items)
  const [merged] = applyServerOrderUpdate([acceptedSnapshot], delayed.update)
  assert.equal(merged.status, 'nuevo')
  assert.equal(merged.updatedAt, LATER)
  assert.equal(merged.items.length, 2)
  assert.equal(isOrderClosed(merged.status), false)
})

test('un evento y un snapshot del mismo segundo no retiran un pago confirmado sin adicionales', () => {
  const previous = confirmServerOrder(undefined, serverUpdate({
    Id: ORDER_ID, Status: 'nuevo', Paid: true, PaidAmount: 20, UpdatedAt: CONFIRMED,
  }), 5, [item()])
  const stale = serverUpdate({ Id: ORDER_ID, Paid: false, PaidAmount: 0, UpdatedAt: CONFIRMED })
  const confirmed = confirmServerOrder(previous, stale, 6, [item()])
  assert.equal(confirmed.update.paid, true)
  assert.equal(confirmed.update.paidAmount, 20)
  const [merged] = mergeOrderSnapshots([
    order({ status: 'nuevo', paid: false, paidAmount: 0, updatedAt: CONFIRMED }),
  ], new Map([[ID, previous]]), 5)
  assert.equal(merged.paid, true)
  assert.equal(merged.paidAmount, 20)
  assert.equal(merged.status, 'nuevo')
})

test('el evento aplica los importes numéricos del servidor junto a los ítems', () => {
  const update = serverUpdate({
    Id: ORDER_ID, Status: 'nuevo', UpdatedAt: LATER,
    Total: '30.00', Subtotal: '25.42', Igv: '4.58', PaidAmount: '30.00',
    Items: [
      { Id: 'ITEM-1', ProductId: 'POLLO', Name: 'Pollo a la brasa', Qty: '1', Price: '20.00', KitchenStatus: 'listo' },
      { Id: 'ITEM-2', ProductId: 'GASEOSA', Name: 'Gaseosa', Qty: '1', Price: '10.00', KitchenStatus: 'pendiente' },
    ],
  })
  const [merged] = applyServerOrderUpdate([order()], update)
  assert.equal(merged.total, 30)
  assert.equal(merged.subtotal, 25.42)
  assert.equal(merged.igv, 4.58)
  assert.equal(merged.paidAmount, 30)
  assert.equal(merged.items.length, 2)
  assert.equal(merged.items[0].kitchenStatus, 'listo')
  assert.equal(merged.items[1].qty, 1)
  assert.equal(merged.items[1].price, 10)
})

test('el evento de pago actualiza monto sin perder el estado cuando no incluye Status', () => {
  const update = serverUpdate({ Id: ORDER_ID, Paid: true, PaidAmount: 20, UpdatedAt: CONFIRMED })
  const [merged] = applyServerOrderUpdate([order({ status: 'en_cocina' })], update)
  assert.equal(merged.status, 'en_cocina')
  assert.equal(merged.paid, true)
  assert.equal(merged.paidAmount, 20)
})

test('un pedido entregado está cerrado aunque conserve ítems pendientes en el snapshot', () => {
  const [merged] = mergeOrderSnapshots([
    order({ status: 'nuevo', items: [item({ kitchenStatus: 'pendiente' })] }),
  ], new Map([[ID, deliveredConfirmation()]]), 4)
  assert.equal(merged.items[0].kitchenStatus, 'pendiente')
  assert.equal(merged.status, 'entregado')
  assert.equal(isOrderClosed(merged.status), true)
})
