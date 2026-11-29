import type { Order, OrderItem, OrderStatus } from '../types'

export const normalizeOrderId = (id: string) => id.trim().toLowerCase()

export function normalizeOrderStatus(value: unknown): OrderStatus | undefined {
  const status = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (status === 'cancelada' || status === 'anulado' || status === 'anulada') return 'cancelado'
  if (status === 'eliminada') return 'eliminado'
  return ['nuevo', 'en_cocina', 'listo', 'entregado', 'cancelado', 'eliminado'].includes(status)
    ? status as OrderStatus : undefined
}

export function isOrderClosed(status: unknown) {
  return ['entregado', 'cancelado', 'eliminado'].includes(normalizeOrderStatus(status) || '')
}

type ServerItemUpdate = Partial<OrderItem> & { id: string }
export type ServerOrderUpdate = Pick<Order, 'id'> & Partial<Pick<Order, 'status' | 'paid' | 'paidAmount' | 'updatedAt' | 'subtotal' | 'igv' | 'total'>> & {
  items?: ServerItemUpdate[]
}
export type ConfirmedOrder = { update: ServerOrderUpdate; revision: number; itemIds: string[] }

const field = (value: Record<string, unknown>, name: string) => value[name] ?? value[name[0].toUpperCase() + name.slice(1)]
const timestamp = (value?: string) => value ? Date.parse(value) : NaN

export function normalizeServerOrderUpdate(payload: unknown): ServerOrderUpdate | null {
  if (!payload || typeof payload !== 'object') return null
  const raw = payload as Record<string, unknown>
  const id = field(raw, 'id')
  if (typeof id !== 'string' || !id.trim()) return null
  const update: ServerOrderUpdate = { id: normalizeOrderId(id) }
  const status = normalizeOrderStatus(field(raw, 'status'))
  if (status) update.status = status
  const paid = field(raw, 'paid')
  if (paid === true || paid === 1 || paid === '1') update.paid = true
  else if (paid === false || paid === 0 || paid === '0') update.paid = false
  for (const key of ['paidAmount', 'subtotal', 'igv', 'total'] as const) {
    const number = field(raw, key)
    if (number != null && Number.isFinite(Number(number))) update[key] = Number(number)
  }
  const updatedAt = field(raw, 'updatedAt')
  if ((typeof updatedAt === 'string' || updatedAt instanceof Date) && Number.isFinite(new Date(updatedAt).getTime())) {
    update.updatedAt = new Date(updatedAt).toISOString()
  }
  const items = field(raw, 'items')
  if (Array.isArray(items)) update.items = items.flatMap((value) => {
    if (!value || typeof value !== 'object') return []
    const item = value as Record<string, unknown>
    const itemId = field(item, 'id')
    if (typeof itemId !== 'string' || !itemId.trim()) return []
    const normalized: ServerItemUpdate = { id: itemId.trim() }
    for (const key of ['productId', 'name', 'notes'] as const) {
      const text = field(item, key)
      if (typeof text === 'string') normalized[key] = key === 'productId' ? text.trim() : text
    }
    for (const key of ['qty', 'price'] as const) {
      const number = field(item, key)
      if (number != null && Number.isFinite(Number(number))) normalized[key] = Number(number)
    }
    const wave = field(item, 'kitchenStatus')
    const kitchenStatus = typeof wave === 'string' ? wave.trim().toLowerCase() : wave
    if (kitchenStatus === null || kitchenStatus === 'pendiente' || kitchenStatus === 'en_cocina' || kitchenStatus === 'listo') normalized.kitchenStatus = kitchenStatus
    const stock = field(item, 'stockDeducted')
    if (typeof stock === 'boolean' || stock === 0 || stock === 1) normalized.stockDeducted = Boolean(stock)
    return [normalized]
  })
  return update
}

function hasNewItems(items: Array<{ id?: string }> | undefined, knownIds: string[]) {
  if (!items || !knownIds.length) return false
  const known = new Set(knownIds)
  return items.some((item) => item.id && !known.has(normalizeOrderId(item.id)))
}

/** Solo compara versiones confirmadas por el servidor, nunca el reloj optimista del navegador. */
export function confirmServerOrder(previous: ConfirmedOrder | undefined, update: ServerOrderUpdate, revision: number, knownItems: Array<{ id?: string }>): ConfirmedOrder {
  const before = timestamp(previous?.update.updatedAt)
  const incoming = timestamp(update.updatedAt)
  const additional = hasNewItems(update.items, previous?.itemIds || [])
  const regresses = (isOrderClosed(previous?.update.status) && update.status && !isOrderClosed(update.status)) ||
    (previous?.update.paid === true && update.paid === false)
  if (previous && Number.isFinite(before) && Number.isFinite(incoming) &&
      (incoming < before || (incoming === before && regresses && !additional))) return previous
  const confirmed = { ...previous?.update, ...update }
  const itemIds = [...new Set([...(previous?.itemIds || []), ...knownItems.flatMap((item) => item.id ? [normalizeOrderId(item.id)] : []), ...(update.items || []).map((item) => normalizeOrderId(item.id))])]
  return { update: confirmed, revision, itemIds: itemIds.length ? itemIds : previous?.itemIds || [] }
}

export function applyServerOrderUpdate(orders: Order[], update: ServerOrderUpdate): Order[] {
  return orders.map((order) => {
    if (normalizeOrderId(order.id) !== normalizeOrderId(update.id)) return order
    const { items: changes, ...fields } = update
    if (!changes) return { ...order, ...fields, id: order.id }
    const byId = new Map(changes.map((item) => [normalizeOrderId(item.id), item]))
    const knownIds = new Set(order.items.flatMap((item) => item.id ? [normalizeOrderId(item.id)] : []))
    const items = order.items.map((item) => item.id ? { ...item, ...byId.get(normalizeOrderId(item.id)), id: item.id, productId: item.productId } : item)
    for (const item of changes) {
      if (!knownIds.has(normalizeOrderId(item.id)) && typeof item.productId === 'string' && typeof item.name === 'string' &&
          typeof item.qty === 'number' && typeof item.price === 'number') items.push(item as OrderItem)
    }
    return { ...order, ...fields, id: order.id, items }
  })
}

/** Evita que una lectura anterior resucite pedidos entregados; permite adicionales posteriores. */
export function mergeOrderSnapshots(apiOrders: Order[], confirmations: ReadonlyMap<string, ConfirmedOrder>, startedRevision: number): Order[] {
  return apiOrders.map((raw) => {
    const order = { ...raw, status: normalizeOrderStatus(raw.status) || raw.status }
    const confirmed = confirmations.get(normalizeOrderId(order.id))
    if (!confirmed) return order
    const before = timestamp(confirmed.update.updatedAt)
    const incoming = timestamp(order.updatedAt)
    const additional = hasNewItems(order.items, confirmed.itemIds)
    const sameTimeRegression = incoming === before && !additional &&
      ((isOrderClosed(confirmed.update.status) && !isOrderClosed(order.status)) || (confirmed.update.paid === true && !order.paid))
    const older = Number.isFinite(before) && Number.isFinite(incoming) && (incoming < before || sameTimeRegression)
    const changedDuringRead = confirmed.revision > startedRevision &&
      (!Number.isFinite(incoming) || !Number.isFinite(before))
    return older || changedDuringRead ? applyServerOrderUpdate([order], confirmed.update)[0] : order
  })
}
