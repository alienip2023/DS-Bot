import { randomInt } from 'node:crypto'
import { once } from 'node:events'

// Windows can allocate port 0 from a range that overlaps Fetch's blocked ports.
export async function listenForFetch(server) {
  for (let attempt = 0; ; attempt++) {
    server.listen(randomInt(49152, 65536), '127.0.0.1')
    try {
      await once(server, 'listening')
      return server.address().port
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || attempt === 9) throw error
    }
  }
}
