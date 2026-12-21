// A second interrupt can arrive while the sandbox is closing or stdout
// is draining. Coalesce bursts, then restore normal signal handling if
// shutdown stalls. An unref'd timer never holds the process open.
export function headlessSignals() {
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  function dispose() {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
    clearTimeout(timer)
  }
  function cancel() {
    if (controller.signal.aborted) return
    timer = setTimeout(dispose, 10_000)
    timer.unref()
    controller.abort()
  }
  process.on('SIGINT', cancel)
  process.on('SIGTERM', cancel)
  return {signal:controller.signal, dispose}
}
