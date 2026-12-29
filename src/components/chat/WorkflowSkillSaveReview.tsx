import { View } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { useAppTheme } from '@/hooks/useAppTheme'

export function WorkflowSkillSaveReview({ sections }: {
  sections: readonly { label: string; items: readonly string[] }[]
}) {
  const { colors } = useAppTheme()
  const typography = colors.design!.semantic.typography
  return (
    <View style={{ gap: 14, minWidth: 0 }}>
      {sections.map(({ label, items }) => (
        <View key={label} style={{ gap: 5, minWidth: 0 }}>
          <Text accessibilityRole="header" style={[typography.label, { color: colors.textSecondary }]}>{label}</Text>
          {items.map((item, index) => (
            <Text key={index} selectable style={[typography.body, { color: colors.text }]}>{item}</Text>
          ))}
        </View>
      ))}
    </View>
  )
}
