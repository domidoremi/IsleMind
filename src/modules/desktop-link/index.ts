// The earlier policy prototype remains a regression fixture. Production uses only
// the closed native intent port and the generated contract; old outboxes gain no authority.
export type * from './generated/protocol'
export type * from './nativeContracts'
export { desktopLinkNative } from './adapters/desktopLinkNative'
