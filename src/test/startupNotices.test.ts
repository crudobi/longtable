/**
 * Startup-notice wording for the Wave 4 kinds (L-NEW-5 degraded
 * Keystore mode, rel NEW-M9 orphaned publications). Pure-function
 * coverage: the kinds exist, their sentences name the condition and
 * the mitigation, and the append stays deduped.
 */
import { describe, expect, it } from 'vitest'
import { addStartupNotice, startupNotice } from '../startupNotices'

describe('startup notices — Wave 4 kinds', () => {
  it('secrets-degraded names plaintext storage and the Backup mitigation', () => {
    const msg = startupNotice('secrets-degraded')
    expect(msg).toMatch(/plain text/)
    expect(msg).toMatch(/secure storage/)
    expect(msg).toMatch(/Backup/)
  })

  it('orphaned-publications names the still-listed public copy', () => {
    const msg = startupNotice('orphaned-publications')
    expect(msg).toMatch(/still listed publicly/)
    expect(msg).toMatch(/Publishing/)
  })

  it('append dedupes the same kind', () => {
    const once = addStartupNotice([], 'secrets-degraded')
    const twice = addStartupNotice(once, 'secrets-degraded')
    expect(twice).toEqual(once)
    expect(twice).toHaveLength(1)
  })
})
