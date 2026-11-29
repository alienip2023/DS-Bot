// Sidebar and palette projections are background reads. Let the main chat get its
// snapshot first, and keep the queue small even when the team spans many nodes.
export function rosterProjectionWarmup({ read, canRead, onError, schedule = setTimeout, clear = clearTimeout }) {
  let active = new Set()
  const attempted = new Set()
  const running = new Set()
  let timer
  let disposed = false

  const requestTick = () => {
    if (disposed || timer !== undefined || running.size >= 2) return
    if (![...active].some(id => !attempted.has(id) && !running.has(id))) return
    timer = schedule(drain, 120)
  }

  function drain() {
    timer = undefined
    if (disposed) return
    if (canRead()) {
      for (const id of active) {
        if (running.size >= 2) break
        if (attempted.has(id) || running.has(id)) continue
        attempted.add(id)
        running.add(id)
        void readOne(id)
      }
    }
    requestTick()
  }

  async function readOne(id) {
    try {
      await read(id)
    } catch (error) {
      if (!disposed) onError(error)
    } finally {
      running.delete(id)
      requestTick()
    }
  }

  return {
    update(ids) {
      if (disposed) return
      active = new Set(ids)
      for (const id of attempted) if (!active.has(id)) attempted.delete(id)
      requestTick()
    },
    dispose() {
      disposed = true
      if (timer !== undefined) clear(timer)
      timer = undefined
      active.clear()
      attempted.clear()
    },
  }
}
