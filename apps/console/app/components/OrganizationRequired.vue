<script setup lang="ts">
const open = ref(false)
</script>

<template>
  <EmptyState title="先创建一个组织" description="把成员、工作区和模型服务放在一起管理。你也可以通过邀请加入已有组织。" icon="i-lucide-building-2">
    <UButton icon="i-lucide-plus" @click="open = true">创建组织</UButton>
  </EmptyState>
  <CreateOrganization v-model:open="open" />
</template>
