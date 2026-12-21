import { createInterface } from 'node:readline/promises'
import { PassThrough } from 'node:stream'
import type { ReadStream, WriteStream } from 'node:tty'
import { expect, it } from 'vitest'
import { keyboardMenu } from '../src/agent/keyboard-menu.js'

it('selects actual options by arrow keys and Space, ignoring numeric input', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const rl = createInterface({ input, output, terminal: true, escapeCodeTimeout: 20 })
  const options = ['first', 'second', 'third'].map(value => ({ value, label: value }))
  const choose = (multiple = false, signal?: AbortSignal) => keyboardMenu(rl, input as unknown as ReadStream,
    output as unknown as WriteStream, 'Pick', options, { multiple, max: 2 }, signal)
  try {
    const single = choose()
    input.write('3\x1b[B ')
    expect(await single).toEqual(['second'])
    const multi = choose(true)
    input.write(' \x1b[B \x1b[B \r')
    expect(await multi).toEqual(['first', 'second'])
    const cancel = choose()
    input.write('\x1b')
    expect(await cancel).toBeUndefined()
    const abort = new AbortController()
    const interrupted = choose(false, abort.signal)
    abort.abort()
    expect(await interrupted).toBeUndefined()
  } finally { rl.close() }
})

it('keeps Space from approving a standalone permission', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const rl = createInterface({ input, output, terminal: true })
  try {
    const pending = keyboardMenu(rl, input as unknown as ReadStream, output as unknown as WriteStream,
      'Confirm', [{value:'no',label:'Cancel'},{value:'yes',label:'Allow'}], {permission:true})
    input.write('\x1b[B \x1b[A\r')
    expect(await pending).toEqual(['no'])
  } finally { rl.close() }
})
