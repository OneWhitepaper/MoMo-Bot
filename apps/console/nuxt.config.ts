const hostedConnectHeaders = {
  'Content-Security-Policy': "frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
}

export default defineNuxtConfig({
  modules: ['@nuxt/ui'],
  css: ['~/assets/css/main.css'],
  compatibilityDate: '2026-06-30',
  devtools: { enabled: false },
  runtimeConfig: {
    platformBaseUrl: 'http://127.0.0.1:8802',
    platformProxySecret: '',
    ingressPeers: '',
    ingressSecret: '',
    platformOidcConsoleOrigin: '',
    public: { rechargeReceiptsEnabled: false, modelRechargeEnabled: false, rechargeOperationsEnabled: false },
  },
  fonts: { providers: {} },
  icon: { serverBundle: { collections: ['lucide'] } },
  colorMode: { preference: 'system', fallback: 'light' },
  app: {
    head: {
      title: 'MoMo bot · 控制台',
      htmlAttrs: { lang: 'zh-CN' },
      meta: [{ name: 'robots', content: 'noindex, nofollow' }],
      link: [{ rel: 'icon', type: 'image/png', href: '/momo-bot.png' }],
    },
  },
  routeRules: {
    '/**': { headers: { 'Referrer-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff', 'cache-control': 'private, no-store' } },
    '/connect': { headers: hostedConnectHeaders },
    '/connect/**': { headers: hostedConnectHeaders },
    '/billing/recharge': { headers: hostedConnectHeaders },
    '/billing/recharge/**': { headers: hostedConnectHeaders },
    '/api/**': { headers: { 'Cache-Control': 'no-store' } },
  },
})
