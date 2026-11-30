import { test } from 'node:test'
import assert from 'node:assert/strict'
import { failureWhy } from '../server/utils/alert-why-core.ts'
import { outsideText } from '../server/utils/outside-text-core.ts'
import { buildBody, eventText } from '../server/utils/notifiers/format.ts'
import type { AlertEvent } from '../server/utils/notifiers/types.ts'

test('why: exit code and out of memory, only for a container that really stopped', () => {
  assert.equal(failureWhy({ Running: false, ExitCode: 137, OOMKilled: true, StartedAt: '2026-11-30T10:00:00Z' }, 'down'), 'out of memory, exit code 137')
  assert.equal(failureWhy({ Running: false, ExitCode: 1 }, 'down'), 'exit code 1')
  assert.equal(failureWhy({ Running: true, ExitCode: 0 }, 'down'), undefined) // back already
  assert.equal(failureWhy({ Running: false, ExitCode: 0, StartedAt: '0001-01-01T00:00:00Z' }, 'down'), undefined) // never started
  assert.equal(failureWhy({ Running: true, Health: { Status: 'unhealthy', FailingStreak: 3 } }, 'unhealthy'), 'its health check failed 3 times in a row')
  assert.equal(failureWhy({}, 'unhealthy'), undefined)
})

test('outside text: secrets are masked, however they are written', () => {
  const secrets = [
    'Authorization: Bearer abc123',
    'sending bearer abc123 now',
    'DB_PASSWORD=abc123 and more',
    'password: "abc123, with spaces"',
    '{"level":"error","api_key":"abc123"}',
    'connecting to postgres://app:abc123@db:5432/x',
    'connecting to redis://:abc/123@cache',
    'GET /callback?token=abc123&x=1',
    'Set-Cookie: sid=abc123',
    'key tok_abc123abc123abc123abc123abc123abc123',
    'jwt eyJhbGciOiJIUzI1abc123.eyJzdWIiOiIxabc123abc123.c2lnabc123abc123abc123abc1',
    'MIIEvabc123' + 'A'.repeat(60),
  ]
  for (const s of secrets) assert.doesNotMatch(outsideText([s]), /abc123|123@/, s)
  // colour codes can't hide a key name from the rules
  assert.doesNotMatch(outsideText(['pass\u001b[31mword=abc123', 'pass\u200bword=abc123']), /abc123/)
  // what makes the excerpt useful stays
  assert.equal(outsideText(['Error: listen EADDRINUSE :::8080 at /app/node_modules/server/index.js:12']), 'Error: listen EADDRINUSE :::8080 at /app/node_modules/server/index.js:12')
})

test('outside text: a token cut off by the length limit is still masked', () => {
  const out = outsideText(['x '.repeat(90) + 'tok_abc123abc123abc123abc123abc123'])
  assert.doesNotMatch(out, /tok_|abc/)
})

test('outside text: a token cut off by the input limit is dropped, not left half', () => {
  const out = outsideText(['ok '.repeat(664) + 'tok_abcdef123456789012345678901234567890']) // the cut lands 4 characters into it
  assert.doesNotMatch(out, /tok_|abcdef/)
})

test("why: Docker's own error is cleaned and kept short too", () => {
  const why = failureWhy({ Running: false, ExitCode: 32, Error: 'mount: username=u,pass=hunter2 failed\n@everyone ' + 'x '.repeat(500) }, 'down')!
  assert.match(why, /^exit code 32: mount: username=u,pass=\*\*\*$/)
  const ping = failureWhy({ Running: false, ExitCode: 1, Error: '<!channel> @everyone ' + 'y '.repeat(500) }, 'down')!
  assert.ok(!/@everyone|<!channel>/.test(ping) && ping.length < 260)
})

test('outside text: can not ping anyone or break out of a code block, and stays short', () => {
  const out = outsideText(['@everyone @here <@123> ``` hi'])
  assert.doesNotMatch(out, /@everyone|@here|<@1|```/)
  const long = outsideText(Array.from({ length: 50 }, (_, i) => `line ${i} ${'word '.repeat(100)}`))
  assert.ok(long.length <= 1300 && long.includes('line 49') && !long.includes('line 39'))
  assert.equal(outsideText(['', '  ', '\u0007']), '')
})

const down: AlertEvent = { id: 'x', name: 'plex', host: 'nas', kind: 'down', from: 'running', to: 'exited', at: 0, why: 'out of memory, exit code 137' }

test('alert text says why', () => {
  assert.equal(eventText(down), '🔴 plex is down: out of memory, exit code 137 (running → exited) on nas')
})

test('log lines reach every channel, and can not notify people there', () => {
  const e = { ...down, log: 'a <!channel> & b' }
  const body = (preset: any, template?: string) => buildBody({ name: 'c', url: 'x', preset, template }, e).body
  const discord = JSON.parse(body('discord'))
  assert.match(discord.content, /\n```\na <!channel> & b\n```$/)
  assert.deepEqual(discord.allowed_mentions, { parse: [] })
  assert.match(JSON.parse(body('slack')).text, /\n```\na &lt;!channel&gt; &amp; b\n```$/)
  assert.match(JSON.parse(buildBody({ name: 'c', url: 'x', preset: 'slack' }, { ...down, name: '<!channel>' }).body).text, /&lt;!channel&gt; is down/)
  assert.match(body('ntfy'), /on nas\n\na <!channel> & b$/)
  assert.match(JSON.parse(body('apprise')).body, /on nas\n\na <!channel> & b$/)
  assert.deepEqual(JSON.parse(body('custom', '{"t":"{{text}}","w":"{{why}}","l":"{{log}}"}')), { t: eventText(e), w: e.why, l: e.log })
  // a container picks its own name (hub.name), so mentions stay off without log lines too
  assert.deepEqual(JSON.parse(buildBody({ name: 'c', url: 'x', preset: 'discord' }, down).body), { content: eventText(down), allowed_mentions: { parse: [] } })
})
