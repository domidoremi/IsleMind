import { useState } from 'react'
import { Platform, TextInput } from 'react-native'
import { fireEvent, render } from '@testing-library/react-native'
import { RetainedWebContent } from './RetainedWebContent'

it('defers hidden Web content changes and resumes the same local state with current props', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const renders = jest.fn()
  function Content({ label }: { label: string }) {
    const [value, setValue] = useState('original')
    renders(label)
    return <TextInput testID="retained-input" accessibilityLabel={label} value={value} onChangeText={setValue} />
  }
  const tree = (active: boolean, label: string) => <RetainedWebContent active={active}><Content label={label} /></RetainedWebContent>
  try {
    const screen = await render(tree(true, 'before'))
    await fireEvent.changeText(screen.getByTestId('retained-input'), 'retained state')
    renders.mockClear()
    await screen.rerender(tree(false, 'while hidden'))
    await screen.rerender(tree(false, 'latest'))
    expect(renders).not.toHaveBeenCalled()
    await screen.rerender(tree(true, 'latest'))
    expect(screen.getByTestId('retained-input').props.value).toBe('retained state')
    expect(screen.getByTestId('retained-input').props.accessibilityLabel).toBe('latest')
    await screen.unmount()
  } finally { platform.restore() }
})

it('leaves native presentation updates active while covered', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  try {
    const screen = await render(<RetainedWebContent active={false}><TextInput testID="native-input" value="native" /></RetainedWebContent>)
    expect(screen.getByTestId('native-input').props.value).toBe('native')
    await screen.unmount()
  } finally { platform.restore() }
})
