import type { ModelPriceCategory, ModelPriceContextBound, ModelPriceDependency } from '@momo/platform-contracts'

export function formatModelRate(amount: string, currency: string, unit: 'per_request' | 'per_million_tokens'): string {
  return `${currency} ${amount} / ${unit === 'per_request' ? '次请求' : '百万 Token'}`
}

const categoryLabels: Record<ModelPriceCategory | 'request', string> = {
  input: '输入', output: '输出', cache_read: '缓存读取', cache_write: '缓存写入',
  cache_write_1h: '1 小时缓存写入', cache_write_12h: '12 小时缓存写入',
  image_input: '图像输入', image_cache_read: '图像缓存读取', image_output: '图像输出',
  audio_input: '音频输入', audio_output: '音频输出', request: '每次请求',
}

export function modelPriceCategoryLabel(category: ModelPriceCategory | 'request'): string { return categoryLabels[category] }

const dependencyLabels: Record<ModelPriceDependency, string> = {
  context_length: '完整输入上下文', request: '请求内容', time: '请求时间',
  quantity: '实际用量', usage_category: '用量类别', route: '实际路由', other: '其他计费条件',
}

export function dynamicModelPriceText(dependencies: ModelPriceDependency[]): string {
  return dependencies.length ? `价格按${dependencies.map(dependency => dependencyLabels[dependency]).join('、')}变化。` : '具体费率取决于网关定价规则。'
}

export function modelPriceContextText(bound: ModelPriceContextBound): string {
  const comparisons = { lt: '少于', lte: '不超过', gt: '多于', gte: '不少于', eq: '等于' }
  return `完整输入上下文${comparisons[bound.operator]} ${bound.tokens} Token`
}
