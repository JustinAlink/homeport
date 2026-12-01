// The daemon the real-Docker suites run on: Docker in a container, labelled so
// rig.mjs can tell it from any other daemon.
export const NAME = 'homeport-test-docker'
export const LABEL = 'homeport-test=throwaway'
export const DOCKER_PORT = 2399
export const REGISTRY_PORT = 5055
