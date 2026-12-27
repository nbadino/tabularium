import { describe, expect, it } from 'vitest'
import { resolveSshEndpoint } from './endpoint'

describe('resolveSshEndpoint', () => {
  const proxied = { ssh_host: 'ssh7.vast.ai', ssh_port: 34880 }

  it('uses the endpoint published by the provider when there is no override', () => {
    expect(resolveSshEndpoint(proxied, '', '')).toEqual({ host: 'ssh7.vast.ai', port: 34880 })
  })

  it('prefers the direct address the user pasted from the provider console', () => {
    expect(resolveSshEndpoint(proxied, ' 173.239.92.155 ', ' 41934 ')).toEqual({
      host: '173.239.92.155',
      port: 41934,
    })
  })

  it('never mixes half an override with half the published endpoint', () => {
    // Only the port: the proxy's host with the direct port is not a destination that exists, so
    // we stay entirely on the proxy.
    expect(resolveSshEndpoint(proxied, '', '41934')).toEqual({ host: 'ssh7.vast.ai', port: 34880 })
    expect(resolveSshEndpoint(proxied, '173.239.92.155', '')).toEqual({
      host: 'ssh7.vast.ai',
      port: 34880,
    })
    expect(resolveSshEndpoint(proxied, '173.239.92.155', 'not-a-port')).toEqual({
      host: 'ssh7.vast.ai',
      port: 34880,
    })
  })

  it('has nothing to offer when the instance is still starting', () => {
    expect(resolveSshEndpoint({ ssh_host: null, ssh_port: null }, '', '')).toBeNull()
  })
})
