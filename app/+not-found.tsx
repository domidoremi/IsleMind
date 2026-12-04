import { Redirect, usePathname } from 'expo-router'
import { UnavailableRouteScreen, routeRecoveryDestination } from '@/presentation/app-shell/UnavailableRouteScreen'

/** Keep named legacy shortcuts; explain unknown links and offer their workspace. */
export default function NotFoundScreen() {
  const pathname = usePathname()
  if (['/home', '/companion', '/tavern'].includes(pathname.replace(/\/$/, ''))) return <Redirect href="/" />
  return <UnavailableRouteScreen destination={routeRecoveryDestination(pathname)} />
}
