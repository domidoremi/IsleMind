import { render } from '@testing-library/react-native'

import { getColors } from '@/theme/colors'
import { IsleLandscape } from './IsleLandscape'

it.each(['light', 'dark'] as const)('keeps the island landscape calm in %s mode', async mode => {
  const screen = await render(<IsleLandscape colors={getColors(mode, 'animal-island-ui')} />)

  expect(screen.container.queryAll(node => node.props.strokeDasharray !== undefined)).toHaveLength(0)
  expect(screen.container.queryAll(node => node.props.pattern !== undefined)).toHaveLength(0)
  expect(screen.container.queryAll(node => node.type === 'RNSVGCircle')).toHaveLength(1)
  expect(screen.container.queryAll(node => node.type === 'RNSVGPath')).not.toHaveLength(0)
})
