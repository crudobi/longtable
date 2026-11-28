/**
 * Shared WebView wait for the e2e proofs (Wave 1, rel M14 / sec D1).
 *
 * Replaces the fixed `sleep(1500)` + single `getContexts()` that every
 * makeSession used to copy: after a reboot the WebView can take well
 * over 1.5s to appear on a loaded box, and a single getContexts() then
 * killed the retry outright (proof-public 4/4 on Wave 6 merge-2 run
 * 20261121-133016-5696187, costing one extra 838s run). Polls until a
 * WEBVIEW context appears (default 30s, the budget proof-hubfail
 * already used; proof-p2p keeps its 60s), then switches into it.
 *
 * A transient getContexts()/switchContext error is retried until the
 * deadline; a session that is dead from the start still surfaces its
 * real error instead of a masked "no webview" line.
 */
export async function waitForWebview(driver, timeoutMs = 30000, label = '') {
  const deadline = Date.now() + timeoutMs
  let contexts = []
  let lastError = null
  for (;;) {
    try {
      contexts = await driver.getContexts()
      lastError = null
    } catch (e) {
      lastError = e
      contexts = []
    }
    const webview = contexts.find((c) => String(c).toLowerCase().startsWith('webview'))
    if (webview) {
      try {
        await driver.switchContext(webview)
        return webview
      } catch (e) {
        lastError = e
      }
    }
    if (Date.now() >= deadline) break
    await new Promise((r) => setTimeout(r, 1000))
  }
  if (lastError && contexts.length === 0) throw lastError
  throw new Error(`no webview context${label ? ` on ${label}` : ''}: ${contexts.join(',')}`)
}
