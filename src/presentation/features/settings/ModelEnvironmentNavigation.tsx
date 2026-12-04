import { View } from 'react-native'
import { router, useNavigationContainerRef, type Href } from 'expo-router'
import { appNavigationStack } from '@/presentation/app-shell/appNavigationPolicy'
import { useTranslation } from 'react-i18next'
import { WorkspaceChoice } from '@/presentation/layout/WorkspaceChoice'
import { useNavigationLeave } from '@/presentation/app-shell/AppNavigationContext'

const destinations = {
  connections: '/settings/providers',
  routing: '/settings/routing',
  scenes: '/settings/scenes',
  usage: '/settings/usage',
} as const

/** Restore an existing destination through its editing boundary. No model or
 * configuration changes are implied by moving around the environment. */
export function ModelEnvironmentNavigation({ current }: { current: keyof typeof destinations }) {
  const { t } = useTranslation()
  const leave = useNavigationLeave()
  const navigation = useNavigationContainerRef()
  return <View testID="model-environment-navigation" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4, minWidth: 0 }}>
    {(Object.keys(destinations) as (keyof typeof destinations)[]).map(id => <WorkspaceChoice key={id}
      testID={`model-environment-${id}`} role="button" label={t(`modelEnvironment.${id}`)}
      selected={current === id} onPress={() => {
        if (id === current) return
        void leave(() => {
          const stack = appNavigationStack(navigation.getRootState())
          const existing = stack.routes.slice(0, (stack.index ?? stack.routes.length - 1) + 1)
            .findLast(route => route.name === destinations[id].slice(1))
          if (existing) router.dismissTo({ pathname: destinations[id], params: existing.params } as Href)
          else router.push(destinations[id])
        })
      }} style={{ flexGrow: 1, flexBasis: '22%', paddingHorizontal: 6 }} />)}
  </View>
}
