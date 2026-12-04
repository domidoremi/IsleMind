import { useLocalSearchParams } from 'expo-router'
import { HelpRouteScreen } from '@/components/settings/HelpRouteScreen'
export default function HelpChapterScreen() {
  const { slug, anchor } = useLocalSearchParams<{ slug: string; anchor?: string }>()
  return <HelpRouteScreen key={slug} slug={slug} anchor={anchor} />
}
