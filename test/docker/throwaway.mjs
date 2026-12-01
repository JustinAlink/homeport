// The daemon the real-Docker suites run on: Docker in a container, labelled so
// rig.mjs can tell it from any other daemon. Or a Podman of its own (podman.mjs),
// which has no labels: there its storage folder tells them apart.
import { homedir } from 'node:os'
import { join } from 'node:path'
export const NAME = 'homeport-test-docker'
export const LABEL = 'homeport-test=throwaway'
export const DOCKER_PORT = 2399
export const REGISTRY_PORT = 5055
export const PODMAN = process.env.HP_TEST_ENGINE === 'podman'
// under the home folder and not hidden: Docker from a snap can read nothing else
export const HOME = join(homedir(), PODMAN ? 'homeport-podman-test' : 'homeport-docker-test')
export const PODMAN_ROOT = join(HOME, 'podman/root')
export const SOCKET = join(HOME, 'podman.sock')
