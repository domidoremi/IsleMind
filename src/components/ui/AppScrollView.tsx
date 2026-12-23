import { forwardRef, type ForwardedRef, type ReactElement, type RefAttributes } from 'react'
import { FlatList as NativeFlatList, Platform, ScrollView as NativeScrollView, type FlatListProps, type ScrollViewProps } from 'react-native'
import { useAppScrollIndicatorStyle } from '@/hooks/useAppScrollIndicatorStyle'

export type ScrollView = NativeScrollView
export const ScrollView = forwardRef<NativeScrollView, ScrollViewProps>(function AppScrollView({ indicatorStyle, keyboardDismissMode, ...props }, ref) {
  const themedIndicator = useAppScrollIndicatorStyle()
  // RN Web treats every scroll (including wheel and content reflow) as a drag and blurs the active field.
  return <NativeScrollView {...props} ref={ref}
    keyboardDismissMode={Platform.OS === 'web' && keyboardDismissMode === 'on-drag' ? 'none' : keyboardDismissMode}
    indicatorStyle={!indicatorStyle || indicatorStyle === 'default' ? themedIndicator : indicatorStyle} />
})

export type FlatList<ItemT = any> = NativeFlatList<ItemT>
function AppFlatList<ItemT>({ indicatorStyle, ...props }: FlatListProps<ItemT>, ref: ForwardedRef<NativeFlatList<ItemT>>) {
  const themedIndicator = useAppScrollIndicatorStyle()
  return <NativeFlatList {...props} ref={ref}
    indicatorStyle={!indicatorStyle || indicatorStyle === 'default' ? themedIndicator : indicatorStyle} />
}
export const FlatList = forwardRef(AppFlatList) as <ItemT>(props: FlatListProps<ItemT> & RefAttributes<NativeFlatList<ItemT>>) => ReactElement
