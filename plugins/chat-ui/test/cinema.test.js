import test from 'node:test'
import assert from 'node:assert/strict'
import { createCinemaConnector } from '../cinema/host.js'

function setup() {
  let state
  let writes = 0
  let id = 0
  let time = Date.parse('2026-12-14T10:00:00+03:00')
  const options = {
    load: async () => state,
    save: async next => {
      writes += 1
      state = structuredClone(next)
    },
    now: () => time,
    newId: () => 'test-id-' + ++id,
  }
  return {
    call: createCinemaConnector(options),
    restart: () => createCinemaConnector(options),
    tick(ms) { time += ms },
    writes: () => writes,
  }
}

async function select(call, screeningId = 'evening') {
  const { revision, screenings } = await call('catalog')
  const { startsAt } = screenings.find(show => show.id === screeningId)
  const result = await call('select', { screeningId, startsAt, revision })
  assert.equal(result.problem, undefined)
  return result.flow.snapshot
}

function check(call, snapshot, seatIds = ['3-3', '3-4']) {
  return call('check', { snapshotId: snapshot.id, seatIds })
}

async function reserve(call, screeningId) {
  const snapshot = await select(call, screeningId)
  const { flow } = await check(call, snapshot)
  assert.equal(flow.booking, null)
  return call('reserve', { quoteId: flow.quote.id })
}

test('reopening a card reads only; reserving and checkout are idempotent', async () => {
  const { call, restart, writes } = setup()
  const catalog = await call('catalog')
  assert.equal(catalog.flow, null)
  assert.equal(catalog.screenings.length, 3)
  assert.equal(writes(), 0)
  const snapshot = await select(call)
  assert.equal(snapshot.seats.length, 40)
  assert.equal(snapshot.seller.currency, 'RUB')
  assert.equal(snapshot.show.timeZone, 'Europe/Moscow')
  const { flow: { quote, booking } } = await check(call, snapshot)
  assert.equal(booking, null)
  assert.equal(quote.subtotalRub, 1100)
  assert.equal(quote.feesRub, 80)
  assert.equal(quote.totalRub, 1180)
  const [booked, duplicated] = await Promise.all([
    call('reserve', { quoteId: quote.id }),
    call('reserve', { quoteId: quote.id }),
  ])
  const { id } = booked.flow.booking
  assert.equal(booked.flow.booking.status, 'held')
  assert.deepEqual(booked.flow.booking, duplicated.flow.booking)
  assert.equal(writes(), 3)

  const reopened = restart()
  assert.equal((await reopened('catalog')).flow.booking.id, id)
  assert.equal(writes(), 3)
  const [paid, repeated] = await Promise.all([
    reopened('checkout', { bookingId: id }),
    reopened('checkout', { bookingId: id }),
  ])
  assert.equal(paid.flow.booking.status, 'paid')
  assert.equal(paid.flow.booking.tickets.length, 2)
  assert.deepEqual(paid.flow.booking, repeated.flow.booking)
  assert.equal(writes(), 4)
  assert.equal((await restart()('status', { bookingId: id })).booking.status, 'paid')

  const next = await select(reopened)
  assert.equal(next.seats.find(seat => seat.id === '3-3').available, false)
  assert.equal((await reopened('status', { bookingId: id })).booking.status, 'paid')
  assert.equal((await reopened('checkout', { bookingId: id })).problem, 'stale')
  assert.equal(writes(), 5)
})

test('recheck returns a fresh snapshot after seat and price changes', async () => {
  const { call } = setup()
  const evening = await select(call)
  const occupied = await check(call, evening, ['1-1', '1-3'])
  assert.equal(occupied.problem, 'occupied')
  assert.equal(occupied.flow.quote, null)
  assert.notEqual(occupied.flow.snapshot.id, evening.id)
  assert.equal(occupied.flow.snapshot.seats.find(seat => seat.id === '1-1').available, false)
  assert.equal((await check(call, evening)).problem, 'stale')
  assert.equal((await check(call, occupied.flow.snapshot, ['1-1', '1-3'])).problem, 'unavailable')
  const premiere = await select(call, 'premiere')
  const changed = await check(call, premiere, ['2-1', '2-2'])
  assert.equal(changed.problem, 'price')
  assert.equal(changed.flow.quote, null)
  const rechecked = await check(call, changed.flow.snapshot, ['2-1', '2-2'])
  assert.equal(rechecked.flow.quote.subtotalRub, 610 * 2 + 70)
})

test('seat types and seller identity are enforced by the connector', async () => {
  const { call, writes } = setup()
  const snapshot = await select(call)
  const sofa = await check(call, snapshot, ['5-3', '3-4'])
  assert.equal(sofa.problem, 'pair')
  assert.equal(writes(), 1)
  const { flow: { quote } } = await check(call, snapshot, ['5-3', '5-4'])
  assert.equal(quote.totalRub, 1420)
  assert.equal(quote.seats.every(seat => seat.kind === 'sofa'), true)
  assert.equal(snapshot.seats.find(seat => seat.id === '1-7').kind, 'accessible')
  assert.equal((await call('reserve', { quoteId: quote.id, seller: 'forged' })).problem, 'invalid')
  assert.equal((await call('checkout', { bookingId: 'forged' })).problem, 'stale')
  assert.equal((await call('fetch', { url: 'https://example.com' })).problem, 'invalid')
  assert.equal(writes(), 2)
})

test('another window cannot confirm a superseded quote or replace a hold', async () => {
  const { call, writes } = setup()
  const snapshot = await select(call)
  const first = await check(call, snapshot)
  const newer = await check(call, first.flow.snapshot, ['3-3', '3-5'])
  const { startsAt } = newer.screenings.find(show => show.id === 'late')
  assert.equal((await call('select', { screeningId: 'late', startsAt, revision: first.revision })).problem, 'stale')
  assert.equal((await call('reserve', { quoteId: first.flow.quote.id })).problem, 'stale')
  const held = await call('reserve', { quoteId: newer.flow.quote.id })
  assert.equal((await call('select', { screeningId: 'late', startsAt, revision: held.revision })).problem, 'held')
  assert.equal(writes(), 4)
})

test('quote and booking deadlines are checked on the server', async () => {
  const { call, tick, writes } = setup()
  const snapshot = await select(call)
  const fresh = await check(call, snapshot)
  tick(120_000)
  assert.equal((await call('reserve', { quoteId: fresh.flow.quote.id })).problem, 'expired')
  const rechecked = await check(call, fresh.flow.snapshot)
  const held = await call('reserve', { quoteId: rechecked.flow.quote.id })
  const bookingId = held.flow.booking.id
  tick(90_000)
  assert.equal((await call('checkout', { bookingId })).flow.booking.status, 'expired')
  assert.equal((await call('status', { bookingId })).booking.status, 'expired')
  assert.equal(writes(), 4)
  await select(call)
  tick(300_000)
  const current = (await call('catalog')).flow.snapshot
  assert.equal((await check(call, current)).problem, 'expired')
})

test('decline releases held seats; a lost reply is resolved by status after restart', async () => {
  const { call, restart, writes } = setup()
  const declined = await reserve(call, 'late')
  const rejection = await call('checkout', { bookingId: declined.flow.booking.id })
  assert.equal(rejection.flow.booking.status, 'declined')
  assert.equal(rejection.flow.booking.tickets, undefined)
  const again = await select(call, 'late')
  assert.equal(again.seats.find(seat => seat.id === '3-3').available, true)

  const booked = await reserve(call, 'premiere')
  const bookingId = booked.flow.booking.id
  const count = writes()
  await assert.rejects(call('checkout', { bookingId }), /response was lost/)
  const after = await restart()('status', { bookingId })
  assert.equal(after.booking.status, 'paid')
  assert.equal(after.booking.tickets.length, 2)
  assert.equal(writes(), count + 1)

  const otherWindow = restart()
  await select(otherWindow, 'evening')
  const recovered = await call('status', { bookingId })
  assert.equal(recovered.flow.snapshot.show.id, 'evening')
  assert.equal(recovered.flow.booking, null)
  assert.equal(recovered.booking.id, bookingId)
  assert.deepEqual(recovered.booking.tickets, after.booking.tickets)
})

test('declined attempts cannot evict sold seats from an upcoming screening', async () => {
  const { call } = setup()
  const held = await reserve(call, 'evening')
  await call('checkout', { bookingId: held.flow.booking.id })
  for (let count = 0; count < 21; count += 1) {
    const later = await reserve(call, 'late')
    await call('checkout', { bookingId: later.flow.booking.id })
  }
  const evening = await select(call, 'evening')
  assert.equal(evening.seats.find(seat => seat.id === '3-3').available, false)
  assert.equal(evening.seats.find(seat => seat.id === '3-4').available, false)
})

test('select rejects an expired timeslot instead of opening the following day', async () => {
  const { call, tick, writes } = setup()
  tick((9 * 60 + 30) * 60_000 - 1000)
  const catalog = await call('catalog')
  const { startsAt } = catalog.screenings.find(show => show.id === 'evening')
  tick(2000)
  const result = await call('select', { screeningId: 'evening', startsAt, revision: catalog.revision })
  assert.equal(result.problem, 'showMoved')
  assert.equal(result.flow, null)
  assert.equal(result.screenings.find(show => show.id === 'evening').startsAt, startsAt + 86_400_000)
  assert.equal(writes(), 0)
})
