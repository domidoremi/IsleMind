import { useEffect, useLayoutEffect, useState } from 'react'
import { useWindowDimensions, View } from 'react-native'
import { useFonts } from 'expo-font'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { MessageBubble } from '../src/components/chat/MessageBubble'
import { IsleThemeProvider } from '../src/components/ui/isle/IsleThemeProvider'
import { appFontAssets } from '../src/theme/appFontAssets'
import type { StreamSurface } from './native-stream-fixture'

export function NativeStreamEvidenceScreen({ surface }: { surface: StreamSurface }) {
  const [fontsLoaded, error] = useFonts(appFontAssets)
  const [text, setText] = useState('')
  const { height } = useWindowDimensions()
  const { bottom } = useSafeAreaInsets()
  useLayoutEffect(() => () => surface.fail(new Error('Stream surface unmounted')), [surface])
  useEffect(() => {
    if (error) surface.fail(error)
    else if (fontsLoaded) surface.ready(setText)
  }, [surface, fontsLoaded, error])
  if (!fontsLoaded || error) return null
  return <IsleThemeProvider>
    <View pointerEvents="none" style={{ flex: 1, justifyContent: 'flex-end', overflow: 'hidden', paddingBottom: bottom }}>
      <MessageBubble conversationId={'offline-' + surface.commandId} index={0} viewportHeight={height} motion="reduced"
        message={{ id: surface.commandId, role: 'assistant', timestamp: 1, status: 'streaming', content: text }} />
    </View>
  </IsleThemeProvider>
}
