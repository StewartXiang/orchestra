/**
 * Approval question queue and main-conversation routing.
 *
 * One queue exists per Session root. Questions are asked one at a time (so the
 * main page shows a single active card), new questions keep appending while a
 * card is open, and waiting is non-blocking for unrelated stages: the queue
 * owns no concurrency slot, so only the gate's own dependents wait.
 *
 * Resolution order for one queued question:
 *  1. the human answering the native user-question card on the main agent;
 *  2. `orchestra_questions` answering it (used when the caller is a delegated
 *     agent and the root is not inside the tool call);
 *  3. the approval's `onTimeout` policy once its deadline passes.
 * @module dsh-orchestra/questions
 */

import { randomUUID } from 'node:crypto'

/**
 * Find the Session-root Agent that owns a caller.
 * @param {any} ctx
 * @param {any} agent
 * @returns {any} the root when the registry can identify it, else the caller.
 */
export function rootAgentOf(ctx, agent) {
  const agents = ctx?.get?.('agents')
  if (agent === undefined || agents === undefined) return agent
  try {
    const roots = agents.roots?.() ?? []
    for (const root of roots) {
      if (root.id === agent.id) return root
      if (agents.isOwnedBy?.(agent.id, root) === true) return root
    }
  } catch {
    // Registry introspection is best-effort; the caller remains a valid target.
  }
  return agent
}

/** @param {any} agent */
export function sessionIdOf(agent) {
  return agent?.sessionId ?? agent?.session?.id
}

/**
 * FIFO, per-root approval questions with a single active human ask.
 */
export class QuestionQueue {
  /**
   * @param {object} options
   * @param {any} options.ctx Host context (userQuestions, logger)
   * @param {number} [options.maxQueued] cap on unsettled questions per Session
   */
  constructor(options) {
    this.ctx = options.ctx
    this.maxQueued = options.maxQueued ?? 16
    /** @type {Map<string, {entries: any[], settled: any[], pumping: boolean}>} */
    this.sessions = new Map()
    /** @type {Set<(error: Error) => void>} */
    this.pending = new Set()
    this.closed = false
  }

  /** @param {string} sessionId */
  state(sessionId) {
    let state = this.sessions.get(sessionId)
    if (state === undefined) {
      state = { entries: [], settled: [], pumping: false }
      this.sessions.set(sessionId, state)
    }
    return state
  }

  /**
   * Enqueue one approval question and wait for its decision.
   * @param {object} question
   * @param {string} question.sessionId root Session id
   * @param {any} question.root root Agent (the page that renders the card)
   * @param {any} question.caller the Agent running the tool call
   * @param {any} [question.callId] tool call id the card attaches to
   * @param {string} question.pipeline
   * @param {string} question.stage
   * @param {string} question.message
   * @param {string} [question.context]
   * @param {number} question.timeoutMs
   * @param {'reject'|'approve'} question.onTimeout
   * @param {AbortSignal} [question.signal]
   * @returns {Promise<{approved: boolean, decidedBy: string, reason?: string, id: string}>}
   */
  ask(question) {
    if (this.closed) return Promise.reject(new Error('orchestra: the approval queue is closed'))
    const state = this.state(question.sessionId)
    if (state.entries.filter((entry) => entry.status !== 'settled').length >= this.maxQueued) {
      return Promise.reject(new Error(`orchestra: the approval queue already holds ${this.maxQueued} unanswered questions for this session`))
    }
    const entry = {
      id: randomUUID().slice(0, 8),
      sessionId: question.sessionId,
      root: question.root,
      caller: question.caller,
      callId: question.callId,
      pipeline: question.pipeline,
      stage: question.stage,
      message: question.message,
      context: question.context,
      timeoutMs: question.timeoutMs,
      onTimeout: question.onTimeout,
      signal: question.signal,
      createdAt: Date.now(),
      deadlineAt: Date.now() + question.timeoutMs,
      status: 'queued',
      decision: undefined,
      resolve: undefined,
      waiter: undefined,
    }
    const promise = new Promise((resolve) => {
      entry.resolve = resolve
    })
    this.pending.add(entry.resolve)
    this.state(entry.sessionId).entries.push(entry)
    this.#pump(entry.sessionId)
    return promise
  }

  /**
   * Answer one question by id; the id is stable for list/answer round trips.
   * @param {string} sessionId
   * @param {string} id
   * @param {boolean} approved
   * @param {{by?: string, reason?: string}} [options]
   * @returns {{accepted: boolean, reason?: string}}
   */
  answer(sessionId, id, approved, options = {}) {
    const state = this.state(sessionId)
    const entry = state.entries.find((candidate) => candidate.id === id)
    if (entry === undefined) return { accepted: false, reason: `unknown question ${JSON.stringify(id)}` }
    if (entry.status === 'settled') return { accepted: false, reason: `question ${JSON.stringify(id)} is already settled` }
    const decision = {
      approved,
      decidedBy: options.by ?? 'agent',
      reason: options.reason,
      id: entry.id,
    }
    if (entry.waiter !== undefined) {
      entry.waiter(decision)
      return { accepted: true }
    }
    if (entry.callId !== undefined) {
      const userQuestions = this.ctx?.get?.('userQuestions')
      try {
        const settled = userQuestions?.answer?.(entry.root, entry.callId, {
          answers: [
            {
              id: 'orchestra-approval',
              selected: [approved ? 'Approve' : 'Reject'],
              ...(options.reason === undefined ? {} : { custom: options.reason }),
            },
          ],
        })
        if (settled === true) return { accepted: true }
      } catch (error) {
        return { accepted: false, reason: error instanceof Error ? error.message : String(error) }
      }
    }
    return { accepted: false, reason: 'the question is not currently waiting for an agent answer' }
  }

  /**
   * Snapshot the queue for one root Session, newest last.
   * @param {string} sessionId
   */
  list(sessionId) {
    const state = this.state(sessionId)
    const view = (entry) => ({
      id: entry.id,
      pipeline: entry.pipeline,
      stage: entry.stage,
      status: entry.status,
      message: entry.message,
      createdAt: entry.createdAt,
      expiresAt: entry.deadlineAt,
      decision: entry.decision?.approved === undefined ? undefined : entry.decision.approved ? 'approve' : 'reject',
      decidedBy: entry.decision?.decidedBy,
      reason: entry.decision?.reason,
    })
    return [...state.entries.map(view), ...state.settled.map(view)].filter(Boolean)
  }

  /** Settle every waiting question with its timeout policy, e.g. on unload. */
  close() {
    this.closed = true
    this.pending.clear()
    for (const state of this.sessions.values()) {
      for (const entry of state.entries) {
        if (entry.status === 'settled') continue
        entry.status = 'settled'
        entry.decision = { approved: entry.onTimeout === 'approve', decidedBy: 'queue-closed', id: entry.id }
        entry.waiter?.(entry.decision)
        entry.resolve?.(entry.decision)
      }
      state.entries = []
    }
  }

  /** @param {string} sessionId */
  #pump(sessionId) {
    const state = this.state(sessionId)
    if (state.pumping || this.closed) return
    state.pumping = true
    void (async () => {
      try {
        for (;;) {
          const entry = state.entries.find((candidate) => candidate.status === 'queued')
          if (entry === undefined) break
          if (entry.deadlineAt <= Date.now()) {
            this.#settle(entry, { approved: entry.onTimeout === 'approve', decidedBy: `timeout:${entry.onTimeout}`, id: entry.id })
            continue
          }
          entry.status = 'asking'
          const decision = await this.#resolve(entry)
          this.#settle(entry, decision)
        }
      } finally {
        state.pumping = false
      }
    })()
  }

  /** @param {any} entry */
  #settle(entry, decision) {
    if (entry.status === 'settled') return
    entry.status = 'settled'
    entry.decision = decision
    const state = this.state(entry.sessionId)
    const index = state.entries.indexOf(entry)
    if (index >= 0) state.entries.splice(index, 1)
    state.settled.push(entry)
    if (state.settled.length > 20) state.settled.splice(0, state.settled.length - 20)
    this.pending.delete(entry.resolve)
    entry.resolve?.(decision)
  }

  /**
   * Resolve one active question, preferring the native card on the main page.
   * @param {any} entry
   */
  async #resolve(entry) {
    const remaining = () => Math.max(0, entry.deadlineAt - Date.now())
    const onAbort = () => ({ approved: entry.onTimeout === 'approve', decidedBy: 'cancelled', id: entry.id })
    if (entry.signal?.aborted) return onAbort()

    if (remaining() === 0) return { approved: entry.onTimeout === 'approve', decidedBy: `timeout:${entry.onTimeout}`, id: entry.id }

    const userQuestions = this.ctx?.get?.('userQuestions')
    if (userQuestions?.askTimed !== undefined) {
      try {
        const outcome = await userQuestions.askTimed(
          {
            agent: entry.root,
            questions: [
              {
                id: 'orchestra-approval',
                header: `Orchestra · ${entry.stage}`,
                question: entry.context === undefined ? entry.message : `${entry.message}\n\n${entry.context}`,
                options: [
                  { label: 'Approve', description: 'Continue the pipeline past this gate.' },
                  { label: 'Reject', description: 'Stop this pipeline branch at the gate.' },
                ],
              },
            ],
            signal: entry.signal,
          },
          entry.callId,
          remaining(),
        )
        if (outcome.pending === true) {
          return { approved: entry.onTimeout === 'approve', decidedBy: `timeout:${entry.onTimeout}`, id: entry.id }
        }
        const answer = outcome.answers?.find((item) => item.id === 'orchestra-approval')
        const selected = String(answer?.selected?.[0] ?? answer?.custom ?? '').toLowerCase()
        return {
          approved: selected.includes('approve') || selected.includes('yes'),
          decidedBy: 'user',
          reason: selected || undefined,
          id: entry.id,
        }
      } catch (error) {
        // A delegated caller has no human answerer of its own; fall through to
        // the main agent when it is a different, live agent.
        if (entry.root === undefined || entry.root.id === entry.caller?.id) {
          return { approved: entry.onTimeout === 'approve', decidedBy: `unavailable:${entry.onTimeout}`, id: entry.id }
        }
        this.ctx?.logger?.warn?.(`orchestra: native question unavailable (${error instanceof Error ? error.message : String(error)}); asking the main agent instead`)
      }
    }

    if (entry.root !== undefined) {
      const wake = this.#askMainAgent(entry)
      if (wake !== undefined) return wake
    }
    return { approved: entry.onTimeout === 'approve', decidedBy: `unavailable:${entry.onTimeout}`, id: entry.id }
  }

  /**
   * Wake the main agent with the queued question and wait for
   * `orchestra_questions` to answer it or for the deadline.
   * @param {any} entry
   */
  #askMainAgent(entry) {
    const root = entry.root
    if (typeof root.followup !== 'function') return undefined
    const text = [
      `Approval needed for Orchestra pipeline "${entry.pipeline}", stage "${entry.stage}".`,
      entry.message,
      ...(entry.context === undefined ? [] : ['', entry.context]),
      '',
      `Answer with the orchestra_questions tool: {"action": "answer", "id": "${entry.id}", "decision": "approve" | "reject", "reason": "..."}.`,
      'Other stages keep running while this question waits.',
    ].join('\n')
    try {
      root.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      })
    } catch (error) {
      this.ctx?.logger?.warn?.(`orchestra: cannot wake the main agent for approval: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
    return new Promise((resolve) => {
      let done = false
      /** @type {ReturnType<typeof setTimeout>} */
      let timer
      const finish = (decision) => {
        if (done) return
        done = true
        clearTimeout(timer)
        entry.signal?.removeEventListener('abort', abort)
        entry.waiter = undefined
        resolve(decision)
      }
      const abort = () => finish({ approved: entry.onTimeout === 'approve', decidedBy: 'cancelled', id: entry.id })
      entry.waiter = finish
      timer = setTimeout(
        () => finish({ approved: entry.onTimeout === 'approve', decidedBy: `timeout:${entry.onTimeout}`, id: entry.id }),
        Math.max(0, entry.deadlineAt - Date.now()),
      )
      timer.unref?.()
      if (entry.signal?.aborted) abort()
      else entry.signal?.addEventListener('abort', abort, { once: true })
    })
  }
}
