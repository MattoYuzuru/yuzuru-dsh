// Local service objectives in ms. Measure user-visible delivery separately
// from internal model streaming and job admission. Nothing is persisted.
export const TARGETS = Object.freeze({
  local: 150, localReceipt: 150, form: 5000, firstText: 3500, silence: 15000,
  webSearch: 5000, webFetch: 4000,
  calculation: 4000, historyAnswer: 4500, cardReply: 4000,
  handoff: 5500, queue: 2500, lane: 45000, synthesis: 20000, research: 90000, parallelCalculation: 15000,
});
