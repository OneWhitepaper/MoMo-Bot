import { consoleClientAddress, stripIngressMetadata } from '../utils/ingress-proof.ts'

export default defineEventHandler((event) => {
  try {
    event.context.momoClientAddress ??= consoleClientAddress(event.node.req, useRuntimeConfig(event))
  } catch (error) {
    setHeader(event, 'cache-control', 'private, no-store')
    setHeader(event, 'referrer-policy', 'no-referrer')
    const unavailable = error instanceof Error && error.message === 'Invalid ingress configuration'
    throw createError({ statusCode: unavailable ? 503 : 400, statusMessage: unavailable ? 'Ingress unavailable' : 'Invalid ingress proof' })
  } finally {
    stripIngressMetadata(event.node.req)
  }
})
