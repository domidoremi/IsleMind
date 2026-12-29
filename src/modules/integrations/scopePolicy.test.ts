import { describe, expect, it } from '@jest/globals'
import { grantCoversRequestedScopes, isLocalNetworkHost } from './scopePolicy'

describe('network scope classification', () => {
  it.each(['::ffff:127.0.0.1', '::ffff:7f00:1', '[::ffff:192.168.1.2]'])
    ('keeps IPv4-mapped private host %s local', host => {
      expect(isLocalNetworkHost(host)).toBe(true)
      expect(grantCoversRequestedScopes('network.remote', { networkHosts: ['*'] }, { networkHosts: [host] })).toBe(false)
      expect(grantCoversRequestedScopes('network.local', { networkHosts: ['*'] }, { networkHosts: [host] })).toBe(true)
    })

  it('keeps public IPv4-mapped hosts remote', () => {
    const host = '::ffff:8.8.8.8'
    expect(isLocalNetworkHost(host)).toBe(false)
    expect(grantCoversRequestedScopes('network.remote', { networkHosts: ['*'] }, { networkHosts: [host] })).toBe(true)
    expect(grantCoversRequestedScopes('network.local', { networkHosts: ['*'] }, { networkHosts: [host] })).toBe(false)
  })
})
