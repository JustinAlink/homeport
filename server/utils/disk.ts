import { statfs } from 'node:fs/promises'
import { diskInfo, distinctDisks, type DiskInfo } from './disk-core'

/**
 * The disks homeport can see. In a container / is an overlay on Docker's own
 * disk and reports that disk's numbers; the data folder may be a mount of
 * another one. Other hosts' disks are out of reach: Docker has no API for them.
 */
export async function readDisks(): Promise<DiskInfo[]> {
  const read = async (id: DiskInfo['id'], name: string, path: string) => {
    try {
      return diskInfo(id, name, await statfs(path))
    } catch {
      return null // the folder doesn't exist (yet)
    }
  }
  return distinctDisks([
    await read('main', 'Main disk', '/'),
    await read('data', "homeport's data disk", process.env.HOMEPORT_DATA_DIR || '/data'),
  ])
}
