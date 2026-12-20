const snapshotMs = 5 * 60_000
const quoteMs = 2 * 60_000
const holdMs = 90_000
const seller = Object.freeze({ id: 'cinema-test', name: 'Кинотеатр «Орбита» · стенд', currency: 'RUB' })
const feePerTicket = 40
const occupied = new Set(['1-2', '1-5', '1-6', '2-3', '2-4', '3-6', '3-7', '4-2', '4-7', '5-1', '5-8'])
const screenings = [
  { id: 'evening', title: 'Северный ветер', hour: 19, minute: 30, hall: 2, price: 550, outcome: 'paid' },
  { id: 'late', title: 'Северный ветер', hour: 21, minute: 45, hall: 2, price: 490, outcome: 'declined' },
  { id: 'premiere', title: 'Ночная смена', hour: 22, minute: 15, hall: 1, price: 610, outcome: 'lost' },
]

function showtime(screening, now) {
  const offset = 3 * 3_600_000
  const localStart = new Date(now + offset)
  localStart.setUTCHours(screening.hour, screening.minute, 0, 0)
  if (localStart.getTime() - offset <= now) localStart.setUTCDate(localStart.getUTCDate() + 1)
  return {
    id: screening.id,
    title: screening.title,
    hall: screening.hall,
    format: '2D',
    startsAt: localStart.getTime() - offset,
    timeZone: 'Europe/Moscow',
    fromRub: screening.price,
  }
}

function createSeats(screening) {
  return Array.from({ length: 40 }, (_, index) => {
    const row = Math.floor(index / 8) + 1
    const number = index % 8 + 1
    const id = `${row}-${number}`
    const accessible = row === 1 && number >= 7
    const sofa = row === 5 && (number === 3 || number === 4)
    return {
      id, row, number,
      group: sofa ? 'sofa-5' : null,
      kind: accessible ? 'accessible' : sofa ? 'sofa' : 'standard',
      available: !occupied.has(id),
      priceRub: screening.price + (row === 4 || sofa ? 120 : 0),
    }
  })
}

function snapshot(show, seats, now, newId) {
  return { id: newId(), seller, show, seats, feePerTicket, checkedAt: now, expiresAt: Math.min(now + snapshotMs, show.startsAt) }
}

function selection(seats, ids) {
  if (!Array.isArray(ids) || ids.length !== 2 || ids[0] === ids[1]) return null
  return seats.filter(seat => ids.includes(seat.id))
}

function quoteFor(active, seats, now, newId) {
  const subtotalRub = seats.reduce((sum, seat) => sum + seat.priceRub, 0)
  const feesRub = seats.length * feePerTicket
  return {
    id: newId(),
    snapshotId: active.snapshot.id,
    seller,
    show: active.snapshot.show,
    seats,
    subtotalRub,
    feesRub,
    totalRub: subtotalRub + feesRub,
    checkedAt: now,
    expiresAt: Math.min(now + quoteMs, active.snapshot.expiresAt),
  }
}

function bookingAt(booking, now) {
  if (booking.status === 'held' && booking.expiresAt <= now) return { ...booking, status: 'expired' }
  return booking
}

function publicFlow(active, now) {
  if (!active) return null
  return {
    snapshot: active.snapshot,
    quote: active.quote && active.quote.expiresAt > now && !active.booking ? active.quote : null,
    booking: active.booking && bookingAt(active.booking, now),
  }
}

const required = {
  catalog: [],
  select: ['screeningId', 'startsAt', 'revision'],
  check: ['snapshotId', 'seatIds'],
  reserve: ['quoteId'],
  checkout: ['bookingId'],
  status: ['bookingId'],
}

function validArgs(method, args) {
  if (!Object.hasOwn(required, method) || !args || typeof args !== 'object' || Array.isArray(args)) return false
  const keys = required[method]
  if (Object.keys(args).length !== keys.length) return false
  return keys.every(key => {
    if (!Object.hasOwn(args, key)) return false
    const value = args[key]
    if (key === 'revision' || key === 'startsAt') return Number.isSafeInteger(value) && value >= 0
    if (key === 'seatIds') return Array.isArray(value) && value.length === 2 && value.every(id => typeof id === 'string' && /^[1-5]-[1-8]$/.test(id))
    return typeof value === 'string' && value.length <= 64
  })
}

// The caller binds storage to one authorized chat block and serializes access with
// a shared connector or a Host-level queue. Mutations commit before responding.
export function createCinemaConnector({ load, save, now = Date.now, newId = () => globalThis.crypto.randomUUID() } = {}) {
  let memory
  let queue = Promise.resolve()
  if ((load === undefined) !== (save === undefined)) throw Error('Cinema storage requires both load and save')
  const read = load ?? (() => memory)
  const write = save ?? (state => { memory = structuredClone(state) })

  async function handle(method, args) {
    if (!validArgs(method, args)) return { problem: 'invalid' }
    const stored = await read()
    const state = stored == null ? { v: 1, revision: 0, active: null, receipts: [] } : structuredClone(stored)
    if (state.v !== 1 || !Number.isSafeInteger(state.revision) || !Array.isArray(state.receipts)) throw Error('Unsupported cinema state')

    const time = now()
    const active = state.active

    function result(problem) {
      return {
        ...(problem && { problem }),
        now: time,
        seller,
        revision: state.revision,
        screenings: screenings.map(screening => showtime(screening, time)),
        flow: publicFlow(state.active, time),
      }
    }

    async function commit(problem) {
      state.revision += 1
      await write(state)
      return result(problem)
    }

    if (method === 'catalog') return result()

    const booking = active?.booking && bookingAt(active.booking, time)
    if (method === 'status') {
      const match = booking?.id === args.bookingId ? booking : state.receipts.find(receipt => receipt.id === args.bookingId)
      return match ? { ...result(), booking: match } : result('stale')
    }

    if (method === 'select') {
      const screening = screenings.find(entry => entry.id === args.screeningId)
      if (!screening) return result('invalid')
      if (state.revision !== args.revision) return result('stale')
      if (booking?.status === 'held') return result('held')
      const show = showtime(screening, time)
      if (show.startsAt !== args.startsAt) return result('showMoved')
      if (booking) {
        const receipts = [booking, ...state.receipts]
        state.receipts = receipts.slice(0, 20).concat(receipts.slice(20)
          .filter(receipt => receipt.status === 'paid' && receipt.terms.show.startsAt > time))
      }
      const sold = state.receipts
        .filter(receipt => receipt.status === 'paid' && receipt.terms.show.id === show.id && receipt.terms.show.startsAt === show.startsAt)
        .flatMap(receipt => receipt.terms.seats.map(seat => seat.id))
      const seats = createSeats(screening).map(seat => sold.includes(seat.id) ? { ...seat, available: false } : seat)
      state.active = { snapshot: snapshot(show, seats, time, newId), quote: null, booking: null }
      return commit()
    }

    if (method === 'checkout') {
      if (!booking || booking.id !== args.bookingId) return result('stale')
      if (booking.status !== 'held') return result()
      const { outcome } = screenings.find(entry => entry.id === booking.terms.show.id)
      active.booking = {
        ...booking,
        status: outcome === 'declined' ? 'declined' : 'paid',
        ...(outcome !== 'declined' && { tickets: booking.terms.seats.map(seat => ({ seat: seat.id, code: 'TEST-' + newId() })) }),
      }
      const response = await commit()
      if (outcome === 'lost') throw Error('Test checkout response was lost')
      return response
    }

    if (!active) return result('stale')
    if (method === 'reserve') {
      if (booking?.terms.id === args.quoteId) return result()
      if (booking) return result('held')
      if (active.quote?.id !== args.quoteId) return result('stale')
      if (active.quote.expiresAt <= time) return result('expired')
      active.booking = {
        id: newId(),
        terms: active.quote,
        expiresAt: Math.min(time + holdMs, active.snapshot.show.startsAt),
        status: 'held',
      }
      return commit()
    }

    if (booking) return result('held')
    if (active.snapshot.id !== args.snapshotId) return result('stale')
    if (active.snapshot.expiresAt <= time) return result('expired')
    const seats = selection(active.snapshot.seats, args.seatIds)
    if (seats?.length !== 2 || seats.some(seat => !seat.available)) return result('unavailable')
    if (seats.some(seat => seat.group && !seats.every(other => other.group === seat.group))) return result('pair')

    // The test seller changes two known seats between the initial map and the
    // first availability check. The new snapshot must be checked explicitly.
    const updatedSeats = active.snapshot.seats.map(seat => {
      if (active.snapshot.show.id === 'evening' && seat.id === '1-1') return { ...seat, available: false }
      if (active.snapshot.show.id === 'premiere' && seat.id === '2-1') return { ...seat, priceRub: active.snapshot.show.fromRub + 70 }
      return seat
    })
    if (updatedSeats.some((seat, index) => seat.available !== active.snapshot.seats[index].available || seat.priceRub !== active.snapshot.seats[index].priceRub)) {
      const affected = updatedSeats.filter(seat => args.seatIds.includes(seat.id))
      active.snapshot = { ...active.snapshot, seats: updatedSeats, id: newId(), checkedAt: time }
      active.quote = null
      if (affected.some(seat => !seat.available)) return commit('occupied')
      if (affected.some((seat, index) => seat.priceRub !== seats[index].priceRub)) return commit('price')
    }

    active.quote = quoteFor(active, selection(active.snapshot.seats, args.seatIds), time, newId)
    return commit()
  }

  return (method, args = {}) => {
    const result = queue.then(() => handle(method, args))
    queue = result.catch(() => {})
    return result.then(response => structuredClone(response))
  }
}
