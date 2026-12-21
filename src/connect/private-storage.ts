import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, type Stats } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'

function owned(info: Stats): boolean {
  return typeof process.getuid !== 'function' || info.uid === process.getuid()
}

export function storageDirectory(directory: string, create = false, home = homedir()) {
  const parts = relative(home, directory).split(sep)
  if (parts[0] !== '.krawlup' || parts.includes('..')) throw new Error('Invalid CLI storage location.')
  let dir = home
  for (const part of parts) {
    dir = join(dir, part)
    if (create) {
      try { mkdirSync(dir, { mode: 0o700 }) }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
    }
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || !owned(stat) || (process.platform !== 'win32' && stat.mode & 0o022)) {
      throw new Error('CLI storage must be an owned directory without symbolic links or shared write access.')
    }
  }
}

export function privateFile(path: string): string {
  storageDirectory(dirname(path))
  const check = (stat: Stats) => {
    if (!stat.isFile() || !owned(stat) || stat.nlink !== 1 || stat.size > 1024 * 1024 ||
        (process.platform !== 'win32' && stat.mode & 0o077)) throw new Error('Unsafe CLI storage file.')
  }
  check(lstatSync(path))
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    check(fstatSync(fd))
    return readFileSync(fd, 'utf8')
  } finally { closeSync(fd) }
}
