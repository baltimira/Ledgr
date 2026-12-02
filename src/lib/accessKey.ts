const STORAGE_KEY = 'ledgr.accessKey'
export const LOCKED_EVENT = 'ledgr:locked'

export function getAccessKey(): string | null {
  return localStorage.getItem(STORAGE_KEY)
}

export function setAccessKey(key: string) {
  localStorage.setItem(STORAGE_KEY, key)
}

/** Fired on any 401, so one gate at the root can ask for the key whatever screen hit it. */
export function announceLocked() {
  window.dispatchEvent(new Event(LOCKED_EVENT))
}
