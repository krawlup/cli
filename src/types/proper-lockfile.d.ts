declare module 'proper-lockfile' {
  export function check(path: string, options: {realpath: boolean; stale: number}): Promise<boolean>
  export function lock(path: string, options: {
    realpath: boolean
    stale: number
    update: number
    retries: { retries: number; factor: number; minTimeout: number; maxTimeout: number; randomize?: boolean }
    onCompromised: (error: Error) => void
  }): Promise<() => Promise<void>>
}
