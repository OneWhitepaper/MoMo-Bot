<script setup lang="ts">
import { oidcReturnPath, oidcStartResponse } from '@momo/platform-contracts'
import { oidcAuthorizationDestination, oidcNotice, oidcOrganizationCode } from '~/utils/oidc'
import { isValidOtp, platformError, safeReturnPath } from '~/utils/platform'
definePageMeta({ layout: false })
useSeoMeta({ title: '登录 · MoMo bot' })
const route = useRoute()
const { loadSession, oidcEnabled, session } = usePlatform()
const email = ref('')
const username = ref('')
const otp = ref('')
const password = ref('')
const confirmation = ref('')
const mode = ref<'login' | 'register' | 'reset'>('login')
const notice = ref('')
const codeMode = computed(() => mode.value !== 'login')
const title = computed(() => mode.value === 'register' ? '注册 MoMo bot' : mode.value === 'reset' ? '找回密码' : '登录 MoMo bot')
const passwordValid = computed(() => Array.from(password.value).length >= 8 && new TextEncoder().encode(password.value).length <= 72)
const usernameValid = computed(() => /^[A-Za-z0-9][A-Za-z0-9_]{2,19}$/.test(username.value.trim()))
const canSubmit = computed(() => !!email.value.trim() && passwordValid.value && (mode.value !== 'register' || usernameValid.value) && (!codeMode.value || (sentEmail.value === email.value.trim().toLowerCase() && isValidOtp(otp.value) && confirmation.value === password.value)))
const sentEmail = ref('')
const pending = ref(false)
const error = ref('')
const seconds = ref(0)
const organizationCode = ref(oidcOrganizationCode(route.query.oidc_org))
const oidcExpanded = ref(!!organizationCode.value)
const oidcPending = ref(false)
const oidcError = ref('')
const oidcFeedback = computed(() => oidcError.value || oidcNotice(route.query.oidc))
const oidcEntry = computed(() => oidcEnabled.value && !session.value && mode.value === 'login')
let timer: ReturnType<typeof setInterval> | undefined
onUnmounted(() => { if (timer) clearInterval(timer) })

function startCountdown() {
  if (timer) clearInterval(timer)
  seconds.value = 60
  timer = setInterval(() => {
    seconds.value = Math.max(0, seconds.value - 1)
    if (!seconds.value && timer) clearInterval(timer)
  }, 1000)
}

async function sendCode() {
  if (pending.value || seconds.value) return
  pending.value = true
  error.value = ''
  try {
    const target = email.value.trim().toLowerCase()
    await $fetch('/api/auth/momo-password/send-code', { method: 'POST', retry: 0, body: { email: target, purpose: mode.value === 'register' ? 'register' : 'reset' } })
    sentEmail.value = target
    startCountdown()
    await nextTick()
    document.getElementById('otp')?.focus()
  } catch (reason) { error.value = platformError(reason, '验证码发送失败，请稍后重试。') }
  finally { pending.value = false }
}

async function submit() {
  if (pending.value || !canSubmit.value) return
  pending.value = true
  error.value = ''
  notice.value = ''
  try {
    const target = email.value.trim().toLowerCase()
    const endpoint = mode.value === 'login' ? 'sign-in' : mode.value
    await $fetch(`/api/auth/momo-password/${endpoint}`, {
      method: 'POST', retry: 0,
      body: { email: target, password: password.value, ...(mode.value === 'register' ? { username: username.value.trim() } : {}), ...(codeMode.value ? { otp: otp.value } : {}) },
    })
    password.value = ''
    confirmation.value = ''
    otp.value = ''
    if (mode.value === 'reset') {
      pending.value = false
      setMode('login')
      notice.value = '密码已更新，请使用新密码登录。'
      return
    }
    await loadSession()
    await navigateTo(safeReturnPath(route.query.next))
  } catch (reason) { error.value = platformError(reason, mode.value === 'login' ? '登录失败，请检查邮箱和密码后重试。' : '操作未完成，请检查验证码后重试。') }
  finally { pending.value = false }
}

function setMode(next: 'login' | 'register' | 'reset') {
  if (pending.value) return
  mode.value = next
  username.value = ''
  password.value = ''
  confirmation.value = ''
  sentEmail.value = ''
  otp.value = ''
  error.value = ''
  notice.value = ''
  seconds.value = 0
  if (timer) clearInterval(timer)
}

async function toggleOidc() {
  oidcExpanded.value = !oidcExpanded.value
  if (!oidcExpanded.value) return
  await nextTick()
  document.getElementById('oidc-organization')?.focus()
}

async function signInWithOidc() {
  const organizationId = oidcOrganizationCode(organizationCode.value.trim())
  if (!organizationId || pending.value || oidcPending.value) return
  oidcError.value = ''
  oidcPending.value = true
  try {
    const response = oidcStartResponse.parse(await $fetch('/api/auth/momo-oidc/start', {
      method: 'POST', retry: 0,
      body: { organizationId, intent: 'login', next: oidcReturnPath(route.query.next, 'login') },
    }))
    const target = oidcAuthorizationDestination(response.authorizationUrl, window.location.origin)
    if (!target) throw new Error('Invalid sign-in destination')
    window.location.assign(target)
  } catch {
    oidcError.value = oidcNotice('denied')
    oidcPending.value = false
  }
}
</script>

<template>
  <main class="relative flex min-h-dvh items-center justify-center bg-default px-6 py-16">
    <div class="absolute right-5 top-5"><UColorModeButton /></div>
    <div class="w-full max-w-sm">
      <img src="/momo-bot.png" width="56" height="56" alt="MoMo bot" class="mb-7 size-14 rounded-2xl" />
      <h1 class="text-2xl font-semibold tracking-tight text-highlighted">{{ title }}</h1>
      <p class="mt-3 text-sm leading-6 text-muted">{{ mode === 'reset' ? '验证邮箱后设置新密码，MoMo 与 New API 同时生效。' : '登录后进入主页面，使用同一模型账户和额度。' }}</p>
      <div v-if="mode !== 'reset'" class="mt-7 flex gap-2" aria-label="账号入口">
        <UButton :variant="mode === 'login' ? 'solid' : 'ghost'" color="neutral" :disabled="pending" @click="setMode('login')">登录</UButton>
        <UButton :variant="mode === 'register' ? 'solid' : 'ghost'" color="neutral" :disabled="pending" @click="setMode('register')">注册</UButton>
      </div>
      <form class="mt-7 space-y-5" @submit.prevent="submit">
        <UFormField v-if="mode === 'register'" label="用户名" name="username" description="3–20 位字母、数字或下划线，首位须为字母或数字；三端使用同一用户名。" required>
          <UInput v-model="username" id="username" name="username" autocomplete="username" autocapitalize="none" :spellcheck="false" pattern="[A-Za-z0-9][A-Za-z0-9_]{2,19}" :minlength="3" :maxlength="20" required :disabled="pending" class="w-full" />
        </UFormField>
        <UFormField label="邮箱" name="email" required>
          <UInput v-model="email" id="email" type="email" autocomplete="email" placeholder="you@example.com" :maxlength="50" required :disabled="pending" :autofocus="!oidcExpanded" class="w-full" />
        </UFormField>
          <UFormField :label="mode === 'reset' ? '新密码' : '密码'" name="password" description="至少 8 个字符，最多 72 个 UTF-8 字节；一个汉字通常占 3 字节。" required>
          <UInput v-model="password" id="password" type="password" :autocomplete="mode === 'login' ? 'current-password' : 'new-password'" :minlength="8" :maxlength="72" required :disabled="pending" class="w-full" />
        </UFormField>
        <template v-if="codeMode">
          <UFormField label="确认密码" name="confirmation" required>
            <UInput v-model="confirmation" id="confirmation" type="password" autocomplete="new-password" :minlength="8" :maxlength="72" required :disabled="pending" class="w-full" />
          </UFormField>
          <UFormField label="邮箱验证码" name="otp" :description="sentEmail ? `验证码已发送至 ${sentEmail}，10 分钟内有效。` : '点击获取验证码后查看邮箱。'" required>
            <div class="flex items-center gap-3">
              <UInput v-model="otp" id="otp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{8}" minlength="8" maxlength="8" placeholder="8 位验证码" required :disabled="pending" class="min-w-0 flex-1" />
              <UButton type="button" color="neutral" variant="outline" :disabled="pending || seconds > 0 || !email.trim()" @click="sendCode">{{ seconds ? `${seconds} 秒后重发` : '获取验证码' }}</UButton>
            </div>
          </UFormField>
        </template>
        <UAlert v-if="notice" color="success" variant="soft" :description="notice" />
        <UAlert v-if="error" color="error" variant="soft" role="alert" :description="error" />
        <UButton type="submit" block size="lg" :loading="pending" :disabled="!canSubmit || oidcPending">{{ mode === 'register' ? '注册并登录' : mode === 'reset' ? '重设密码' : '登录' }}</UButton>
        <div class="flex justify-between gap-3">
          <UButton v-if="mode === 'login'" type="button" color="neutral" variant="link" size="sm" :disabled="pending" @click="setMode('reset')">忘记密码？</UButton>
          <UButton v-else type="button" color="neutral" variant="link" size="sm" :disabled="pending" @click="setMode('login')">返回登录</UButton>
        </div>
      </form>
      <section v-if="oidcEntry" class="mt-7 space-y-4 border-t border-default pt-5" aria-label="企业登录">
        <UAlert v-if="oidcFeedback" color="warning" variant="soft" role="status" :description="oidcFeedback" />
        <UButton type="button" color="neutral" variant="outline" icon="i-lucide-building-2" block :aria-expanded="oidcExpanded" aria-controls="oidc-sign-in" :disabled="oidcPending" @click="toggleOidc">使用企业账号登录</UButton>
        <form v-if="oidcExpanded" id="oidc-sign-in" class="space-y-4" @submit.prevent="signInWithOidc">
          <UFormField label="组织代码" name="oidc-organization" description="请使用组织所有者与你共享的代码。" required>
            <UInput v-model="organizationCode" id="oidc-organization" autocomplete="off" autocapitalize="none" :maxlength="36" :autofocus="Boolean(organizationCode)" required class="w-full" />
          </UFormField>
          <UButton type="submit" color="neutral" variant="soft" block :loading="oidcPending" :disabled="!oidcOrganizationCode(organizationCode.trim()) || pending">继续企业登录</UButton>
        </form>
      </section>
      <p class="mt-10 text-xs leading-5 text-dimmed">验证码仅用于注册和找回密码。请勿分享密码或验证码。</p>
    </div>
  </main>
</template>
