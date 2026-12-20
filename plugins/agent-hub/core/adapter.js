/**
 * DeepSeek Harness 0.3.0-rc.1 `LlmAdapter` implementation for Agent Hub.
 *
 * Implements the complete adapter contract required by `@deepseek-ai/dsh-llm`
 * and `@deepseek-ai/dsh-agent-loop`, including:
 *   - `providerInfo(provider)`
 *   - `providerRetryPolicy(provider)`
 *   - `imageRequestPricing(provider, model)`
 *   - `imageRequestTarget(provider, model, image)`
 *   - `listModels(provider)`
 *   - `resolveModel(provider, model, signal)`
 *   - `prepareCall(provider, model, signal)`  <-- critical for agent-loop!
 *   - `stream(options)`
 */

import { routeUiGuidance } from './prompt.js'
import { readModeStep, reviewContinuation, planReviewResult, unsupportedPlanRoute } from './mode-bridge.js'
import { disarmGoalRound, readGoalStep } from './goal-bridge.js'
import { StreamBlockWriter } from './stream-blocks.js'

const OPENAI_COMPAT_RETRY_POLICY = Object.freeze({
  mode: 'normal',
  maxRetries: 2,
  retryableCodes: Object.freeze(['RATE_LIMIT', 'SERVER', 'TRANSPORT']),
  initialDelayMs: 500,
  maxDelayMs: 10_000,
  jitterRatio: 0.1,
})

const NO_RETRY_POLICY = Object.freeze({
  mode: 'normal',
  maxRetries: 0,
  retryableCodes: Object.freeze(['TRANSPORT']),
  initialDelayMs: 500,
  maxDelayMs: 10_000,
  jitterRatio: 0.1,
})

export class HubLlmAdapter {
  /**
   * @param {object} config - Normalized provider config.
   * @param {object} driver - Concrete driver instance (AcpDriver, ClaudeCodeDriver, CodexDriver, OpenAiCompatDriver, CliExecDriver).
   * @param {() => string} getDelegationPreamble - Returns optional delegation guidance for external orchestrators.
   */
  constructor(config, driver, getDelegationPreamble) {
    this.config = config
    this.driver = driver
    this.getDelegationPreamble = getDelegationPreamble
  }

  providerInfo(provider) {
    return { id: provider, name: this.config.displayName }
  }

  /**
   * External CLI/ACP agents may have already taken side-effecting tool actions,
   * so never auto-retry those. OpenAI-compat routes use conservative normal retries.
   */
  providerRetryPolicy() {
    if (this.config.driver === 'openai-compat') {
      return OPENAI_COMPAT_RETRY_POLICY
    }
    return NO_RETRY_POLICY
  }

  imageRequestPricing() {
    return undefined
  }

  imageRequestTarget(_provider, _model, image) {
    // Match DSH's default for adapters that preserve normalized images.
    const { width, height, bytes } = image
    return { width, height, maxImageBytes: bytes, imageTargetBytes: bytes }
  }

  async listModels() {
    return this.driver.listModels()
  }

  async resolveModel(provider, model, signal) {
    const resolved = await this.driver.resolveModel(model, signal)
    return { ...resolved, provider }
  }

  /**
   * Freeze model metadata and dispatch to this adapter generation, as required by
   * `LlmRuntime.prepareCall` and `dsh-agent-loop`.
   */
  async prepareCall(provider, model, signal) {
    const resolved = await this.resolveModel(provider, model, signal)
    return {
      model: resolved,
      stream: options => this.stream(options),
    }
  }

  async *stream(options) {
    if (this.config.driver !== 'codex' && this.config.driver !== 'openai-compat' && !options.signal?.aborted) {
      const mode = readModeStep(this.driver.ctx, options)
      const review = await planReviewResult(mode, options.messages)
      const continuation = reviewContinuation(mode, review)
      const goal = readGoalStep(this.driver.ctx, options)
      if (goal?.skipAutomaticRound) {
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (goal?.automatic && goal.triggerId) disarmGoalRound(this.driver.ctx, options, goal)
      const message = continuation.stop ?? (mode.planning || review ? unsupportedPlanRoute()
        : goal?.automatic && goal.triggerId ? 'Автоматическое продолжение цели приостановлено. Выберите маршрут с инструментами цели DSH.' : undefined)
      if (message) {
        const chunks = []
        const writer = new StreamBlockWriter(chunk => chunks.push(chunk))
        writer.text(message)
        writer.closeAll()
        yield* chunks
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
    }
    const preamble = this.config.driver === 'openai-compat'
      ? ''
      : (this.getDelegationPreamble?.(this.config.id, Boolean(routeUiGuidance(this.config, options.messages))) ?? '')
    yield* this.driver.stream(options, preamble)
  }
}
