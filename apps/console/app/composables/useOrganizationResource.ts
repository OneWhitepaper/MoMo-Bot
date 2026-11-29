export function useOrganizationResource<T>(name: string, path: (organizationId: string) => string) {
  const { organization, request } = usePlatform()
  return useAsyncData<T | null>(
    computed(() => `platform-${name}-${organization.value?.id ?? 'none'}`),
    async () => {
      const id = organization.value?.id
      return id ? await request<unknown>(path(id), { credentials: 'include' }) as T : null
    },
  )
}
