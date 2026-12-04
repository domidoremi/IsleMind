import { resolveAppNavigationLayout } from './appNavigationLayout'

it('leaves the entire canvas available to mobile and short landscapes', () => {
  for (const [width, height, scale] of [[390, 844, 1], [1179, 900, 1], [1440, 480, 1], [1440, 900, 1.5]]) {
    expect(resolveAppNavigationLayout(width, height, scale)).toEqual({ desktop: false, sidebarWidth: 0, contentWidth: width })
  }
})
it('reserves a real canvas for expanded and collapsed desktop navigation', () => {
  expect(resolveAppNavigationLayout(1440, 900, 1)).toEqual({ desktop: true, sidebarWidth: 224, contentWidth: 1216 })
  expect(resolveAppNavigationLayout(1440, 900, 1, true)).toEqual({ desktop: true, sidebarWidth: 72, contentWidth: 1368 })
  expect(resolveAppNavigationLayout(1600, 1000, 1.25).contentWidth).toBe(1320)
})
