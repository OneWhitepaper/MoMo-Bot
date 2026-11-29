<script setup lang="ts">
import { oidcReturnPath, oidcStartResponse } from '@momo/platform-contracts'
import { oidcAuthorizationDestination, oidcNotice, oidcOrganizationCode } from '~/utils/oidc'
import { isValidOtp, platformError, safeReturnPath } from '~/utils/platform'
definePageMeta({ layout: false })
useSeoMeta({ title: '登录 · MoMo bot' })
const route = useRoute()
const { loadSession, oidcEnabled, session } = usePlatform()
const email = ref('')
const otp = ref('')
const sentEmail = ref('')
const pending = ref(false)
const error = ref('')
const sent = computed(() => sentEmail.value !== '')
const seconds = ref(0)
const organizationCode = ref(oidcOrganizationCode(route.query.oidc_org))
const oidcExpanded = ref(!!organizationCode.value)
const oidcPending = ref(false)
const oidcError = ref('')
const oidcFeedback = computed(() => oidcError.value || oidcNotice(route.query.oidc))
const oidcEntry = computed(() => oidcEnabled.value && !session.value && !sent.value)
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
    const target = sentEmail.value || email.value.trim()
    await $fetch('/api/auth/email-otp/send-verification-otp', { method: 'POST', body: { email: target, type: 'sign-in' } })
    sentEmail.value = target
    startCountdown()
    await nextTick()
    document.getElementById('otp')?.focus()
  } catch (reason) { error.value = platformError(reason, '验证码发送失败，请稍后重试。') }
  finally { pending.value = false }
}

async function signIn() {
  if (pending.value || !isValidOtp(otp.value)) return
  pending.value = true
  error.value = ''
  try {
    await $fetch('/api/auth/sign-in/email-otp', { method: 'POST', body: { email: sentEmail.value, otp: otp.value } })
    await loadSession()
    await navigateTo(safeReturnPath(route.query.next))
  } catch (reason) { error.value = platformError(reason, '验证码无效或已过期，请检查后重试。') }
  finally { pending.value = false }
}

function changeEmail() {
  sentEmail.value = ''
  otp.value = ''
  error.value = ''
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
      <h1 class="text-2xl font-semibold tracking-tight text-highlighted">{{ sent ? '查看你的邮箱' : '登录 MoMo bot' }}</h1>
      <p class="mt-3 text-sm leading-6 text-muted">{{ sent ? `验证码已发送至 ${sentEmail}` : '管理你的设备、工作区和模型服务。' }}</p>
      <form v-if="!sent" class="mt-9 space-y-5" @submit.prevent="sendCode">
        <UFormField label="邮箱" name="email" required>
        <UInput v-model="email" id="email" type="email" autocomplete="email" placeholder="you@example.com" required :autofocus="!oidcExpanded" class="w-full" />
        </UFormField>
        <UAlert v-if="error" color="error" variant="soft" :description="error" />
        <UButton type="submit" block size="lg" :loading="pending" :disabled="!email.trim() || oidcPending">获取验证码</UButton>
      </form>
      <form v-else class="mt-9 space-y-5" @submit.prevent="signIn">
        <UFormField label="邮箱验证码" name="otp" required>
          <UInput v-model="otp" id="otp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{8}" minlength="8" maxlength="8" placeholder="输入 8 位验证码" required class="w-full" />
        </UFormField>
        <UAlert v-if="error" color="error" variant="soft" :description="error" />
        <UButton type="submit" block size="lg" :loading="pending" :disabled="!isValidOtp(otp)">登录</UButton>
        <div class="flex justify-between gap-3">
          <UButton color="neutral" variant="link" size="sm" :disabled="pending" @click="changeEmail">更换邮箱</UButton>
          <UButton color="neutral" variant="link" size="sm" :disabled="pending || seconds > 0" @click="sendCode">{{ seconds ? `${seconds} 秒后重新发送` : '重新发送验证码' }}</UButton>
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
      <p class="mt-10 text-xs leading-5 text-dimmed">首次登录会创建账号。验证码仅用于本次登录，请勿分享给他人。</p>
    </div>
  </main>
</template>
