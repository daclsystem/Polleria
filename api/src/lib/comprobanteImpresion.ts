import type { Element } from '@xmldom/xmldom'
import { parseXml, type SunatDocument } from './sunat.js'

const CBC = 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2'
const CAC = 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2'
const DS = 'http://www.w3.org/2000/09/xmldsig#'

export type RepresentacionComprobante = SunatDocument & { qr: string; clienteDireccion?: string }

/** La misma información y firma para el PDF y todas las vías de impresión. */
export function comprobanteQr(data: SunatDocument, digest: string) {
  return [
    data.ruc, data.tipo, data.serie, data.numero, data.igv.toFixed(2), data.total.toFixed(2), data.fecha.slice(0, 10),
    data.cliente.tipo === '-' ? '' : data.cliente.tipo,
    data.cliente.tipo === '-' ? '' : data.cliente.documento,
    digest,
  ].join('|')
}

export function representacionComprobante(data: SunatDocument, digest: string, clienteDireccion?: string): RepresentacionComprobante {
  return { ...data, qr: comprobanteQr(data, digest), ...(clienteDireccion && { clienteDireccion }) }
}

/** Recupera los comprobantes anteriores desde su XML emitido, sin usar la configuración actual. */
export function representacionDesdeXml(xml: string): RepresentacionComprobante {
  const root = parseXml(xml).documentElement!
  if (root.localName !== 'Invoice') throw new Error('El archivo no es un comprobante de venta.')
  const node = (parent: Element, ns: string, name: string) => {
    const found = parent.getElementsByTagNameNS(ns, name).item(0)
    if (!found) throw new Error(`Falta ${name} en el comprobante.`)
    return found
  }
  const text = (parent: Element, ns: string, name: string) => node(parent, ns, name).textContent || ''
  const number = (parent: Element, ns: string, name: string) => {
    const raw = text(parent, ns, name).trim()
    const value = Number(raw)
    if (!raw || !Number.isFinite(value)) throw new Error(`Importe inválido: ${name}.`)
    return value
  }
  const supplier = node(root, CAC, 'AccountingSupplierParty')
  const customer = node(root, CAC, 'AccountingCustomerParty')
  const document = node(node(customer, CAC, 'PartyIdentification'), CBC, 'ID')
  const customerType = document.getAttribute('schemeID')
  const tipo = text(root, CBC, 'InvoiceTypeCode')
  if (tipo !== '01' && tipo !== '03') throw new Error('Tipo de comprobante no admitido.')
  if (customerType !== '1' && customerType !== '6' && customerType !== '-') throw new Error('Documento de cliente no admitido.')
  const reference = text(root, CBC, 'ID').match(/^([BF][A-Z0-9]{3})-(\d+)$/)
  if (!reference) throw new Error('Numeración de comprobante inválida.')
  const tax = node(root, CAC, 'TaxTotal')
  const monetary = node(root, CAC, 'LegalMonetaryTotal')
  const currency = text(root, CBC, 'DocumentCurrencyCode')
  if (currency !== 'PEN') throw new Error('Moneda no admitida.')
  const lineas = Array.from(root.getElementsByTagNameNS(CAC, 'InvoiceLine')).map((line) => ({
    descripcion: text(line, CBC, 'Description'),
    cantidad: number(line, CBC, 'InvoicedQuantity'),
    precio: number(node(line, CAC, 'AlternativeConditionPrice'), CBC, 'PriceAmount'),
    base: number(line, CBC, 'LineExtensionAmount'),
    igv: number(node(line, CAC, 'TaxTotal'), CBC, 'TaxAmount'),
  }))
  if (!lineas.length) throw new Error('Comprobante sin detalle.')
  const data: SunatDocument = {
    ruc: text(node(supplier, CAC, 'PartyIdentification'), CBC, 'ID'),
    razonSocial: text(supplier, CBC, 'RegistrationName'),
    direccionFiscal: text(node(supplier, CAC, 'AddressLine'), CBC, 'Line'),
    establecimiento: text(supplier, CBC, 'AddressTypeCode'),
    tipo, serie: reference[1], numero: Number(reference[2]),
    fecha: `${text(root, CBC, 'IssueDate')}T${text(root, CBC, 'IssueTime')}-05:00`,
    cliente: { tipo: customerType, documento: document.textContent || '', nombre: text(customer, CBC, 'RegistrationName') },
    lineas, tasa: number(node(root, CAC, 'InvoiceLine'), CBC, 'Percent'),
    base: number(monetary, CBC, 'LineExtensionAmount'), igv: number(tax, CBC, 'TaxAmount'),
    total: number(monetary, CBC, 'PayableAmount'), totalLetras: text(root, CBC, 'Note'),
  }
  return representacionComprobante(data, text(root, DS, 'DigestValue'))
}
