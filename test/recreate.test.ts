import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildCreatePayload, isDockerProxy, swapBlocker } from '../server/utils/recreate-core.ts'

const id = 'a'.repeat(64)
const volume = (Name: string, Destination: string, more = {}) => ({ Type: 'volume', Name, Destination, RW: true, ...more })
const hostConfig = (HostConfig: any, Mounts: any[]) => buildCreatePayload({ Id: id, Name: '/db', HostConfig, Mounts }, 'img').config.HostConfig

test('unnamed volumes go along: a new container would start with empty ones', () => {
  const h = hostConfig({ Binds: null, Mounts: [{ Type: 'volume', Target: '/third/' }] }, [
    volume('v1', '/data'),
    volume('v2', '/config', { RW: false }),
    volume('v3', '/third'),
  ])
  assert.equal(h.Binds, null)
  assert.deepEqual(h.Mounts, [
    { Type: 'volume', Target: '/third/', Source: 'v3' },
    { Type: 'volume', Source: 'v1', Target: '/data' },
    { Type: 'volume', Source: 'v2', Target: '/config', ReadOnly: true },
  ])
})

test('what already has a name is not mounted twice, which Docker refuses', () => {
  const config = {
    Binds: ['named:/data/:rw', '/srv/app:/app'],
    Mounts: [{ Type: 'volume', Source: 'other', Target: '/more' }, { Type: 'bind', Source: '/x', Target: '/x' }],
  }
  const mounts = [volume('named', '/data'), volume('other', '/more'), { Type: 'bind', Source: '/srv/app', Destination: '/app', RW: true }, { Type: 'tmpfs', Destination: '/tmp' }]
  assert.deepEqual(hostConfig(config, mounts), config)
})

test('nothing is mounted over a tmpfs, and a bare path in Binds becomes its volume', () => {
  const h = hostConfig({ Tmpfs: { '/cache/': '' }, Binds: ['/data/', 'named:/x'] }, [volume('v1', '/cache'), volume('v2', '/data'), volume('named', '/x')])
  assert.deepEqual(h.Binds, ['named:/x'])
  assert.deepEqual(h.Mounts, [{ Type: 'volume', Source: 'v2', Target: '/data' }])
})

test('containers that can not be swapped safely', () => {
  const self = { Id: id, Name: '/vpn', HostConfig: { NetworkMode: 'bridge' } }
  const other = (NetworkMode: string) => [{ Id: 'b'.repeat(64), Names: ['/torrent'], HostConfig: { NetworkMode } }]
  assert.equal(swapBlocker(self, other('bridge')), null)
  assert.equal(swapBlocker(self, other(`container:${'c'.repeat(64)}`)), null)
  for (const target of [id, id.slice(0, 12), 'vpn']) assert.match(swapBlocker(self, other(`container:${target}`))!, /torrent/)
  assert.match(swapBlocker({ ...self, HostConfig: { NetworkMode: `container:${'c'.repeat(64)}` } }, [])!, /another container's network/)
  assert.match(swapBlocker({ ...self, HostConfig: { AutoRemove: true } }, [])!, /--rm/)
  assert.match(swapBlocker({ ...self, HostConfig: { VolumesFrom: ['db:ro'] } }, [])!, /--volumes-from/)
  assert.equal(swapBlocker({ ...self, HostConfig: { VolumesFrom: null } }, []), null)
  // Podman lists containers without HostConfig: not knowing is no
  assert.match(swapBlocker(self, [{ Id: 'b'.repeat(64), Names: ['/torrent'] }])!, /can't see/)
})

test("Podman: its 0 for swappiness isn't copied, which its runtime refuses", () => {
  const h = (podman: boolean, MemorySwappiness: number | null) => buildCreatePayload({ Id: id, Name: '/db', HostConfig: { MemorySwappiness } }, 'img', { podman }).config.HostConfig
  assert.equal('MemorySwappiness' in h(true, 0), false)
  assert.equal(h(true, 60).MemorySwappiness, 60)
  assert.equal(h(false, 0).MemorySwappiness, 0) // set on purpose on Docker
})

test("the old image's health check is not kept, in whatever order its fields come", () => {
  const Healthcheck = { Test: ['CMD-SHELL', 'true'], Interval: 2e9, Timeout: 1e9, Retries: 3 }
  const config = (image: any) => buildCreatePayload({ Id: id, Name: '/app', Config: { Healthcheck } }, 'img:2', { oldImageConfig: { Healthcheck: image } }).config
  assert.equal('Healthcheck' in config({ Retries: 3, Timeout: 1e9, Interval: 2e9, Test: ['CMD-SHELL', 'true'] }), false)
  assert.deepEqual(config({ ...Healthcheck, Interval: 5e9 }).Healthcheck, Healthcheck) // set by the user
})

test('the socket proxy homeport uses, and not another one of that name', () => {
  const proxy = { Name: '/stack-proxy-1', NetworkSettings: { Networks: { hp: { IPAddress: '172.20.0.2', Aliases: ['docker-socket-proxy'] } } } }
  assert.equal(isDockerProxy(proxy, 'docker-socket-proxy', { hp: {} }), true)
  assert.equal(isDockerProxy(proxy, 'stack-proxy-1', { hp: {} }), true)
  assert.equal(isDockerProxy(proxy, '172.20.0.2'), true) // homeport outside Docker
  assert.equal(isDockerProxy(proxy, 'docker-socket-proxy', { other: {} }), false) // Traefik's, say
  assert.equal(isDockerProxy({ ...proxy, Name: '/app', NetworkSettings: { Networks: { hp: {} } } }, 'docker-socket-proxy', { hp: {} }), false)
})
