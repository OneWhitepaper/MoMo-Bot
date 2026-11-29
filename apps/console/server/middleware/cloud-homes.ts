export default defineEventHandler((event) => {
  if (getRequestURL(event).pathname !== '/cloud-homes') return
  setHeaders(event, { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' })
})
