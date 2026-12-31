/**
 * dsh-session-reset client entry: an "编辑" action on every durable user message
 * row. Clicking it opens an inline editor in place of that message inside the
 * conversation flow (not a modal); on submit it builds on the harness's own
 * session-fork capability: branch the session at the previous assistant
 * reply of that input, send the edited text as the new branch's prompt,
 * switch the view to the branch, and archive the source session so the
 * branch replaces the current session.
 *
 * The component asks for nothing beyond the `slots`, `sessions` services and
 * React (the same modules official client plugins require). The fork-point
 * lookup goes to the harness web server via the same relative-URL resolution
 * official client plugins use (no Origin is sent by the renderer, which the
 * host's loopback admission accepts).
 */
(function () {
  'use strict'
  window.__ModuleLoader__.load({
    id: '@wengyirong/dsh-session-reset',
    factory(require) {
      const React = require('react')
      const h = React.createElement

      /**
       * Resolve a logical plugin URL against the document base. Copied from
       * the official client plugins: under the desktop `dsh-app://app/` scheme
       * the pathname is `/` and the logical URL is returned unchanged, which
       * lands on the harness web server's loopback listener.
       */
      function defaultBase() {
        return globalThis.document?.baseURI
      }
      function resolveRequestUrl(logical, base = defaultBase()) {
        if (base === undefined) return logical
        try {
          const url = new URL(logical.replace(/^\/+/u, ''), base)
          return `${url.pathname}${url.search}`
        } catch {
          return logical
        }
      }

      const BUTTON_STYLE = {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 'calc(28px + var(--dsh-content-font-delta, 0px))',
        height: 'calc(28px + var(--dsh-content-font-delta, 0px))',
        padding: '6px',
        border: 'none',
        borderRadius: 'var(--dsw-radius-sm)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-tertiary)',
        cursor: 'pointer',
      }
      const BUTTON_DISABLED_STYLE = {
        cursor: 'default',
        opacity: 0.4,
      }

      /** The pencil glyph shown inside the action button. */
      function EditIcon() {
        return h(
          'svg',
          {
            viewBox: '0 0 24 24',
            width: 'calc(16px + var(--dsh-content-font-delta, 0px))',
            height: 'calc(16px + var(--dsh-content-font-delta, 0px))',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.8,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': true,
            style: { flex: 'none', display: 'block' },
          },
          h('path', { d: 'M4.5 19.5l.9-4.4L16.6 3.9a1.9 1.9 0 0 1 2.7 0l.8.8a1.9 1.9 0 0 1 0 2.7L8.9 18.6l-4.4.9Z' }),
          h('path', { d: 'M14.6 5.9l3.5 3.5' }),
        )
      }

      /** Small circled "i" preceding the inline editor's hint. */
      function InfoIcon() {
        return h(
          'svg',
          { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
          h('circle', { cx: 8, cy: 8, r: 6.4, stroke: 'currentColor', strokeWidth: 1.2 }),
          h('path', { d: 'M8 7.3v3.9', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
          h('circle', { cx: 8, cy: 5, r: 0.85, fill: 'currentColor' }),
        )
      }

      // ---------------------------------------------------------------------
      // Shared edit state. The pencil lives in the action row under the
      // bubble; the inline editor lives in the message-source chain seat above
      // the bubble. Both are separate slot components, so they talk through
      // this tiny external store instead of a render-prop chain.
      // ---------------------------------------------------------------------
      const EMPTY_EDIT = {
        sessionId: null,
        messageId: null,
        draft: '',
        pending: false,
        feedback: null,
      }

      function createStore(initial) {
        let value = initial
        const listeners = new Set()
        return {
          getSnapshot: () => value,
          subscribe: (listener) => {
            listeners.add(listener)
            return () => { listeners.delete(listener) }
          },
          set: (next) => {
            if (next === value) return
            value = next
            for (const listener of [...listeners]) listener()
          },
        }
      }

      const editStore = createStore(EMPTY_EDIT)

      // ---------------------------------------------------------------------
      // Session-reset branches. The harness marks a forked session as seeded
      // and Chat draws an "inherited history above" divider at the fork
      // boundary. For a reset, that inherited prefix is simply the earlier
      // part of the same conversation, so hide the divider in branches this
      // plugin created (other forks keep the harness default). The list of
      // created child session ids lives in localStorage so the divider stays
      // hidden after a reload; branches are marked through the chat flow
      // element holding their rows, never through host-owned class names.
      // ---------------------------------------------------------------------
      const FORKED_STORAGE_KEY = 'dsh-session-reset:forked-sessions'
      const FLOW_MARK_ATTR = 'data-dsh-session-reset'
      const forkedInMemory = new Set()

      function readForkedIds() {
        try {
          const raw = globalThis.localStorage?.getItem(FORKED_STORAGE_KEY)
          if (raw === null || raw === undefined) return []
          const parsed = JSON.parse(raw)
          return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : []
        } catch {
          return []
        }
      }

      function isResetBranch(sessionId) {
        if (typeof sessionId !== 'string' || sessionId === '') return false
        if (forkedInMemory.has(sessionId)) return true
        return readForkedIds().includes(sessionId)
      }

      function rememberResetBranch(childId) {
        if (typeof childId !== 'string' || childId === '') return
        forkedInMemory.add(childId)
        try {
          const ids = readForkedIds()
          if (ids.includes(childId)) return
          ids.push(childId)
          globalThis.localStorage?.setItem(FORKED_STORAGE_KEY, JSON.stringify(ids.slice(-200)))
        } catch {
          /* storage unavailable: the in-memory set still covers this page */
        }
      }

      // Several user rows can share one chat flow (and virtualized rows mount
      // and unmount as they scroll); count the live marks per flow element.
      const flowMarks = new WeakMap()

      function markResetFlow(flow) {
        const count = flowMarks.get(flow) ?? 0
        flowMarks.set(flow, count + 1)
        if (count === 0) {
          try { flow.setAttribute(FLOW_MARK_ATTR, '1') } catch { /* detached node */ }
        }
      }

      function unmarkResetFlow(flow) {
        const count = flowMarks.get(flow) ?? 0
        if (count <= 1) {
          flowMarks.delete(flow)
          try { flow.removeAttribute(FLOW_MARK_ATTR) } catch { /* detached node */ }
        } else {
          flowMarks.set(flow, count - 1)
        }
      }

      /** Subscribe a component to a store snapshot. */
      function useStoreValue(store) {
        const [value, setValue] = React.useState(() => store.getSnapshot())
        React.useEffect(() => {
          const read = () => setValue(store.getSnapshot())
          const unsubscribe = store.subscribe(read)
          read()
          return unsubscribe
        }, [store])
        return value
      }

      // ---------------------------------------------------------------------
      // Chat snapshot lookup: the source chain seat hands us the durable
      // message source object, and the Chat snapshot maps it to the messageId
      // and text the action row already knows.
      // ---------------------------------------------------------------------
      const EMPTY_CHAT_SNAPSHOT = {
        nodes: new Map(),
        timeline: { turnOrder: [], turns: new Map() },
      }
      const EMPTY_CHAT_SOURCE = {
        getSnapshot: () => EMPTY_CHAT_SNAPSHOT,
        subscribe: () => () => {},
      }
      const chatSourceByBinding = new WeakMap()
      const messageIndexBySnapshot = new WeakMap()

      /** Map one durable message source object to its durable messageId. */
      function messageIdOfSource(snapshot, source) {
        if (snapshot === null || snapshot === undefined || source === null || source === undefined) return undefined
        let index = messageIndexBySnapshot.get(snapshot)
        if (index === undefined) {
          index = new Map()
          try {
            for (const node of snapshot.nodes.values()) {
              if (node !== null && node !== undefined && node.kind === 'user'
                && node.data !== null && node.data !== undefined && node.data.source !== undefined) {
                index.set(node.data.source, node.data.messageId)
              }
            }
          } catch {
            /* tolerate an unexpected snapshot shape */
          }
          messageIndexBySnapshot.set(snapshot, index)
        }
        return index.get(source)
      }

      // ---------------------------------------------------------------------
      // Inline editor styles. The editor renders inside the user row's
      // message-source anchor (`[data-slot="conversation.chat.user.before"]`,
      // display: contents), so :has() lets us hide the original bubble and
      // action row while editing without touching the host's hashed classes.
      // ---------------------------------------------------------------------
      const STYLE_ID = 'dsh-session-reset-inline-style'
      const INLINE_CSS = `
.dsr-inline-editor {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
  max-width: min(calc(var(--dsh-chat-content-width, 748px) * 0.702), 82%);
  padding: 12px 16px 10px;
  border-radius: var(--dsw-radius-xl, 16px);
  background: var(--dsw-specific-bubble, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-label-primary);
  font-size: var(--dsh-content-font-size, 14px);
  line-height: calc(22px + var(--dsh-content-font-delta, 0px));
}
:has(> [data-slot="conversation.chat.user.before"] > .dsr-inline-editor) > :not([data-slot="conversation.chat.user.before"]) {
  display: none !important;
}
.dsr-inline-input {
  display: block;
  box-sizing: border-box;
  width: 100%;
  min-height: calc(22px + var(--dsh-content-font-delta, 0px));
  max-height: 40vh;
  margin: 0;
  padding: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: inherit;
  font: inherit;
  line-height: inherit;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  resize: none;
  overflow-y: auto;
}
.dsr-inline-error {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-state-error-primary, #d93025);
}
.dsr-inline-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.dsr-inline-hint {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--dsw-alias-label-tertiary);
  font-size: 13px;
  line-height: 20px;
}
.dsr-inline-hint svg {
  flex: none;
  display: block;
  width: 14px;
  height: 14px;
}
.dsr-inline-buttons {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
  margin-left: auto;
}
.dsr-inline-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 32px;
  padding: 0 16px;
  border: 0;
  border-radius: var(--dsw-radius-sm, 8px);
  font: inherit;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  transition: background-color 120ms ease, opacity 120ms ease, filter 120ms ease;
}
.dsr-inline-btn:disabled {
  cursor: default;
  opacity: 0.45;
}
.dsr-inline-cancel {
  background: var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.04));
  color: var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary));
}
.dsr-inline-cancel:not(:disabled):hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.07));
}
.dsr-inline-send {
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #1f1f1f));
  color: var(--dsw-alias-label-primary-foreground, #fff);
  font-weight: 500;
}
.dsr-inline-send:not(:disabled):hover {
  filter: brightness(1.08);
}
.dsr-inline-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d8cff));
  outline-offset: 2px;
}
/* Hide the harness "inherited history above" divider only inside chat flows
   belonging to a branch this plugin created (marked by EditAction). The
   class attribute carries the CSS-module local name plus a build hash. */
[${FLOW_MARK_ATTR}="1"] [class*="inheritedHistoryRow"] {
  display: none !important;
}
/* A fork cut inside a turn is closed by a synthetic turn/end {kind:'forked'}
   and would render as an empty completed-turn group ("已完成，用时 x 秒") at
   the seam. Hide groups that hold the inherited-history divider and nothing
   but turn chrome (process disclosure / turn tail). */
[${FLOW_MARK_ATTR}="1"] [data-chat-group-key]:has([data-chat-flow-kind="inherited-history"]):not(:has([data-chat-flow-kind]:not([data-chat-flow-kind="turn-process"]):not([data-chat-flow-kind="turn-tail"]):not([data-chat-flow-kind="inherited-history"]))) {
  display: none !important;
}
`

      function ensureInlineStyle() {
        if (typeof document === 'undefined' || document.head === null) return
        let style = document.getElementById(STYLE_ID)
        if (style === null) {
          style = document.createElement('style')
          style.id = STYLE_ID
          document.head.appendChild(style)
        }
        if (style.textContent !== INLINE_CSS) style.textContent = INLINE_CSS
      }

      /**
       * The in-place editor rendered above the user bubble slot. Focus and
       * grow with the draft; Esc cancels, Ctrl/Cmd+Enter sends.
       */
      function InlineEditor({ draft, pending, feedback, onChange, onCancel, onSubmit }) {
        const textarea = React.useRef(null)

        const resize = () => {
          const el = textarea.current
          if (el === null) return
          el.style.height = 'auto'
          const max = Math.max(120, Math.round(window.innerHeight * 0.4))
          el.style.height = Math.min(el.scrollHeight, max) + 'px'
        }

        React.useEffect(() => {
          const el = textarea.current
          if (el === null) return
          el.focus()
          el.setSelectionRange(el.value.length, el.value.length)
          resize()
        }, [])

        React.useEffect(() => {
          resize()
        }, [draft])

        const onKeyDown = (event) => {
          if (event.key === 'Escape' && !pending) {
            event.preventDefault()
            event.stopPropagation()
            onCancel()
            return
          }
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            if (!pending && draft.trim() !== '') onSubmit()
          }
        }

        const canSend = !pending && draft.trim() !== ''

        return h(
          'div',
          { className: 'dsr-inline-editor', role: 'group', 'aria-label': '编辑消息' },
          h('textarea', {
            ref: textarea,
            className: 'dsr-inline-input',
            'aria-label': '编辑后的消息内容',
            value: draft,
            rows: 1,
            readOnly: pending,
            onChange: (event) => onChange(event.target.value),
            onKeyDown,
          }),
          feedback === null
            ? null
            : h('div', { className: 'dsr-inline-error', role: 'alert' }, feedback),
          h(
            'div',
            { className: 'dsr-inline-footer' },
            h(
              'span',
              { className: 'dsr-inline-hint' },
              h(InfoIcon, null),
              '编辑后将保留此前的对话并重发；后续轮次改动的文件会回退，原会话归档',
            ),
            h(
              'span',
              { className: 'dsr-inline-buttons' },
              h('button', {
                type: 'button',
                className: 'dsr-inline-btn dsr-inline-cancel',
                disabled: pending,
                onClick: onCancel,
              }, '取消'),
              h('button', {
                type: 'button',
                className: 'dsr-inline-btn dsr-inline-send',
                disabled: !canSend,
                onClick: onSubmit,
              }, pending ? '发送中…' : '发送'),
            ),
          ),
        )
      }

      /** Used when the harness has no chat hook source for this row. */
      function useAbsentChat() {
        return undefined
      }

      /**
       * Message-source chain seat: every durable user row elects it, and it
       * renders the inline editor only for the row whose messageId is being
       * edited. The chain anchor is display: contents inside the user row, so
       * the editor lands exactly where the bubble was.
       */
      function InlineEditorSeat(props) {
        const state = useStoreValue(editStore)
        const useChat = typeof props.useChat === 'function' ? props.useChat : useAbsentChat
        const messageId = useChat((snapshot) => messageIdOfSource(snapshot, props.source))
        if (props.kind !== 'user'
          || state.messageId === null
          || state.sessionId !== props.sessionId
          || state.messageId !== messageId) {
          return null
        }
        return h(InlineEditor, {
          draft: state.draft,
          pending: state.pending,
          feedback: state.feedback,
          onChange: props.changeDraft,
          onCancel: props.cancelEdit,
          onSubmit: props.submitEdit,
        })
      }

      /**
       * The per-message edit control in the action row. `messageId` comes from
       * the slot owner (the durable user message row); the rest comes from
       * the slot injection.
       */
      function EditAction({ messageId, sessionId, beginEdit }) {
        const state = useStoreValue(editStore)
        const pending = state.pending
        const button = React.useRef(null)
        // In a branch this plugin created, mark its chat flow so the seeded
        // "inherited history" divider stays out of the reset conversation.
        // `data-chat-flow` sits both on every group's content box and on the
        // whole-scroll column that also holds the seeded divider group, so
        // climb to the outermost one.
        React.useEffect(() => {
          if (!isResetBranch(sessionId)) return undefined
          const el = button.current
          let flow = el !== null && el !== undefined && typeof el.closest === 'function'
            ? el.closest('[data-chat-flow]')
            : null
          if (flow === null || flow === undefined) return undefined
          while (flow.parentElement !== null && flow.parentElement !== undefined) {
            const outer = typeof flow.parentElement.closest === 'function'
              ? flow.parentElement.closest('[data-chat-flow]')
              : null
            if (outer === null || outer === undefined) break
            flow = outer
          }
          markResetFlow(flow)
          return () => unmarkResetFlow(flow)
        }, [sessionId])
        return h('button', {
          ref: button,
          type: 'button',
          disabled: pending,
          'aria-label': '编辑',
          title: '编辑',
          onClick: () => beginEdit(sessionId, messageId),
          style: pending ? Object.assign({}, BUTTON_STYLE, BUTTON_DISABLED_STYLE) : BUTTON_STYLE,
        }, h(EditIcon, null))
      }

      /** Human-readable failure text for a rejected fork/resend. */
      function failureText(error) {
        const message = String(error?.message ?? '')
        if (message.indexOf('resend-failed:') === 0) {
          return '已创建分支，但发送失败（' + message.slice('resend-failed:'.length) + '）；请在新会话输入框手动发送。'
        }
        if (message.includes('rollback')) return '文件回退失败，未发送修改后的消息，请稍后重试'
        if (message.includes('fork-unavailable')) return '这条输入之前没有可用的回复，无法基于它创建分支'
        if (message.includes('message-not-found')) return '该消息已不在当前会话中，请刷新后重试'
        if (message.includes('not-a-user-message')) return '只能修改用户自己发送的消息'
        if (message.includes('session-not-found')) return '会话不存在或已关闭，请刷新后重试'
        if (message.includes('not-trusted')) return '请求来源未被允许'
        return '创建分支并重发失败，请稍后重试'
      }

      function apply(ctx) {
        ensureInlineStyle()
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
        const clientService = (name) => {
          try { return ctx.get?.(name) ?? ctx[name] } catch { return undefined }
        }

        const requestForkPoint = (sessionId, messageId) => fetch(
          resolveRequestUrl('/plugins/dsh-session-reset/fork-point?sessionId=' + encodeURIComponent(sessionId)
            + '&messageId=' + encodeURIComponent(messageId)),
          { credentials: 'same-origin' },
        ).then((response) => {
          if (!response.ok) {
            return response.json().catch(() => ({})).then((payload) => {
              const error = new Error(payload?.error ?? `fork-point failed (${response.status})`)
              throw error
            })
          }
          return response.json()
        })

        /**
         * Ask the host to restore the files changed by the discarded turns to
         * their fork-point state. Called after the fork exists (so the child
         * can be linked to the source lineage) and before the edited text is
         * sent.
         */
        const requestRollback = (sessionId, messageId, childId) => fetch(
          resolveRequestUrl('/plugins/dsh-session-reset/rollback'),
          {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId, messageId, childId }),
          },
        ).then((response) => {
          if (!response.ok) {
            return response.json().catch(() => ({})).then((payload) => {
              throw new Error(payload?.error ?? `rollback failed (${response.status})`)
            })
          }
          return response.json()
        })

        /**
         * Build on the harness's own fork capability: branch the session at
         * the previous assistant reply of the edited input, restore files
         * changed by the discarded turns, send the edited text as the new
         * branch's prompt, switch to the branch, and archive the source so the
         * branch replaces the current session.
         */
        const forkResend = async (sessionId, messageId, text) => {
          const point = await requestForkPoint(sessionId, messageId)
          if (typeof point?.atSeq !== 'number') throw new Error('fork-unavailable')
          const childId = await ctx.sessions.fork({ sessionId, atSeq: point.atSeq, increaseTitle: false })
          // Restore files modified by the edited turn and everything after it
          // before the new branch sends its first prompt.
          let rollback
          try {
            rollback = await requestRollback(sessionId, messageId, childId)
          } catch (error) {
            try {
              const workspaces = clientService('workspaces')
              if (workspaces !== undefined && typeof workspaces.archiveSession === 'function') {
                await workspaces.archiveSession(childId)
              }
            } catch { /* cleanup of the unused branch is best effort */ }
            throw error?.message === 'rollback-failed' || String(error?.message ?? '').includes('rollback')
              ? new Error('rollback-failed')
              : error
          }
          if (Array.isArray(rollback?.failed) && rollback.failed.length > 0) {
            console.warn('[session-reset] some files could not be rolled back:', rollback.failed)
          }
          // Record the child before anything opens it, so its chat view
          // already knows to hide the inherited-history divider on mount.
          rememberResetBranch(childId)
          let reference
          try {
            reference = ctx.sessions.retain(childId, { source: 'controllerOperation' })
            const binding = await reference.ready
            const result = await binding.session.prompt([{ type: 'text', text }], 'queue')
            if (result !== undefined && result !== null && result.ok === false) {
              const code = result.error?.code ?? result.error?.message ?? 'unknown'
              throw new Error('resend-failed:' + String(code))
            }
          } catch (error) {
            try { reference?.release?.() } catch { /* already released */ }
            throw error
          }
          // Show the branch as the current conversation; the source is archived
          // so the branch visibly takes its place in the sidebar.
          const uiWorkspace = clientService('uiWorkspace')
          if (uiWorkspace !== undefined && typeof uiWorkspace.openSession === 'function') {
            try { uiWorkspace.openSession(childId) } catch (error) { console.warn('[session-reset] open forked session failed:', error) }
          }
          const workspaces = clientService('workspaces')
          if (workspaces !== undefined && typeof workspaces.archiveSession === 'function') {
            try { await workspaces.archiveSession(sessionId) } catch (error) { console.warn('[session-reset] archive source session failed:', error) }
          }
          // The opened view retains the child on its own after a beat.
          await sleep(1200)
          try { reference.release() } catch { /* view owns it now */ }
          return { ok: true, childId }
        }

        // Read the current text of one durable user message off the live window.
        const originalText = (sessionId, messageId) => {
          try {
            const entries = ctx.sessions?.binding?.(sessionId)?.eventSource.getSnapshot().entries ?? []
            for (let i = entries.length - 1; i >= 0; i--) {
              const event = entries[i]?.event
              if (event === undefined || event.type !== 'user/message') continue
              if (event.data?.id !== messageId) continue
              const blocks = Array.isArray(event.data.content) ? event.data.content : []
              return blocks
                .filter((block) => block?.type === 'text' && typeof block.text === 'string')
                .map((block) => block.text)
                .join('\n')
            }
          } catch {
            /* fall through to an empty editor */
          }
          return ''
        }

        /** Live Chat snapshot source for one Session; stable per Session binding. */
        const chatSourceOf = (sessionId) => {
          try {
            const binding = ctx.sessions?.binding?.(sessionId)
            if (binding === undefined || binding === null) return EMPTY_CHAT_SOURCE
            const cached = chatSourceByBinding.get(binding)
            if (cached !== undefined) return cached
            const uiConversation = clientService('uiConversation')
            if (uiConversation === undefined || uiConversation === null) return EMPTY_CHAT_SOURCE
            const target = uiConversation.binding(binding).target('chat')
            if (target === undefined || target === null) return EMPTY_CHAT_SOURCE
            const source = {
              getSnapshot: () => target.getSnapshot() ?? EMPTY_CHAT_SNAPSHOT,
              subscribe: (listener) => target.subscribe(listener),
            }
            chatSourceByBinding.set(binding, source)
            return source
          } catch {
            return EMPTY_CHAT_SOURCE
          }
        }

        const beginEdit = (sessionId, messageId) => {
          const current = editStore.getSnapshot()
          if (current.pending) return
          editStore.set({
            sessionId,
            messageId,
            draft: originalText(sessionId, messageId),
            pending: false,
            feedback: null,
          })
        }

        const cancelEdit = () => {
          if (editStore.getSnapshot().pending) return
          editStore.set(EMPTY_EDIT)
        }

        const changeDraft = (text) => {
          const current = editStore.getSnapshot()
          if (current.pending || current.messageId === null || current.draft === text) return
          editStore.set(Object.assign({}, current, { draft: text, feedback: null }))
        }

        const submitEdit = () => {
          const current = editStore.getSnapshot()
          if (current.pending || current.sessionId === null || current.messageId === null) return
          const text = current.draft
          if (text.trim() === '') return
          const { sessionId, messageId } = current
          editStore.set(Object.assign({}, current, { pending: true, feedback: null }))
          Promise.resolve()
            .then(() => forkResend(sessionId, messageId, text))
            .then(() => {
              const now = editStore.getSnapshot()
              if (now.sessionId === sessionId && now.messageId === messageId) editStore.set(EMPTY_EDIT)
            })
            .catch((error) => {
              const now = editStore.getSnapshot()
              if (now.sessionId !== sessionId || now.messageId !== messageId) return
              editStore.set(Object.assign({}, now, { pending: false, feedback: failureText(error) }))
            })
        }

        ctx.slots.inject('conversation.chat.user-actions', () => ctx.slots.register(
          {
            name: 'conversation.chat.user-actions',
            id: 'session-reset',
            order: 20,
            inject: (sessionId) => ({
              sessionId,
              beginEdit,
            }),
          },
          EditAction,
        ))

        ctx.slots.inject('conversation.chat.user.before', () => ctx.slots.register(
          {
            name: 'conversation.chat.user.before',
            id: 'session-reset-inline-editor',
            priority: 30,
            // A chain entry must route: claim durable user rows and decline
            // every other row kind.
            select: (owner) => (owner !== null && owner !== undefined && owner.kind === 'user' ? owner : null),
            inject: (sessionId) => ({
              sessionId,
              changeDraft,
              cancelEdit,
              submitEdit,
              hooks: { chat: chatSourceOf(sessionId) },
            }),
          },
          InlineEditorSeat,
        ))
      }

      return { inject: ['slots', 'sessions'], apply }
    },
  })
})()
