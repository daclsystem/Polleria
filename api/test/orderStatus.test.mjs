import assert from 'node:assert/strict'
import test from 'node:test'
import { sql } from '../dist/db.js'
import { ordersRouter } from '../dist/routes/orders.js'

const ORDER_ID = '452b5e9e-441d-45ba-b946-26c4c3ef02d7'
const ITEM_ID = '452b5e9e-441d-45ba-b946-26c4c3ef02d8'
const PRODUCT_ID = '452b5e9e-441d-45ba-b946-26c4c3ef02d9'

function routeHandler(method, path) {
  const route = ordersRouter.stack.find((layer) => layer.route?.path === path && layer.route.methods[method])?.route
  assert.ok(route, `Ruta ${method} ${path} no encontrada`)
  return route.stack.at(-1).handle
}

function fixture(t, { status = 'nuevo', paid = false, waves = ['pendiente'] } = {}) {
  const order = { Id: ORDER_ID, Number: 8611, Type: 'llevar', Status: status, Paid: paid, Discount: 0, Total: 20 }
  const items = waves.map((wave, index) => ({
    Id: index === 0 ? ITEM_ID : `452b5e9e-441d-45ba-b946-${index.toString().padStart(12, '0')}`,
    OrderId: ORDER_ID, ProductId: PRODUCT_ID, Name: 'Pollo ficticio', Qty: 1, Price: 20,
    KitchenStatus: wave, StockDeducted: false, SortOrder: index,
  }))
  const queries = []
  const hooks = {}
  const empty = () => ({ recordset: [] })
  t.mock.method(sql.ConnectionPool.prototype, 'connect', async () => ({ connected: true, request: () => new sql.Request() }))
  for (const method of ['begin', 'commit', 'rollback']) t.mock.method(sql.Transaction.prototype, method, async () => {})
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Esta prueba no debe realizar solicitudes de red'))
  t.mock.method(sql.Request.prototype, 'query', async function (query) {
    queries.push(query)
    const value = (key) => this.parameters[key]?.value
    if (query.includes('SELECT * FROM dbo.Orders')) {
      hooks.beforeOrderRead?.(query)
      return { recordset: [structuredClone(order)] }
    }
    if (query.includes('SELECT * FROM dbo.OrderItems')) return { recordset: structuredClone(items) }
    if (query.includes('SELECT * FROM dbo.OrderPayments')) return empty()
    if (query.includes('SELECT KitchenStatus FROM dbo.OrderItems')) {
      return { recordset: items.filter((item) => item.KitchenStatus != null).map(({ KitchenStatus }) => ({ KitchenStatus })) }
    }
    if (query.includes('UPDATE dbo.OrderItems') && query.includes('SET KitchenStatus')) {
      const next = query.includes("N'en_cocina'") ? 'en_cocina' : 'listo'
      for (const item of items) {
        if (value('from') ? item.KitchenStatus === value('from') : item.KitchenStatus != null) item.KitchenStatus = next
      }
      return empty()
    }
    if (query.includes('UPDATE dbo.Orders SET Status')) {
      order.Status = value('status')
      return empty()
    }
    if (query.includes('FROM dbo.Products') && query.includes('SELECT TOP 1 1 AS ok')) return { recordset: [{ ok: 1 }] }
    if (query.includes('FROM dbo.Products') && query.includes('AS SendToKitchen')) return { recordset: [{ SendToKitchen: 1 }] }
    if (query.includes('SELECT ISNULL(MAX(SortOrder)')) return { recordset: [{ m: items.length - 1 }] }
    if (query.includes('INSERT INTO dbo.OrderItems')) {
      items.push({
        Id: value('id'), OrderId: value('orderId'), ProductId: value('productId'), Name: value('name'),
        Qty: value('qty'), Price: value('price'), Notes: value('notes'), SortOrder: value('sort'),
        KitchenStatus: value('kitchenStatus'), StockDeducted: false,
      })
      return empty()
    }
    if (query.includes('SELECT TOP 1 IgvRate')) return { recordset: [{ IgvRate: 0.18 }] }
    if (query.includes('AS Gross')) return { recordset: [{ Gross: items.reduce((sum, item) => sum + item.Qty * item.Price, 0) }] }
    if (query.includes('UPDATE dbo.Orders') && query.includes('SET Discount=@discount')) {
      order.Total = value('total')
      return empty()
    }
    if (query.includes("COL_LENGTH('dbo.OrderItems', 'StockDeducted')")) return empty()
    if (query.includes("OBJECT_ID(N'dbo.ProductRecipes'")) return { recordset: [{ ok: 0 }] }
    if (query.includes('FROM dbo.Inventory ORDER BY Name')) return empty()
    assert.fail('Consulta SQL inesperada: ' + query)
  })
  async function invoke(body, method = 'patch', path = '/:id/status') {
    const response = { statusCode: 200, body: undefined }
    const res = {
      status(code) { response.statusCode = code; return res },
      json(value) { response.body = value; return res },
    }
    await routeHandler(method, path)({ params: { id: ORDER_ID }, body, user: { id: ITEM_ID, role: 'admin' } }, res)
    return response
  }
  return { order, items, queries, hooks, invoke }
}

for (const terminal of ['entregado', 'cancelado', 'eliminado']) {
  for (const active of ['nuevo', 'en_cocina', 'listo']) {
    test(`una petición tardía ${terminal} → ${active} se rechaza sin modificar cocina, cabecera ni stock`, async (t) => {
      const f = fixture(t, { status: terminal, paid: terminal === 'entregado', waves: ['pendiente', 'listo'] })
      const before = structuredClone({ order: f.order, items: f.items })
      const response = await f.invoke({ status: active, kitchenFrom: active === 'listo' ? 'en_cocina' : 'pendiente' })
      assert.equal(response.statusCode, 409)
      assert.match(response.body.error, new RegExp(`ya está ${terminal}`))
      assert.deepEqual({ order: f.order, items: f.items }, before)
      assert.equal(f.queries.length, 3)
      assert.equal(f.queries.some((query) => /\b(UPDATE|INSERT|DELETE|ALTER)\b/.test(query)), false)
      assert.equal(sql.Transaction.prototype.commit.mock.callCount(), 0)
      assert.equal(sql.Transaction.prototype.rollback.mock.callCount(), 1)
    })
  }
  test(`repetir ${terminal} es idempotente y devuelve la cabecera sin tocar stock ni cocina`, async (t) => {
    const f = fixture(t, { status: terminal })
    const response = await f.invoke({ status: terminal })
    assert.equal(response.statusCode, 200)
    assert.equal(response.body.order.Status, terminal)
    assert.equal(f.queries.length, 3)
    assert.equal(f.queries.some((query) => /\b(UPDATE|INSERT|DELETE|ALTER)\b/.test(query)), false)
    assert.equal(sql.Transaction.prototype.commit.mock.callCount(), 0)
  })
}

test('una entrega confirmada mientras viajaba la petición de cocina prevalece al leer bajo bloqueo', async (t) => {
  const f = fixture(t, { status: 'en_cocina', waves: ['en_cocina'] })
  f.hooks.beforeOrderRead = (query) => {
    assert.match(query, /WITH \(UPDLOCK, HOLDLOCK\)/)
    f.order.Status = 'entregado'
  }
  const response = await f.invoke({ status: 'listo', kitchenFrom: 'en_cocina' })
  assert.equal(response.statusCode, 409)
  assert.equal(f.order.Status, 'entregado')
  assert.equal(f.items[0].KitchenStatus, 'en_cocina')
  assert.equal(f.queries.some((query) => /\bUPDATE\b/.test(query)), false)
})

for (const paid of [false, true]) {
  test(`un pedido listo ${paid ? 'pagado' : 'sin pagar'} puede entregarse explícitamente`, async (t) => {
    const f = fixture(t, { status: 'listo', paid, waves: ['listo'] })
    const response = await f.invoke({ status: 'entregado' })
    assert.equal(response.statusCode, 200)
    assert.equal(f.order.Status, 'entregado')
    assert.equal(f.order.Paid, paid)
    assert.equal(response.body.order.Status, 'entregado')
    assert.equal(sql.Transaction.prototype.commit.mock.callCount(), 1)
  })
}

test('un prepago nuevo sigue permitiendo empezar cocina y conserva el pago sin marcar entregado', async (t) => {
  const f = fixture(t, { status: 'nuevo', paid: true })
  const response = await f.invoke({ status: 'en_cocina', kitchenFrom: 'pendiente' })
  assert.equal(response.statusCode, 200)
  assert.equal(f.order.Status, 'en_cocina')
  assert.equal(f.order.Paid, true)
  assert.equal(f.items[0].KitchenStatus, 'en_cocina')
})

test('terminar una ronda conserva los adicionales pendientes y permite cocinar la siguiente ronda', async (t) => {
  const f = fixture(t, { status: 'en_cocina', waves: ['en_cocina', 'pendiente'] })
  const ready = await f.invoke({ status: 'listo', kitchenFrom: 'en_cocina' })
  assert.equal(ready.statusCode, 200)
  assert.equal(f.order.Status, 'nuevo')
  assert.deepEqual(f.items.map((item) => item.KitchenStatus), ['listo', 'pendiente'])
  const next = await f.invoke({ status: 'en_cocina', kitchenFrom: 'pendiente' })
  assert.equal(next.statusCode, 200)
  assert.equal(f.order.Status, 'en_cocina')
  assert.deepEqual(f.items.map((item) => item.KitchenStatus), ['listo', 'en_cocina'])
})

test('los adicionales legítimos reactivan un entregado impago por /items antes de avanzar cocina', async (t) => {
  const f = fixture(t, { status: 'entregado', waves: ['listo'] })
  const addition = await f.invoke({
    items: [{ productId: PRODUCT_ID, name: 'Adicional ficticio', qty: 1, price: 10 }],
  }, 'post', '/:id/items')
  assert.equal(addition.statusCode, 200)
  assert.equal(f.order.Status, 'nuevo')
  assert.deepEqual(f.items.map((item) => item.KitchenStatus), ['listo', 'pendiente'])
  const cooking = await f.invoke({ status: 'en_cocina', kitchenFrom: 'pendiente' })
  assert.equal(cooking.statusCode, 200)
  assert.equal(f.order.Status, 'en_cocina')
  assert.deepEqual(f.items.map((item) => item.KitchenStatus), ['listo', 'en_cocina'])
})
