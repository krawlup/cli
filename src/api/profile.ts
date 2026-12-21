import { stripVTControlCharacters } from 'node:util'
import { hosted } from '../agent/forge-transport.js'
import { getSession } from './session.js'

function label(value: unknown) {
  return typeof value === 'string'
    ? stripVTControlCharacters(value).replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, 80)
    : ''
}

export async function accountLabel(): Promise<string> {
  if (!getSession()) return ''
  try {
    const profile = await hosted<{ displayName?: string; username?: string }>('profile', undefined, AbortSignal.timeout(4000))
    const name = label(profile.displayName)
    const handle = label(profile.username)
    return [name, handle && '@' + handle].filter(Boolean).join('  ') || 'Signed in'
  } catch {
    return getSession() ? 'Account details unavailable' : ''
  }
}
