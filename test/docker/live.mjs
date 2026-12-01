import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { d, tryD, sleep, REG, HOME, publish, point, startRegistry, startServer } from './rig.mjs'
for (const c of d(['ps', '-aq']).split('\n').filter(Boolean)) tryD(['rm', '-f', c])
startRegistry(); await sleep(2500)
rmSync(HOME + '/data', { recursive: true, force: true }); rmSync(HOME + '/stacks', { recursive: true, force: true })
const base = 'FROM busybox\n'
const name = 'a-container-with-a-really-long-name-40ch' // 40 characters
publish('longapp', 'v1', base + 'CMD ["sleep","100000"]')
publish('longapp', 'v2', base + 'CMD ["sh","-c","sleep 1; echo FATAL: could not open the database at /data/app/storage/database.sqlite because it was written by a newer version; exit 3"]')
await point('longapp', 'v1')
d(['pull', '-q', `${REG}/longapp:latest`])
d(['run', '-d', '--name', name, '--restart', 'always', `${REG}/longapp:latest`])
d(['run', '-d', '--name', 'proj-one', '--label', 'com.docker.compose.project=proj', '--label', 'com.docker.compose.service=one', '--restart', 'always', `${REG}/longapp:latest`])
await point('longapp', 'v2')
const srv = await startServer({ copyFrom: process.cwd() + '/.output' })
await srv.checkNow()
console.log(`open ${srv.BASE} (password pw-test) and update the container with the long name; stops after 20 minutes, or with Ctrl+C`)
await sleep(20 * 60_000)
await srv.stop()
process.exit(0)
