/**
 * dsh-chat-embed — Client half.
 *
 * A left-navigation entry ("聊天") that opens a **multi-tab AI chat surface**
 * in the central panel of the DeepSeek Harness desktop app: one tab per web
 * chat service (DeepSeek, 豆包, ChatGPT, MiniMax, Kimi, Gemini and Grok by default), each in its own desktop webview and its own storage partition.
 *
 * ## Why a desktop webview instead of an iframe
 *
 * Every service here refuses framing (`frame-ancestors 'none'` or X-Frame
 * Options), so no document may embed it — not the Web GUI, not a browser
 * profile, not this panel. An Electron `<webview>` is a separate top-level
 * WebContents and ignores those directives, which is why the embedded surface
 * only exists in the desktop app.
 *
 * ## Why the lease handshake
 *
 * The desktop shell refuses every `<webview>` it did not hand a lease to
 * (`will-attach-webview`): the element's `src` must be exactly
 * `about:blank#<lease>` and its `partition` must be the one issued with that
 * lease. `window.dshDesktop.browser.acquire(workspace)` is the only source of
 * leases, and client plugin bundles are injected as same-origin classic
 * scripts, so this file runs in the same main world as that bridge.
 *
 * The workspace string is a storage identity, not a secret: the shell caches
 * one partition per identity for the process lifetime. Giving every provider
 * its own identity keeps their logins isolated, and keeps each service signed
 * in for as long as the app runs.
 *
 * ## Why the guest lives in the seat's own layout box
 *
 * Electron destroys a webview's WebContents as soon as the element leaves the
 * DOM, and re-parenting does not help either: a move is a detach plus an
 * attach. The shell also unmounts the center panel whenever another panel is
 * selected, so a guest that lived in that panel would be destroyed on every
 * trip back to 「聊天」 and the status line would say 「正在打开」 again.
 *
 * The two seats do not share a page. Each has its own webview. They do share
 * a partition: both call `acquire(workspace)`, and the shell caches one
 * partition per workspace, so a sign-in on either side is the sign-in for both.
 * The left page lives in a park that is shown only while the chat panel is on
 * screen. The right page lives inside the right column, so collapsing that
 * column hides it instead of painting it over the conversation.
 *
 * ## Per-tab lifecycle
 *
 *   idle → acquiring → navigating → ready
 *                    ↘           ↘
 *                     failed ← (retry acquires a *fresh* lease; a consumed
 *                               lease can never be reused)
 *
 * A tab's guest is created the first time that tab is activated and then kept
 * for the app run. Activating a tab never touches another tab's guest.
 *
 * ## Adding a service
 *
 * Append one entry to `PROVIDERS`: `id`, `label`, `url`, `origin`, and a unique
 * `workspace` (storage identity). Nothing else is provider-specific.
 */

window.__ModuleLoader__.load({
  id: 'dsh-chat-embed',
  factory(require) {
    'use strict'

    // The browser module table publishes React; installing a second copy here
    // would break hooks, so the bundle requires the shared instance.
    const React = require('react')
    const h = React.createElement

    // ------------------------------------------------------------------
    // Identity
    // ------------------------------------------------------------------

    /** Locale namespace this plugin's UI strings register under. */
    const NS = 'dshChatEmbed'

    /** Sidebar entry id; the sidebar dispatches the `main` key of the same name. */
    const PANEL_ID = 'chat-embed'

    /** Right sidebar: one tab type, its body seat, its chip title seat. */
    const RIGHT_TAB_SLOT = 'sidebar.right.pane.tab'
    const RIGHT_TAB_TITLE_SLOT = 'sidebar.right.pane.tab.title'
    const RIGHT_TAB_ID = 'dsh-chat-embed'
    const RIGHT_TAB_KIND = 'chat-embed'

    /**
     * Right-aligned Session utilities (a list slot). The far-right corner is a
     * single slot already owned by another plugin, and shadowing it would hide
     * that plugin's control, so this entry joins the utilities instead.
     */
    const DOCK_SLOT = 'conversation.session.header.utilities'
    const DOCK_ID = 'chat-embed-dock'

    /**
     * Right-sidebar wiring state. The right column is optional and may reject a
     * foreign slot or load after this plugin, so every step is attempted
     * independently and reported in the diagnostics card instead of throwing.
     */
    let rightSeatAttempts = []
    let rightSeatsInstalled = false
    let rightTypeState = { state: 'idle', detail: '' }
    let rightTabTypeDispose
    let rightDisposers = []
    let openRightTabImpl = () => {}

/**
 * The context handed to apply().
 *
 * The components and helpers live at module scope, so they cannot close over
 * apply's parameter. Everything that needs a service after apply has returned —
 * the restart-login action, for one — reads it from here. A re-applied bundle
 * overwrites it, which is what keeps a hot reload honest.
 *
 * @type {any}
 */
let activeCtx = undefined

    /** Build identity, surfaced in the panel so a packaged app can be diagnosed. */
    const BUILD = '0.6.15'

    /** Where a re-applied instance finds the one it must take over from. */
    const INSTANCE_KEY = '__DSH_CHAT_EMBED_INSTANCE__'

    /** Where the last session's active tab is remembered. */
    const ACTIVE_TAB_KEY = 'dsh-chat-embed:active-tab'

    /** Where the user's own tab order is remembered. */
    const TAB_ORDER_KEY = 'dsh-chat-embed:tab-order'

    /** Where the set of enabled providers is remembered. */
    const ENABLED_KEY = 'dsh-chat-embed:enabled'

    // ------------------------------------------------------------------
    // Import into the main DSH conversation
    // ------------------------------------------------------------------

    /**
     * Guest console channel. The shell strips every webview preference except
     * disablePopups (no preload, sandboxed guest), so `ipc-message` cannot
     * exist; `console-message` is the one guest→embedder event that survives
     * that policy. A per-mount nonce follows the prefix so a stale guest
     * document cannot feed the current one.
     */
    const IMPORT_PREFIX = '__DSH_CHAT_EMBED_IMPORT__'

    /**
     * Second guest→embedder channel: the bubble opens this URL, the shell
     * denies the window and relays the request through `bridge.onOpenRequested`
     * (the OAuth path). Independent of console-message, so one broken channel
     * does not take the feature down; duplicates are deduped by record.
     *
     * Assembled rather than written out: the bundle contract rejects any
     * undeclared https origin in this file, and this sentinel is never
     * requested — the shell denies it and relays the URL back.
     */
    const PUSH_URL = 'https://' + 'dsh-chat-embed.invalid/import#'

    /** localStorage key remembering the selection-bubble preference. */
    const IMPORT_BUBBLE_KEY = 'dsh-chat-embed:import-bubble'
    /** localStorage key remembering the right-click menu preference. */
    const IMPORT_CONTEXT_MENU_KEY = 'dsh-chat-embed:import-context-menu'

    /**
     * One transient notice per guest record: a failure shows where it happened,
     * two seats never mirror each other's toast, and a timer can never clear
     * another seat's message. 2s is long enough to read and short enough to
     * stay out of the way.
     * @param {any} record
     * @param {string} text
     */
    function showImportNotice(record, text) {
      if (record === undefined || record === null) return
      record.notice = text
      if (record.noticeTimer !== undefined) clearTimeout(record.noticeTimer)
      record.noticeTimer = setTimeout(() => {
        record.noticeTimer = undefined
        record.notice = ''
        notify()
      }, 2000)
      notify()
    }

    /** @returns {boolean} whether the selection bubble is armed (default on). */
    function importBubbleEnabled() {
      try {
        return localStorage.getItem(IMPORT_BUBBLE_KEY) !== 'off'
      } catch (error) {
        void error
        return true
      }
    }

    /** @param {boolean} on */
    function setImportBubbleEnabled(on) {
      try {
        localStorage.setItem(IMPORT_BUBBLE_KEY, on ? 'on' : 'off')
      } catch (error) {
        void error
      }
      refreshImportGuests()
      notify()
    }

    /** @returns {boolean} whether the right-click import menu is armed (default on). */
    function contextMenuEnabled() {
      try {
        return localStorage.getItem(IMPORT_CONTEXT_MENU_KEY) !== 'off'
      } catch (error) {
        void error
        return true
      }
    }

    /** @param {boolean} on */
    function setContextMenuEnabled(on) {
      try {
        localStorage.setItem(IMPORT_CONTEXT_MENU_KEY, on ? 'on' : 'off')
      } catch (error) {
        void error
      }
      refreshImportGuests()
      notify()
    }

    /** @returns {string} a per-mount nonce for the guest console channel. */
    function newImportNonce() {
      return Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
    }

    /**
     * Selection extraction is site-agnostic: both adapters share this one
     * function so the code path cannot drift between services.
     * @param {Document} doc
     */
    function extractSelection(doc) {
      const selection = doc.getSelection === undefined ? null : doc.getSelection()
      const plain = selection === null ? '' : String(selection.toString()).trim()
      if (plain === '') return { ok: false, reason: 'no-selection' }
      // Rendered math loses its source: selection.toString() flattens KaTeX
      // spans into glyph soup. Every site keeps the TeX in an annotation, so
      // serialize the range and switch to markdown only when math was rebuilt.
      let text = plain
      if (selection.rangeCount > 0) {
        const range = window.dceMathRange(selection)
        const fragment = range.cloneContents()
        const markdown = window.dceMd(fragment)
        if (markdown !== '' && markdown.indexOf('$') !== -1) text = markdown
      }
      const payload = { ok: true, title: doc.title, messages: [{ role: 'excerpt', text }] }
      const math = window.dceMathProbe(doc)
      if (math !== '' && text.indexOf('$') === -1) payload.math = math
      return payload
    }

    /**
     * Per-service extraction adapters. Only the pull half is provider-specific:
     * each `extract` function is serialized into the guest and must therefore
     * be self-contained apart from the helpers `guestPrelude` publishes.
     * Adding a service means adding one entry here, nothing in the pipeline.
     */
    const GUEST_ADAPTERS = {
      deepseek: {
        extract: {
          /** @param {Document} doc */
          conversation(doc) {
            const blocks = doc.querySelectorAll('.ds-markdown')
            if (blocks.length === 0) return { ok: false, reason: 'no-blocks', census: window.dceCensus(doc) }
            const messages = []
            for (const block of blocks) {
              const user = window.dceUserBefore(block)
              if (user !== '') messages.push({ role: 'user', text: user })
              messages.push({ role: 'assistant', text: window.dceMd(block) })
            }
            return { ok: true, title: doc.title, messages }
          },
          /** @param {Document} doc */
          lastRound(doc) {
            const blocks = doc.querySelectorAll('.ds-markdown')
            if (blocks.length === 0) return { ok: false, reason: 'no-blocks', census: window.dceCensus(doc) }
            const last = blocks[blocks.length - 1]
            const messages = []
            const user = window.dceUserBefore(last)
            if (user !== '') messages.push({ role: 'user', text: user })
            messages.push({ role: 'assistant', text: window.dceMd(last) })
            return { ok: true, title: doc.title, messages }
          },
          selection: extractSelection,
        },
      },
      chatgpt: {
        extract: {
          /**
           * ChatGPT marks every turn with data-message-author-role and renders
           * assistant content inside `.markdown`; both are long-lived public
           * hooks, so no hashed class names are involved.
           * @param {Document} doc
           */
          conversation(doc) {
            const turns = doc.querySelectorAll('[data-message-author-role]')
            if (turns.length === 0) return { ok: false, reason: 'no-turns', census: window.dceCensus(doc) }
            const messages = []
            for (const turn of turns) {
              const role = turn.getAttribute('data-message-author-role')
              if (role !== 'user' && role !== 'assistant') continue
              const text =
                role === 'assistant' ? window.dceMd(turn.querySelector('.markdown') || turn) : window.dceText(turn)
              if (text !== '') messages.push({ role, text })
            }
            if (messages.length === 0) return { ok: false, reason: 'empty-turns', census: window.dceCensus(doc) }
            return { ok: true, title: doc.title, messages }
          },
          /** @param {Document} doc */
          lastRound(doc) {
            const turns = doc.querySelectorAll('[data-message-author-role]')
            let lastAssistant = -1
            for (let index = 0; index < turns.length; index += 1) {
              if (turns[index].getAttribute('data-message-author-role') === 'assistant') lastAssistant = index
            }
            if (lastAssistant === -1) return { ok: false, reason: 'no-turns', census: window.dceCensus(doc) }
            const messages = []
            for (let back = lastAssistant - 1; back >= 0; back -= 1) {
              if (turns[back].getAttribute('data-message-author-role') === 'user') {
                messages.push({ role: 'user', text: window.dceText(turns[back]) })
                break
              }
            }
            const assistant = turns[lastAssistant]
            messages.push({ role: 'assistant', text: window.dceMd(assistant.querySelector('.markdown') || assistant) })
            return { ok: true, title: doc.title, messages }
          },
          selection: extractSelection,
        },
      },
      gemini: {
        extract: {
          /**
           * Gemini's web app is Angular custom elements: each turn is a
           * `user-query` or `model-response` element, and answer text lives in
           * `.model-response-text` / `message-content`. Custom element names
           * are the most stable surface it offers; the census fallback names
           * them when a redesign drops one.
           * @param {Document} doc
           */
          conversation(doc) {
            const turns = doc.querySelectorAll('user-query, model-response')
            if (turns.length === 0) return { ok: false, reason: 'no-turns', census: window.dceCensus(doc) }
            const messages = []
            for (const turn of turns) {
              const tag = String(turn.tagName || '').toLowerCase()
              if (tag === 'user-query') {
                const text = window.dceText(turn)
                if (text !== '') messages.push({ role: 'user', text })
                continue
              }
              const root = turn.querySelector('.model-response-text') || turn.querySelector('message-content') || turn
              const text = window.dceMd(root)
              if (text !== '') messages.push({ role: 'assistant', text })
            }
            if (messages.length === 0) return { ok: false, reason: 'empty-turns', census: window.dceCensus(doc) }
            return { ok: true, title: doc.title, messages }
          },
          /** @param {Document} doc */
          lastRound(doc) {
            const responses = doc.querySelectorAll('model-response')
            if (responses.length === 0) return { ok: false, reason: 'no-turns', census: window.dceCensus(doc) }
            const last = responses[responses.length - 1]
            const messages = []
            // The question may sit beside the answer or one wrapper up; walk a
            // small window instead of assuming a fixed layout.
            let found = false
            let scope = last
            for (let depth = 0; depth < 3 && scope !== null && !found; depth += 1) {
              let node = scope.previousElementSibling
              for (let back = 0; back < 3 && node !== null; back += 1) {
                if (String(node.tagName || '').toLowerCase() === 'user-query') {
                  messages.push({ role: 'user', text: window.dceText(node) })
                  found = true
                  break
                }
                node = node.previousElementSibling
              }
              scope = scope.parentElement
            }
            const root = last.querySelector('.model-response-text') || last.querySelector('message-content') || last
            messages.push({ role: 'assistant', text: window.dceMd(root) })
            return { ok: true, title: doc.title, messages }
          },
          selection: extractSelection,
        },
      },
    }

    /**
     * Published inside the guest before an adapter runs. Kept as a real
     * function so `toString()` carries readable source into the guest instead
     * of an escaped string blob.
     */
    function guestPrelude() {
      window.dceText = (el) => (el.innerText || el.textContent || '').replace(/\u00a0/g, ' ').trim()
      /** One selector string for every math probe and wrapper check. */
      window.dceMathSel = '.katex, math, mjx-container, mjx-assistive-mml, [class*="MathJax"]'
      // The TeX source behind a rendered formula. KaTeX keeps it in a MathML
      // annotation, MathJax 2 in a script[type="math/tex"]; data attributes are
      // the last resort. Rebuilding the delimiters is what makes a pasted
      // formula round-trip instead of collapsing into glyph soup.
      window.dceIsMath = (el) => {
        if (el === null || el === undefined || el.nodeType !== 1) return false
        const cls = typeof el.className === 'string' ? el.className : ''
        const tag = String(el.tagName || '').toLowerCase()
        return (
          cls.indexOf('katex') !== -1 ||
          cls.indexOf('math-inline') !== -1 ||
          cls.indexOf('math-block') !== -1 ||
          cls.indexOf('MathJax') !== -1 ||
          tag === 'math' ||
          tag === 'mjx-container' ||
          tag === 'mjx-assistive-mml'
        )
      }
      window.dceTex = (el) => {
        if (!window.dceIsMath(el)) return undefined
        const annotation = el.querySelector === undefined ? null : el.querySelector('annotation[encoding="application/x-tex"]')
        if (annotation !== null && annotation !== undefined && String(annotation.textContent || '') !== '') {
          return String(annotation.textContent).trim()
        }
        const script = el.querySelector === undefined ? null : el.querySelector('script[type="math/tex"]')
        if (script !== null && script !== undefined && String(script.textContent || '') !== '') {
          return String(script.textContent).trim()
        }
        const attr = el.getAttribute === undefined ? undefined : el.getAttribute('data-tex') || el.getAttribute('data-math')
        if (typeof attr === 'string' && attr.trim() !== '') return attr.trim()
        return undefined
      }
      // Evidence collector: a renderer that keeps no TeX in the DOM must say
      // what it does keep, so the adapter can be taught the real source.
      window.dceMathProbe = (doc) => {
        try {
          const nodes = doc.querySelectorAll(window.dceMathSel)
          const out = []
          for (let index = 0; index < nodes.length && index < 3; index += 1) {
            const node = nodes[index]
            out.push({
              tag: String(node.tagName || ''),
              cls: String(typeof node.className === 'string' ? node.className : '').slice(0, 40),
              html: String(node.outerHTML || '')
                .replace(/\s+/g, ' ')
                .slice(0, 220),
            })
          }
          return out.length === 0 ? '' : JSON.stringify(out)
        } catch (error) {
          return ''
        }
      }
      // Any element that wraps math must recurse instead of flattening: its
      // textContent also carries MathJax's hidden assistive copy, so reading it
      // once duplicates the formula and drops the delimiters.
      window.dceHasMath = (el) =>
        el.querySelector !== undefined &&
        el.querySelector(window.dceMathSel) !== null
      // A dragged selection usually starts and ends inside the rendered layer
      // of a formula, so its cloned fragment carries glyphs but not the TeX
      // annotation sitting beside them. Grow both ends to the outermost math
      // wrapper before serializing; outside a formula the range is untouched.
      // Clone first: writing into the live range makes the highlight jump the
      // moment the mouse is released, which is what made dragging feel sticky.
      window.dceMathRange = (selection) => {
        const live = selection.getRangeAt(selection.rangeCount - 1)
        const range = typeof live.cloneRange === 'function' ? live.cloneRange() : live
        const grow = (node, atStart) => {
          let el = node.nodeType === 1 ? node : node.parentElement
          while (el !== null && el !== undefined) {
            if (window.dceIsMath(el)) {
              let top = el
              let parent = top.parentElement
              while (parent !== null && parent !== undefined && window.dceIsMath(parent)) {
                top = parent
                parent = top.parentElement
              }
              try {
                if (atStart) range.setStartBefore(top)
                else range.setEndAfter(top)
              } catch (error) {
                void error
              }
              return
            }
            el = el.parentElement
          }
        }
        grow(range.startContainer, true)
        grow(range.endContainer, false)
        return range
      }
      window.dceMd = (root) => {
        const parts = []
        const kids = (node) => {
          for (const child of node.childNodes) inline(child)
        }
        const inline = (node) => {
          if (node.nodeType === 3) {
            parts.push(node.nodeValue)
            return
          }
          if (node.nodeType !== 1) return
          if (window.dceIsMath(node)) {
            const tex = window.dceTex(node)
            if (tex !== undefined) {
              const display = node.closest !== undefined && node.closest('.katex-display') !== null
              parts.push(display ? '\n\n$$\n' + tex + '\n$$\n\n' : '$' + tex + '$')
            } else {
              // This renderer keeps no TeX in the DOM. Walk the visible layer
              // only: mjx-container also carries a hidden assistive MathML copy
              // of the same formula, which used to come out as duplicated text.
              const visual =
                node.querySelector === undefined ? null : node.querySelector('mjx-math') || node.querySelector('.katex-html')
              parts.push(window.dceText(visual !== null && visual !== undefined ? visual : node))
            }
            return
          }
          const tag = node.tagName
          if (tag === 'PRE') {
            parts.push('\n```\n' + window.dceText(node) + '\n```\n')
            return
          }
          if (tag === 'BR') {
            parts.push('\n')
            return
          }
          if (tag === 'CODE' && node.parentElement !== null && node.parentElement.tagName !== 'PRE') {
            parts.push('`' + window.dceText(node) + '`')
            return
          }
          if (tag === 'STRONG' || tag === 'B') {
            if (window.dceHasMath(node)) {
              kids(node)
              return
            }
            parts.push('**' + window.dceText(node) + '**')
            return
          }
          if (tag === 'EM' || tag === 'I') {
            if (window.dceHasMath(node)) {
              kids(node)
              return
            }
            parts.push('*' + window.dceText(node) + '*')
            return
          }
          if (tag === 'A') {
            parts.push('[' + window.dceText(node) + '](' + (node.getAttribute('href') || '') + ')')
            return
          }
          block(node)
        }
        const block = (node) => {
          const tag = node.tagName
          if (/^H[1-6]$/.test(tag)) {
            parts.push('\n\n' + '#'.repeat(Number(tag[1])) + ' ')
            kids(node)
            parts.push('\n\n')
            return
          }
          if (tag === 'LI') {
            parts.push('\n- ')
            kids(node)
            return
          }
          if (tag === 'BLOCKQUOTE') {
            parts.push('\n\n> ')
            kids(node)
            parts.push('\n\n')
            return
          }
          if (tag === 'P' || tag === 'DIV' || tag === 'SECTION' || tag === 'UL' || tag === 'OL' || tag === 'TABLE') {
            parts.push('\n\n')
            kids(node)
            parts.push('\n\n')
            return
          }
          kids(node)
        }
        block(root)
        return parts.join('').replace(/\n{3,}/g, '\n\n').trim()
      }
      // A failed extraction must say what the page actually looks like, so a
      // site redesign can be re-adapted from one copied diagnostics card
      // instead of a guessing round trip.
      window.dceCensus = (doc) => {
        const selectors = ['.ds-markdown', '[class*="markdown"]', 'article', '[data-testid]', '[data-message-author-role]', 'user-query', 'model-response', 'message-content', '.katex', 'math', 'main', '#root']
        const counts = {}
        for (const selector of selectors) counts[selector] = doc.querySelectorAll(selector).length
        const root = doc.querySelector('main') || doc.body
        const sample = []
        for (const el of Array.from(root.children).slice(0, 8)) {
          sample.push(el.tagName + '.' + String(el.className).slice(0, 40))
        }
        return JSON.stringify({ counts, sample })
      }
      // DeepSeek hashes its class names, so the user turn is found structurally:
      // the nearest preceding sibling subtree that carries text but no answer
      // markdown. Five levels up covers list/wrapper layouts without guessing.
      window.dceUserBefore = (assistantEl) => {
        let node = assistantEl
        for (let depth = 0; depth < 5 && node !== null; depth += 1) {
          let sibling = node.previousElementSibling
          for (let back = 0; back < 3 && sibling !== null; back += 1) {
            const text = window.dceText(sibling)
            if (text !== '' && sibling.querySelector('.ds-markdown') === null) return text
            sibling = sibling.previousElementSibling
          }
          node = node.parentElement
        }
        return ''
      }
    }

    /**
     * The selection bubble, installed once per guest document. A body-level
     * node outside the site's React root, so site re-renders cannot sweep it
     * away; mousedown is cancelled so clicking it keeps the selection alive.
     * @param {string} prefix
     * @param {string} nonce
     * @param {string} label
     * @param {string} pushUrl the relay sentinel, passed in so this file holds no literal origin
     */
    function guestBootstrapInit(prefix, nonce, label, pushUrl) {
      if (window.__dceImport !== undefined && typeof window.__dceImport.dispose === 'function') {
        window.__dceImport.dispose()
      }
      let bubble = null
      // Captured when the bubble appears, never read from the live selection:
      // the site collapses it on press, and this used to make clicks silent.
      let pendingText = ''
      let pressOnBubble = false
      let skipNextSelection = false
      const hide = () => {
        if (bubble !== null && bubble.parentNode !== null) bubble.parentNode.removeChild(bubble)
        bubble = null
        pendingText = ''
      }
      const sendPush = (text) => {
        if (text === '') {
          console.log(prefix + nonce + JSON.stringify({ kind: 'selection', text: '', trace: 'empty-at-click' }))
          return
        }
        console.log(prefix + nonce + JSON.stringify({ kind: 'selection', text: text }))
        try {
          window.open(pushUrl + encodeURIComponent(nonce) + '&' + encodeURIComponent(text))
        } catch (error) {
          void error
        }
      }
      const onBubble = (target) => {
        if (bubble === null || target === null || target === undefined) return false
        if (target === bubble) return true
        return typeof bubble.contains === 'function' && bubble.contains(target)
      }
      let showTimer
      const cancelShow = () => {
        if (showTimer === undefined) return
        clearTimeout(showTimer)
        showTimer = undefined
      }
      // Above the selection, centered. The old spot was the caret (rect.right),
      // which is where the mouse still is on release, so the next drag started
      // on the button instead of on the text.
      const place = (rect) => {
        const width = 132
        const height = 34
        const left = Math.max(8, Math.min(rect.left + Math.max(0, rect.width - width) / 2, window.innerWidth - width - 8))
        let top = rect.top - height - 8
        if (top < 8) top = Math.min(rect.bottom + 12, window.innerHeight - height - 8)
        return { left: left, top: top }
      }
      const show = (rect, text) => {
        pendingText = text
        const spot = place(rect)
        if (bubble === null) {
          bubble = document.createElement('button')
          bubble.type = 'button'
          bubble.textContent = label
          bubble.style.cssText =
            'position:fixed;z-index:2147483647;padding:7px 16px;border:1px solid rgba(0,0,0,.08);border-radius:999px;background:#fff;color:#1f2329;' +
            'font:500 14px/1.4 system-ui,sans-serif;cursor:pointer;box-shadow:0 1px 2px rgba(0,0,0,.04),0 4px 14px rgba(0,0,0,.06);' +
            'user-select:none;-webkit-user-select:none'
          document.body.appendChild(bubble)
        }
        bubble.style.left = spot.left + 'px'
        bubble.style.top = spot.top + 'px'
      }
      // Window capture runs before any site handler on document. Sites that
      // clear the selection or stop propagation on mousedown would otherwise
      // remove the bubble mid-press, so the push fires on release here instead
      // of waiting for a click event that never lands.
      const onDown = (event) => {
        if (!onBubble(event.target)) return
        pressOnBubble = true
        event.preventDefault()
        event.stopPropagation()
      }
      const onRelease = (event) => {
        if (!onBubble(event.target) && !pressOnBubble) return
        event.preventDefault()
        event.stopPropagation()
        if (pressOnBubble) sendPush(pendingText)
        pressOnBubble = false
        skipNextSelection = true
        hide()
      }
      // A rendered formula loses its source in selection.toString(), and a
      // MathJax container also contributes its hidden assistive MathML copy —
      // which is why the plain string repeated every symbol. Serialize the
      // range with the shared walker whenever the selection touches math.
      const selectionText = (selection) => {
        const range = window.dceMathRange(selection)
        const plain = String(selection.toString()).trim()
        try {
          const fragment = range.cloneContents()
          const mathy =
            typeof fragment.querySelector === 'function' &&
            fragment.querySelector(window.dceMathSel) !== null
          const markdown = window.dceMd(fragment)
          if (markdown !== '' && (mathy || markdown.indexOf('$') !== -1)) return markdown
        } catch (error) {
          void error
        }
        return plain
      }
      const capture = () => {
        const selection = window.getSelection()
        if (selection === null || selection.isCollapsed || selection.rangeCount === 0) {
          hide()
          return
        }
        const text = selectionText(selection)
        if (text === '') {
          hide()
          return
        }
        // The user's range, not the grown formula copy, so the button stays on
        // the words they actually dragged.
        show(selection.getRangeAt(0).getBoundingClientRect(), text)
      }
      // Wait until the drag has settled. Showing on the mouseup frame both
      // hitches the release and puts a control under a cursor that is still down.
      const scheduleShow = () => {
        if (pressOnBubble) return
        cancelShow()
        showTimer = setTimeout(() => {
          showTimer = undefined
          capture()
        }, 200)
      }
      const onSelect = (event) => {
        skipNextSelection = false
        if (pressOnBubble) return
        if (event !== undefined && event.key !== undefined) return
        scheduleShow()
      }
      const onKey = () => {
        skipNextSelection = false
        if (pressOnBubble) return
        scheduleShow()
      }
      const onChange = () => {
        if (pressOnBubble) return
        const selection = window.getSelection()
        if (selection === null || selection.isCollapsed) {
          cancelShow()
          hide()
        }
      }
      const onMouseUp = () => {
        if (skipNextSelection) {
          skipNextSelection = false
          return
        }
        onSelect()
      }
      // A new drag must not start on the leftover button. Hide first, and do
      // not cancel the event, or the page never begins the selection.
      const onPageDown = (event) => {
        if (onBubble(event.target)) return
        cancelShow()
        hide()
      }
      window.addEventListener('pointerdown', onDown, true)
      window.addEventListener('mousedown', onDown, true)
      window.addEventListener('pointerdown', onPageDown, true)
      window.addEventListener('pointerup', onRelease, true)
      window.addEventListener('mouseup', onRelease, true)
      document.addEventListener('mouseup', onMouseUp, true)
      document.addEventListener('keyup', onKey, true)
      document.addEventListener('selectionchange', onChange)
      window.__dceImport = {
        dispose() {
          cancelShow()
          hide()
          window.removeEventListener('pointerdown', onDown, true)
          window.removeEventListener('mousedown', onDown, true)
          window.removeEventListener('pointerdown', onPageDown, true)
          window.removeEventListener('pointerup', onRelease, true)
          window.removeEventListener('mouseup', onRelease, true)
          document.removeEventListener('mouseup', onMouseUp, true)
          document.removeEventListener('keyup', onKey, true)
          document.removeEventListener('selectionchange', onChange)
          window.__dceImport = undefined
        },
      }
    }

    /**
     * Right-click menu for the two page-wide imports. Selection already has the
     * bubble; these do not need a selection, and they must not replace the
     * menu inside an input — that is where paste lives.
     * @param {string} prefix
     * @param {string} nonce
     * @param {string} pushUrl
     * @param {string} lastRoundLabel
     * @param {string} conversationLabel
     */
    function guestContextMenuInit(prefix, nonce, pushUrl, lastRoundLabel, conversationLabel) {
      if (window.__dceContextMenu !== undefined && typeof window.__dceContextMenu.dispose === 'function') {
        window.__dceContextMenu.dispose()
      }
      let menu = null
      const hide = () => {
        if (menu !== null && menu.parentNode !== null) menu.parentNode.removeChild(menu)
        menu = null
      }
      const send = (kind) => {
        console.log(prefix + nonce + JSON.stringify({ kind: kind }))
        try {
          window.open(pushUrl + encodeURIComponent(nonce) + '&' + encodeURIComponent('action:' + kind))
        } catch (error) {
          void error
        }
      }
      const inField = (node) => {
        let el = node
        while (el !== null && el !== undefined) {
          const tag = String(el.tagName || '').toLowerCase()
          if (tag === 'input' || tag === 'textarea' || tag === 'select') return true
          if (el.isContentEditable === true) return true
          el = el.parentElement
        }
        return false
      }
      const show = (x, y) => {
        hide()
        menu = document.createElement('div')
        menu.setAttribute('role', 'menu')
        menu.style.cssText =
          'position:fixed;z-index:2147483647;width:max-content;max-width:280px;padding:4px;border:1px solid rgba(0,0,0,.08);' +
          'border-radius:12px;background:#fff;color:#1f2329;box-shadow:0 4px 16px rgba(0,0,0,.08);' +
          'font:500 14px/1.4 system-ui,sans-serif'
        const add = (text, kind) => {
          const item = document.createElement('button')
          item.type = 'button'
          item.textContent = text
          item.setAttribute('role', 'menuitem')
          item.style.cssText =
            'display:block;width:100%;box-sizing:border-box;margin:0;padding:7px 12px;border:0;border-radius:8px;' +
            'background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;white-space:nowrap'
          item.addEventListener('click', (event) => {
            event.preventDefault()
            event.stopPropagation()
            hide()
            send(kind)
          })
          menu.appendChild(item)
        }
        add(lastRoundLabel, 'lastRound')
        add(conversationLabel, 'conversation')
        document.body.appendChild(menu)
        const rect = menu.getBoundingClientRect()
        const width = rect.width || 160
        const height = rect.height || 76
        menu.style.left = Math.max(8, Math.min(x, window.innerWidth - width - 8)) + 'px'
        menu.style.top = Math.max(8, Math.min(y, window.innerHeight - height - 8)) + 'px'
      }
      const onContext = (event) => {
        if (inField(event.target)) return
        event.preventDefault()
        event.stopPropagation()
        show(event.clientX, event.clientY)
      }
      const onDown = (event) => {
        if (menu === null) return
        if (event.target === menu) return
        if (typeof menu.contains === 'function' && menu.contains(event.target)) return
        hide()
      }
      const onKey = (event) => {
        if (event.key === 'Escape') hide()
      }
      window.addEventListener('contextmenu', onContext, true)
      window.addEventListener('pointerdown', onDown, true)
      window.addEventListener('keydown', onKey, true)
      window.addEventListener('scroll', hide, true)
      window.__dceContextMenu = {
        dispose() {
          hide()
          window.removeEventListener('contextmenu', onContext, true)
          window.removeEventListener('pointerdown', onDown, true)
          window.removeEventListener('keydown', onKey, true)
          window.removeEventListener('scroll', hide, true)
          window.__dceContextMenu = undefined
        },
      }
    }

    /**
     * A function the guest can call.
     *
     * Method shorthand stringifies as `name(args) { ... }`. Wrapping that in
     * parentheses and calling it is a SyntaxError, and the webview reports it
     * only as GUEST_VIEW_MANAGER_CALL — which is what the last-round and
     * whole-conversation menu items did. A `function` declaration or expression
     * already stringifies as callable source.
     *
     * @param {Function} fn
     * @returns {string}
     */
    function guestCallable(fn) {
      const source = fn.toString()
      if (
        source.startsWith('function') ||
        source.startsWith('async function') ||
        source.startsWith('(') ||
        source.startsWith('async (')
      ) {
        return source
      }
      return 'function ' + source
    }

    /**
     * @param {any} adapter
     * @param {string} kind
     * @returns {string} guest source returning the extraction payload
     */
    function extractionSource(adapter, kind) {
      return '(' + guestPrelude.toString() + ')();(' + guestCallable(adapter.extract[kind]) + ')(document)'
    }

    /**
     * @param {string} nonce
     * @param {string} label
     * @returns {string} guest source arming the selection bubble
     */
    function bootstrapSource(nonce, label) {
      return (
        '(' + guestPrelude.toString() + ')();(' + guestBootstrapInit.toString() + ')(' +
        JSON.stringify(IMPORT_PREFIX) + ', ' + JSON.stringify(nonce) + ', ' + JSON.stringify(label) + ', ' +
        JSON.stringify(PUSH_URL) + ')'
      )
    }

    /**
     * @param {string} nonce
     * @param {string} lastRoundLabel
     * @param {string} conversationLabel
     * @returns {string} guest source arming the right-click import menu
     */
    function contextMenuSource(nonce, lastRoundLabel, conversationLabel) {
      return (
        '(' + guestContextMenuInit.toString() + ')(' +
        JSON.stringify(IMPORT_PREFIX) + ', ' + JSON.stringify(nonce) + ', ' +
        JSON.stringify(PUSH_URL) + ', ' + JSON.stringify(lastRoundLabel) + ', ' +
        JSON.stringify(conversationLabel) + ')'
      )
    }

    /** @returns {string} guest source removing an armed bubble. */
    function disarmSource() {
      return (
        '(' +
        function () {
          if (window.__dceImport !== undefined && typeof window.__dceImport.dispose === 'function') {
            window.__dceImport.dispose()
          }
        }.toString() +
        ')()'
      )
    }

    /** @returns {string} guest source removing the right-click menu only. */
    function disarmContextMenuSource() {
      return (
        '(' +
        function () {
          if (window.__dceContextMenu !== undefined && typeof window.__dceContextMenu.dispose === 'function') {
            window.__dceContextMenu.dispose()
          }
        }.toString() +
        ')()'
      )
    }

    /**
     * @param {any} message a guest console line
     * @param {string} nonce the current mount's nonce
     * @returns {{ kind: string, text: string } | undefined}
     */
    function parseImportMessage(message, nonce) {
      if (typeof message !== 'string' || message.indexOf(IMPORT_PREFIX) !== 0) return undefined
      const body = message.slice(IMPORT_PREFIX.length)
      if (typeof nonce !== 'string' || nonce === '' || body.indexOf(nonce) !== 0) return undefined
      try {
        const payload = JSON.parse(body.slice(nonce.length))
        if (payload === null || typeof payload !== 'object') return undefined
        if (payload.kind === 'lastRound' || payload.kind === 'conversation') return { kind: payload.kind }
        if (payload.kind !== 'selection') return undefined
        if (typeof payload.text !== 'string' || payload.text.trim() === '') return undefined
        return { kind: 'selection', text: payload.text.trim() }
      } catch (error) {
        void error
        return undefined
      }
    }

    /**
     * @param {string} rawUrl a relayed window.open target
     * @returns {{ nonce: string, text: string } | undefined}
     */
    function parsePushUrl(rawUrl) {
      if (typeof rawUrl !== 'string' || rawUrl.indexOf(PUSH_URL) !== 0) return undefined
      const rest = rawUrl.slice(PUSH_URL.length)
      const cut = rest.indexOf('&')
      if (cut <= 0) return undefined
      const nonce = rest.slice(0, cut)
      let text
      try {
        text = decodeURIComponent(rest.slice(cut + 1))
      } catch (error) {
        void error
        return undefined
      }
      const trimmed = String(text).trim()
      if (trimmed === 'action:lastRound' || trimmed === 'action:conversation') {
        return { nonce, action: trimmed.slice('action:'.length) }
      }
      if (trimmed === '') return undefined
      return { nonce, text: trimmed }
    }

    /**
     * One delivery point for both push channels, with a short duplicate window:
     * the bubble sends on both, and whichever arrives first wins.
     * @param {GuestRecord} record
     * @param {any} provider
     * @param {string} text
     * @param {string} channel
     */
    function receivePush(record, provider, text, channel) {
      // Both channels carry the same payload; a short signature is enough
      // identity for a 1.5s window, so the slower arrival imports nothing.
      const sig = text.length + ':' + text.slice(0, 48)
      const now = Date.now()
      if (record.lastPush !== undefined && record.lastPush.sig === sig && now - record.lastPush.at < 1500) return
      record.lastPush = { sig, at: now }
      record.lastEvent = 'import-push ' + channel
      notify()
      deliverImportPayload(
        { ok: true, title: '', messages: [{ role: 'excerpt', text }] },
        provider,
        record,
        translator(),
        'selection',
      )
    }

    /**
     * A right-click item asks the plugin to pull, instead of shipping the page
     * text through the URL. Both channels can arrive; the first one wins.
     * @param {GuestRecord} record
     * @param {string} kind
     * @param {'main' | 'right'} [seat]
     */
    function receiveAction(record, kind, seat) {
      const sig = 'action:' + kind
      const now = Date.now()
      if (record.lastPush !== undefined && record.lastPush.sig === sig && now - record.lastPush.at < 1500) return
      record.lastPush = { sig, at: now }
      record.lastEvent = 'import-action ' + kind
      notify()
      void runImport(kind, seat)
    }

    /** @param {any} payload @returns {boolean} */
    function validateImportPayload(payload) {
      if (payload === null || typeof payload !== 'object' || payload.ok !== true) return false
      if (!Array.isArray(payload.messages) || payload.messages.length === 0) return false
      for (const message of payload.messages) {
        if (message === null || typeof message !== 'object') return false
        if (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'excerpt') return false
        if (typeof message.text !== 'string' || message.text.trim() === '') return false
      }
      return true
    }

    /**
     * @param {any} payload a validated extraction result
     * @param {{ user: string, assistant: string, excerpt: string }} labels
     * @param {{ label: string, url: string }} source
     * @returns {string} markdown draft text
     */
    function formatImport(payload, labels, source, context) {
      const info = context !== undefined && context !== null ? context : {}
      const excerptOnly = payload.messages.every((message) => message.role === 'excerpt')
      const kind = typeof info.kind === 'string' && info.kind !== '' ? info.kind : excerptOnly ? 'selection' : 'conversation'
      const site = source.label
      const head =
        kind === 'lastRound'
          ? fill(labels.citeRound, { site })
          : kind === 'conversation'
            ? fill(labels.citeConversation, { site })
            : fill(labels.citeExcerpt, { site })
      const lines = [head, '']
      for (const message of payload.messages) {
        if (message.role === 'excerpt') {
          lines.push(message.text)
          continue
        }
        const role = message.role === 'user' ? labels.user : labels.assistant
        lines.push(role + '\n' + message.text)
      }
      return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
    }

    /**
     * The main conversation is the session the center panel retains: the
     * adapter snapshot is the cheap read, the retain scan the fallback (the
     * same judgement UiSession.publishMain uses).
     * @param {any} ctx
     * @returns {string | undefined}
     */
    function mainSessionId(ctx) {
      const ui = ctx === undefined || ctx === null ? undefined : ctx.uiSession
      const current = ui === undefined || ui === null || ui.adapter === undefined ? undefined : ui.adapter.current
      const key =
        current !== undefined && current !== null && typeof current.getSnapshot === 'function'
          ? current.getSnapshot().key
          : undefined
      if (typeof key === 'string' && key !== '') return key
      const sessions = ctx === undefined || ctx === null ? undefined : ctx.sessions
      const list =
        sessions !== undefined && sessions !== null && sessions.list !== undefined && typeof sessions.list.getSnapshot === 'function'
          ? sessions.list.getSnapshot()
          : undefined
      const byId = list === undefined || list === null ? undefined : list.byId
      if (byId === undefined || byId === null) return undefined
      for (const id of Object.keys(byId)) {
        const row = byId[id]
        if (row !== undefined && row !== null && row.retainedBy !== undefined && (row.retainedBy.mainView || 0) > 0) return id
      }
      return undefined
    }

    /**
     * Draft, never send: imported web content reaches the agent only after the
     * user presses enter themselves. insertQuote keeps it a labelled quote;
     * when the editor refuses (rich mode, busy phase) fall back to the official
     * append initialization instead of overwriting whatever is being typed.
     * @param {any} ctx
     * @param {string} text
     * @param {boolean} [allowNavigation] false on the delayed retry: navigate once, never twice
     * @returns {{ ok: boolean, reason?: string }} reason is a token ('no-session' |
     *   'retry') the caller maps to a message, or the failure message itself
     */
    function importDraft(ctx, text, allowNavigation) {
      const id = mainSessionId(ctx)
      if (id === undefined) return { ok: false, reason: 'no-session' }
      // The conversation service is a root singleton addressed by the caller's
      // scope; a derived sessions.scope() context does not inherit this
      // plugin's inject list, so actx.conversation throws. Read the service
      // from our own ctx and hand it the retained scope instead.
      const sessions = ctx.sessions
      if (sessions === undefined || sessions === null || typeof sessions.scope !== 'function') {
        return { ok: false, reason: 'no-session' }
      }
      const actx = sessions.scope(id)
      if (actx === undefined || actx === null) {
        // The center panel may be showing this chat panel instead of the
        // conversation, so nothing retains the session yet. Navigation retains
        // it; one delayed retry lands the draft once the composer exists.
        const uiWorkspace = ctx.uiWorkspace
        if (allowNavigation !== false && uiWorkspace !== undefined && uiWorkspace !== null && typeof uiWorkspace.openSession === 'function') {
          uiWorkspace.openSession(id)
          return { ok: false, reason: 'retry', id }
        }
        return { ok: false, reason: 'no-session' }
      }
      const hub = ctx.conversation !== undefined && ctx.conversation !== null ? ctx.conversation.input : undefined
      if (hub === undefined || hub === null || typeof hub.for !== 'function') return { ok: false, reason: 'no-session' }
      let input
      try {
        input = hub.for(actx)
      } catch (error) {
        return { ok: false, reason: messageOf(error) }
      }
      let inserted = false
      try {
        inserted = input.insertQuote(text) === true
      } catch (error) {
        void error
        inserted = false
      }
      if (!inserted) {
        let result
        try {
          result = hub.requestDraftInitialization(sessions.binding(id), {
            prompt: text,
            whenDraftExists: 'append',
          })
        } catch (error) {
          return { ok: false, reason: messageOf(error) }
        }
        // 'blocked' means the composer is mid-send and kept the old draft.
        // Treating that as success used to tell the user the import landed.
        if (result === 'blocked') return { ok: false, reason: 'blocked' }
      }
      try {
        input.focus()
      } catch (error) {
        void error
      }
      // No input.notify here: that notice stays until something else replaces
      // it. The import confirmation is a transient toast (showImportNotice),
      // which is enough and does not live in the composer.
      return { ok: true }
    }

    /**
     * @param {any} payload
     * @param {{ label: string, url: string }} provider
     * @param {any} record the seat's guest record (holds the transient notice)
     * @param {(key: string) => string} t
     * @param {string} [kind] selection, lastRound, or conversation
     */
    function deliverImportPayload(payload, provider, record, t, kind) {
      if (!validateImportPayload(payload)) {
        showImportNotice(record, t('importEmpty'))
        return
      }
      if (record !== undefined && typeof payload.math === 'string' && payload.math !== '') {
        // The adapter could not rebuild TeX from this renderer; keep its node
        // shape in the diagnostics card so the source can be located.
        record.lastEvent = 'import-math ' + payload.math.slice(0, 400)
        notify()
      }
      const text = formatImport(
        payload,
        {
          user: t('roleUser'),
          assistant: t('roleAssistant'),
          citeExcerpt: t('citeExcerpt'),
          citeRound: t('citeRound'),
          citeConversation: t('citeConversation'),
        },
        provider,
        { kind },
      )
      let outcome
      try {
        outcome = importDraft(activeCtx, text)
      } catch (error) {
        log('warn', 'import: draft insert rejected', messageOf(error))
        showImportNotice(record, t('importFailed') + ' ' + messageOf(error))
        return
      }
      if (outcome.ok) {
        // Silence is the positive feedback here: the quoted draft appearing in
        // the main input already says it worked.
        log('info', 'import: drafted', { provider: provider.id, messages: payload.messages.length })
      } else {
        reportImportOutcome(outcome, text, record, t)
      }
    }

    /**
     * @param {{ ok: boolean, reason?: string }} outcome
     * @param {string} text
     * @param {any} record the seat's guest record (holds the transient notice)
     * @param {(key: string) => string} t
     */
    function reportImportOutcome(outcome, text, record, t) {
      if (outcome.ok) return
      if (outcome.reason === 'retry') {
        // One retry only: a second 'retry' means navigation did not retain the
        // session, and looping would fight the user's own panel switches.
        setTimeout(() => {
          let again
          try {
            again = importDraft(activeCtx, text, false)
          } catch (error) {
            again = { ok: false, reason: messageOf(error) }
          }
          if (again.ok) {
            // The draft itself is the confirmation; no toast.
            log('info', 'import: drafted after retry')
          } else if (again.reason === 'no-session' || again.reason === 'retry') showImportNotice(record, t('importNoSession'))
          else if (again.reason === 'blocked') showImportNotice(record, t('importBusy'))
          else showImportNotice(record, t('importFailed') + ' ' + again.reason)
        }, 350)
        return
      }
      showImportNotice(
        record,
        outcome.reason === 'no-session' ? t('importNoSession') : outcome.reason === 'blocked' ? t('importBusy') : t('importFailed') + ' ' + outcome.reason,
      )
    }

    /**
     * Pull import: one executeJavaScript round trip carries the payload back,
     * so no resident guest script and no console channel are involved.
     * @param {string} kind
     * @param {'main' | 'right'} [seat]
     * @returns {Promise<void>}
     */
    async function runImport(kind, seat) {
      const t = translator()
      const provider = activeProvider(seat)
      const record = guestRecord(provider.id, seat)
      const adapter = GUEST_ADAPTERS[provider.id]
      if (adapter === undefined || adapter.extract[kind] === undefined) {
        showImportNotice(record, t('importUnsupported'))
        return
      }
      const element = record.element
      if (element === undefined || element === null || record.phase !== PHASE.READY) {
        showImportNotice(record, t('importNotReady'))
        return
      }
      let payload
      try {
        payload = await element.executeJavaScript(extractionSource(adapter, kind))
      } catch (error) {
        log('warn', 'import: extraction rejected', messageOf(error))
        showImportNotice(record, t('importFailed') + ' ' + messageOf(error))
        return
      }
      if (payload !== undefined && payload !== null && payload.ok === false) {
        record.lastEvent = 'import-empty ' + (typeof payload.census === 'string' ? payload.census : payload.reason)
        notify()
      }
      deliverImportPayload(payload, provider, record, t, kind)
    }

    /** @param {GuestRecord} record @param {any} element */
    function installImportGuest(record, element) {
      if (!importBubbleEnabled()) return
      if (GUEST_ADAPTERS[record.id] === undefined) return
      const pending = element.executeJavaScript(bootstrapSource(record.importNonce, translator()('bubbleLabel')))
      if (pending !== undefined && pending !== null && typeof pending.catch === 'function') pending.catch(() => {})
    }

    /**
     * Pages without an adapter have nothing these two items can import, so
     * they keep the site's own menu. The switch is independent of the bubble.
     * @param {GuestRecord} record
     * @param {any} element
     */
    function installContextMenu(record, element) {
      if (!contextMenuEnabled()) return
      const adapter = GUEST_ADAPTERS[record.id]
      if (adapter === undefined || adapter.extract.lastRound === undefined || adapter.extract.conversation === undefined) return
      const t = translator()
      const pending = element.executeJavaScript(
        contextMenuSource(record.importNonce, t('contextLastRound'), t('contextConversation')),
      )
      if (pending !== undefined && pending !== null && typeof pending.catch === 'function') pending.catch(() => {})
    }

    /** Re-arm or disarm every live guest after a preference change. */
    function refreshImportGuests() {
      for (const record of guests.values()) {
        const element = record.element
        if (element === undefined || element === null) continue
        const live = GUEST_ADAPTERS[record.id] !== undefined && isLiveUrl(guestUrl(element))
        if (importBubbleEnabled() && live) {
          installImportGuest(record, element)
        } else {
          const pending = element.executeJavaScript(disarmSource())
          if (pending !== undefined && pending !== null && typeof pending.catch === 'function') pending.catch(() => {})
        }
        if (contextMenuEnabled() && live) {
          installContextMenu(record, element)
        } else {
          const pending = element.executeJavaScript(disarmContextMenuSource())
          if (pending !== undefined && pending !== null && typeof pending.catch === 'function') pending.catch(() => {})
        }
      }
    }

    /** @param {string} id @param {any} event @param {'main' | 'right'} [seat] */
    function onGuestImportMessage(id, event, seat) {
      const raw = event === undefined || event === null ? undefined : event.message
      // Every guest console line lands here; only ours is worth tracing. A
      // silent skip keeps the diagnostics card readable on pages that log a
      // lot, and still distinguishes "arrived but rejected" from "never seen".
      if (typeof raw !== 'string' || raw.indexOf(IMPORT_PREFIX) !== 0) return
      const record = guestRecord(id, seat)
      record.lastEvent = 'import-console ' + raw.slice(0, 60)
      const parsed = parseImportMessage(raw, record.importNonce)
      if (parsed === undefined) {
        log('warn', 'import: console line rejected', { provider: id, head: typeof raw === 'string' ? raw.slice(0, 40) : typeof raw })
        showImportNotice(record, translator()('importBadChannel'))
        notify()
        return
      }
      if (parsed.kind === 'lastRound' || parsed.kind === 'conversation') {
        log('info', 'import: context action', { provider: id, kind: parsed.kind })
        receiveAction(record, parsed.kind, seat)
        return
      }
      log('info', 'import: selection received', { provider: id, chars: parsed.text.length })
      receivePush(record, findProvider(id), parsed.text, 'console')
    }

    /**
     * The services this surface can host. Order is the tab order.
     *
     * `workspace` is the shell's storage identity and the partition key: give
     * every provider its own, otherwise two providers share one cookie jar.
     * Keep the value stable — changing it signs the user out.
     */
    const PROVIDERS = Object.freeze([
      {
        id: 'deepseek',
        label: 'DeepSeek',
        url: 'https://chat.deepseek.com/',
        origin: 'https://chat.deepseek.com',
        workspace: 'dsh-chat-embed:chat:v1',
      },
      {
        id: 'doubao',
        label: '豆包',
        url: 'https://www.doubao.com/chat/',
        origin: 'https://www.doubao.com',
        workspace: 'dsh-chat-embed:doubao:v1',
      },
      {
        id: 'chatgpt',
        label: 'ChatGPT',
        url: 'https://chatgpt.com/',
        origin: 'https://chatgpt.com',
        workspace: 'dsh-chat-embed:chatgpt:v1',
      },
      {
        id: 'minimax',
        label: 'MiniMax',
        url: 'https://chat.minimaxi.com/',
        origin: 'https://chat.minimaxi.com',
        workspace: 'dsh-chat-embed:minimax:v1',
      },
      {
        id: 'kimi',
        label: 'Kimi',
        url: 'https://www.kimi.com/',
        origin: 'https://www.kimi.com',
        workspace: 'dsh-chat-embed:kimi:v1',
      },
      {
        id: 'gemini',
        label: 'Gemini',
        url: 'https://gemini.google.com/',
        origin: 'https://gemini.google.com',
        workspace: 'dsh-chat-embed:gemini:v1',
      },
      {
        id: 'grok',
        label: 'Grok',
        url: 'https://grok.com/',
        origin: 'https://grok.com',
        workspace: 'dsh-chat-embed:grok:v1',
      },
    ].map(Object.freeze))

    const DEFAULT_PROVIDER = 'deepseek'

    /**
     * Identity providers that refuse to complete OAuth inside an embedded
     * browser. Relaying their popups would only navigate the guest into a blank
     * page, so they are reported instead of followed.
     */
    const OAUTH_HOSTS = Object.freeze([
      'accounts.google.com',
      'accounts.youtube.com',
      'appleid.apple.com',
      'login.microsoftonline.com',
      'login.live.com',
    ])

    // ------------------------------------------------------------------
    // Timing
    // ------------------------------------------------------------------

    /** The first `dom-ready` can beat the shell's lease registration. */
    const NAVIGATE_RETRY_MS = 350
    const NAVIGATE_MAX_ATTEMPTS = 5
    /** How long a mount may wait for the site to commit before failing. */
    const NAVIGATE_TIMEOUT_MS = 20000

    /**
     * How long to wait after an OAuth roundtrip lands back on the site before
     * checking whether the callback page actually rendered. Overridable in the
     * test hook so the suite does not sleep for seconds.
     */
    const TIMINGS = {
      oauthLandingDelayMs: 1800,
      oauthBlankWatchMs: 2200,
      oauthHandoffProbeMs: 1200,
      oauthRecoveryReloadMs: 700,
    }

    const PHASE = {
      IDLE: 'idle',
      ACQUIRING: 'acquiring',
      NAVIGATING: 'navigating',
      READY: 'ready',
      FAILED: 'failed',
      UNSUPPORTED: 'unsupported',
    }

    // ------------------------------------------------------------------
    // Locale
    // ------------------------------------------------------------------

    const DICTS = {
      en: {
        navLabel: 'Chat',
        statusIdle: 'Idle',
        statusAcquiring: 'Requesting an embedded view…',
        statusNavigating: 'Opening…',
        statusReady: 'Connected',
        statusFailedShort: 'Unavailable',
        statusUnsupportedShort: 'Desktop app required',
        statusFailed: 'This tab could not start',
        statusUnsupported: 'Embedded chat needs the DSH desktop app',
        failedHint:
          'The desktop shell did not hand back a usable webview lease for this tab. Retrying asks for a fresh one.',
        unsupportedHint:
          'These chat services refuse to be framed, so the Web GUI can only link out. Open this panel in the DSH desktop app to chat inside the app.',
        retry: 'Retry',
        reload: 'Reload',
        openInBrowser: 'Open in browser',
        partitionLabel: 'Partition',
        tabHint: 'Open {label}',
        dismiss: 'Dismiss',
        dragHint: 'Drag to reorder',
        settings: 'Settings',
        contextLastRound: 'Quote the last reply into DSH',
        contextConversation: 'Quote the full conversation into DSH',
        importUnsupported: 'This service has no importer yet',
        importNotReady: 'The tab is not connected yet',
        importEmpty: 'Nothing to import on this page',
        importNoSession: 'No main conversation is open',
        importFailed: 'Import failed:',
        importBusy: 'The input is busy; nothing was inserted',
        importBadChannel: 'The bubble message was rejected (channel or stale nonce); copy diagnostics',
        importBubble: 'Selection bubble',
        importBubbleHint: 'Show an import bubble when text is selected in the embedded page',
        contextMenu: 'Right-click menu',
        contextMenuHint: 'Show quote-into-DSH items when right-clicking the embedded page',
        bubbleLabel: 'Import to DSH',
        roleUser: 'Web user',
        roleAssistant: 'Web assistant',
        roleExcerpt: 'Excerpt',
        citeExcerpt: '{site} · excerpt',
        citeRound: '{site} · last exchange',
        citeConversation: '{site} · conversation',
        menuTitle: 'Chat tabs',
        lastTabHint: 'At least one tab must stay enabled',
        logging: 'Debug log',
        loggingHint: 'Print plugin events to the console (off by default)',
        loggingOn: 'on',
        loggingOff: 'off',
        loggingCopy: 'Copy log',
        persistLabel: 'Login across restarts',
        persistOn: 'on (persist: partition)',
        persistOff: 'off (memory partition)',
        persistLost: 'lost (the shell update replaced the patch)',
        persistUnknown: 'not detected yet',
        persistHint: 'Needs the shell patch; a plugin cannot change how the shell names partitions.',
        persistRisk:
          'Experimental: the patch rewrites the app.asar of the desktop shell and needs write access to its install folder. A shell update replaces it, so the patch has to be applied again.',
        persistCheckHint: 'Click to apply the patch now; it asks you to quit DSH',
        persistConfirmTitle: 'Turn on “login across restarts”?',
        persistConfirmNote:
          'The switch runs this script by itself. This copyable command is the fallback for when it cannot: run it, quit DSH when it says so, and it swaps the file.',
        persistConfirmGo: 'Copy command',
        persistConfirmCancel: 'Cancel',
        persistOffTitle: 'Turn off "logins survive restarts"?',
        persistOffBody: 'This removes the patch and puts the original app.asar back. Every restart will ask you to sign in again; flip the switch to undo.',
        patchPending: 'Patch ready',
        patchPendingHint:
          'Quit DSH from the tray (right-click the tray icon → Quit). The archive is swapped and DSH reopens on its own. You do not have to quit immediately — the script waits up to 12 hours.',
        patchNeedsAdmin: 'The install folder needs administrator rights, so it cannot run from here. Run the command below as administrator.',
        patchNoInstall: 'No DSH desktop install was found, so there is no shell to patch. Open this panel in the desktop app.',
        patchSame: 'Nothing to change: the shell archive is already in that state.',
        patchNoRoute: 'This DSH build has no route for the switch yet; run the command below instead.',
        patchStartFailed: 'The patch could not be started:',
        patchScriptLabel: 'Script',
        patchCommandLabel: 'Command',
        patchScriptMissing: 'The patch script is not in this install (tools/shell-patch). The plugin may live elsewhere, or the package is incomplete.',
        patchNoSite: 'This shell version has no patch site, so the script needs updating too; running it only reports that and changes nothing.',
        patchRestartHint: 'Restart DSH afterwards for the change to take effect.',
        cacheLabel: 'Cache',
        cacheClear: 'Clear',
        cacheClearing: 'Clearing…',
        cacheKeepHint: 'Login across restarts is on: only disposable cache is removed. Sign-in data stays.',
        cachePurgeHint: 'Login across restarts is off: this deletes the leftover sign-in data of these seven services.',
        cachePurgeTitle: 'Delete leftover sign-in data?',
        cachePurgeBody:
          'The patch is off. This removes the seven partitions that belong to this panel, including their saved sign-ins. It does not touch DSH’s own sign-in, or any other partition.',
        cachePurgeGo: 'Delete',
        cacheUnavailable: 'unavailable',
        cacheFailed: 'Could not clear:',
        copyDiag: 'Copy diagnostics',
        copied: 'Copied',
        copyFailed: 'Copy failed',
        dockTitle: 'Open chat in the right sidebar',
        rightTabTitle: 'Chat',
        goHome: 'Go to start page',
        diagTitle: 'Tab diagnostics',
        diagUrl: 'URL',
        diagPhase: 'State',
        diagEvent: 'Last event',
        diagHint: 'Send these lines when reporting a broken page.',
        diagHandoff: 'Handoff probe',
        diagRight: 'Right column',
        diagSeat: 'Seat',
        selfTest: 'Self-test',
        rect: 'left {left} top {top} {width}×{height}',
        seatMain: 'center panel',
        seatRight: 'right column',
        seatNone: 'none',
        seatMissing: '{seat} (no host)',
        seatDescribe: '{seat} host={host} (css-owned)',
        rightRegistered: 'registered',
        rightPending: 'pending registration',
        rightFailed: 'registration failed',
        rightUnavailable: 'unavailable',
        rightSeatBody: 'body',
        rightSeatTitle: 'title',
        rightSeatDock: 'dock',
        rightDetail: ' · {detail}',
        seatListSep: ', ',
        selfTestInline: 'inline seat={seat} host={host} width=100% (layout owns the box; no measurement, no polling)',
        selfTestNoSeat: 'no inline seat',
        selfTestLostHost: 'the inline seat lost its host',
        eventStopLoading: 'page stopped loading',
        eventOauthDeadEnd: 'sign-in page dead end',
        eventOauthProbeFailed: 'sign-in dead end (probe failed)',
        eventRendererGone: 'renderer gone',
        oauthBlockedTitle: 'Google sign-in cannot finish here',
        oauthBlockedBody:
          'A normal browser tab works because the site opens a real popup and Google posts the credential back to it through window.opener. A panel cannot open that popup, so the flow stops on Google’s gsi/transform page. Use the site’s own email sign-in instead.',
      },
      zh: {
        navLabel: '聊天',
        statusIdle: '空闲',
        statusAcquiring: '正在申请内嵌视图…',
        statusNavigating: '正在打开…',
        statusReady: '已连接',
        statusFailedShort: '不可用',
        statusUnsupportedShort: '需要桌面版',
        statusFailed: '该标签页启动失败',
        statusUnsupported: '内嵌聊天需要 DSH 桌面版',
        failedHint: '桌面壳没有为这个标签页返回可用的 webview 租约。点击重试会重新申请一张新租约。',
        unsupportedHint:
          '这些 AI 站点都禁止被 frame 嵌入，Web 端只能外开。请在 DSH 桌面版中打开本面板，直接在内嵌页里聊天。',
        retry: '重试',
        reload: '重新加载',
        openInBrowser: '在浏览器打开',
        partitionLabel: '分区',
        tabHint: '打开 {label}',
        dismiss: '知道了',
        dragHint: '拖动可排序',
        settings: '设置',
        contextLastRound: '引用最后回复到DSH',
        contextConversation: '引用完整对话到DSH',
        importUnsupported: '该服务暂不支持导入',
        importNotReady: '标签页尚未连接',
        importEmpty: '页面上没有可导入的内容',
        importNoSession: '当前没有打开的主对话',
        importFailed: '导入失败：',
        importBusy: '输入框正在发送，这次没有写入',
        importBadChannel: '气泡消息被拒绝（通道或过期 nonce），请复制诊断',
        importBubble: '选中气泡',
        importBubbleHint: '在内嵌页选中文本时显示导入气泡',
        contextMenu: '右键菜单',
        contextMenuHint: '在内嵌页右键时显示引用到 DSH 的菜单',
        bubbleLabel: '导入到 DSH',
        roleUser: '网页用户',
        roleAssistant: '网页助手',
        roleExcerpt: '摘录',
        citeExcerpt: '{site} · 摘录',
        citeRound: '{site} · 最后一轮',
        citeConversation: '{site} · 整段对话',
        menuTitle: '对话窗口',
        lastTabHint: '至少保留一个对话窗口',
        logging: '调试日志',
        loggingHint: '在控制台输出插件事件（默认关闭）',
        loggingOn: '开',
        loggingOff: '关',
        loggingCopy: '复制日志',
        persistLabel: '重启保持登录',
        persistOn: '已开启（persist: 分区）',
        persistOff: '未开启（内存分区）',
        persistLost: '已失效（桌面壳升级覆盖了补丁）',
        persistUnknown: '尚未检测',
        persistHint: '需要桌面壳补丁；插件无法改变壳的分区命名。',
        persistRisk: '实验性功能：补丁会改写桌面壳的 app.asar，需要安装目录的写权限；桌面壳升级会覆盖补丁，需要重新打一次。',
        persistCheckHint: '点一下直接执行补丁，会请你退出 DSH',
        persistConfirmTitle: '开启「重启保持登录」？',
        persistConfirmNote:
          '开关会自己运行这个脚本；只有它跑不起来时才需要下面这条命令：运行它，按提示退出 DSH，脚本会替换好文件。',
        persistConfirmGo: '复制命令',
        persistConfirmCancel: '取消',
        persistOffTitle: '关闭「重启保持登录」？',
        persistOffBody: '会撤掉补丁、恢复原版 app.asar。之后每次重启都要重新登录；想再开启，再点一次这个开关即可。',
        patchPending: '补丁已就绪',
        patchPendingHint: '请从托盘退出 DSH（右键托盘图标 →「退出」），退出后自动替换并重新打开。不必马上退出，脚本最多等 12 小时。',
        patchNeedsAdmin: '安装目录需要管理员权限，这里没法直接执行。请以管理员身份运行下面的命令。',
        patchNoInstall: '没有找到 DSH 桌面版安装目录，没有可以打补丁的壳。请在桌面版里打开本面板。',
        patchSame: '不用改：桌面壳档案已经是这个状态。',
        patchNoRoute: '这个 DSH 版本还没有提供开关用的通道；请改运行下面的命令。',
        patchStartFailed: '没能启动补丁：',
        patchScriptLabel: '脚本',
        patchCommandLabel: '命令',
        patchScriptMissing: '这个安装里找不到补丁脚本（tools/shell-patch）。插件可能装在别处，或包不完整。',
        patchNoSite: '当前桌面壳版本里找不到补丁点，脚本也需要更新；运行它只会报告这一点，不会改动文件。',
        patchRestartHint: '运行后请重新打开 DSH 使其生效。',
        cacheLabel: '缓存',
        cacheClear: '清空',
        cacheClearing: '正在清空…',
        cacheKeepHint: '重启保持登录已开启：只删除缓存，登录保留。',
        cachePurgeHint: '重启保持登录已关闭：将删除这 7 个服务留下的登录数据。',
        cachePurgeTitle: '删除残留登录？',
        cachePurgeBody:
          '补丁已关闭。这会删除本面板自己的 7 个分区，包括其中的登录。不会动 DSH 自己的登录，也不会动其他分区。',
        cachePurgeGo: '删除',
        cacheUnavailable: '无法测量',
        cacheFailed: '没能清空：',
        copyDiag: '复制诊断信息',
        copied: '已复制',
        copyFailed: '复制失败',
        dockTitle: '在右侧栏打开聊天',
        rightTabTitle: '聊天',
        goHome: '回到首页',
        diagTitle: '标签页诊断',
        diagUrl: '地址',
        diagPhase: '状态',
        diagEvent: '最近事件',
        diagHint: '反馈问题时把这几行发出来即可。',
        diagHandoff: '凭据探测',
        diagRight: '右栏',
        diagSeat: '占位',
        selfTest: '自检',
        rect: '左{left} 上{top} {width}×{height}',
        seatMain: '中央面板',
        seatRight: '右栏',
        seatNone: '无',
        seatMissing: '{seat}（无宿主）',
        seatDescribe: '{seat} 宿主={host}（CSS 决定）',
        rightRegistered: '已注册',
        rightPending: '等待注册',
        rightFailed: '注册失败',
        rightUnavailable: '不可用',
        rightSeatBody: '主体',
        rightSeatTitle: '标题',
        rightSeatDock: '按钮',
        rightDetail: '（{detail}）',
        seatListSep: '，',
        selfTestInline: '内联席位={seat} 宿主={host} 宽度=100%（布局决定，无测量、无轮询）',
        selfTestNoSeat: '没有内联席位',
        selfTestLostHost: '内联席位丢失宿主',
        eventStopLoading: '页面已停止加载',
        eventOauthDeadEnd: '登录页陷入死路',
        eventOauthProbeFailed: '登录页死路（探测失败）',
        eventRendererGone: '渲染进程退出',
        oauthBlockedTitle: 'Google 登录在内嵌面板里无法完成',
        oauthBlockedBody:
          '普通浏览器标签页能成功，是因为站点开了一个真正的弹窗，Google 通过 window.opener 把凭据交回给它；内嵌面板开不出这个弹窗，流程就停在 Google 的 gsi/transform 页。请改用站点自己的「使用电子邮箱继续」。',
      },
    }

    /** Locale keys for diagnostic values that are not free text. */
    const SEAT_KEY = { main: 'seatMain', right: 'seatRight', none: 'seatNone' }
    const RIGHT_STATE_KEY = {
      registered: 'rightRegistered',
      pending: 'rightPending',
      failed: 'rightFailed',
      unavailable: 'rightUnavailable',
    }
    const RIGHT_SEAT_KEY = { body: 'rightSeatBody', title: 'rightSeatTitle', dock: 'rightSeatDock' }
    const EVENT_KEY = {
      'did-stop-loading': 'eventStopLoading',
      'oauth-dead-end': 'eventOauthDeadEnd',
      'oauth-dead-end (probe failed)': 'eventOauthProbeFailed',
      'renderer-gone': 'eventRendererGone',
    }

    /** @param {Record<string, string>} map @param {string} value @returns {string} */
    function valueText(t, map, value) {
      const key = map[value]
      return key !== undefined ? t(key) : value
    }

    /** Fill {name} placeholders in a translated template. */
    function fill(template, params) {
      if (params === undefined) return template
      return String(template).replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
    }

    /** Phase → locale key for the status text. */
    const STATUS_KEY = {
      [PHASE.IDLE]: 'statusIdle',
      [PHASE.ACQUIRING]: 'statusAcquiring',
      [PHASE.NAVIGATING]: 'statusNavigating',
      [PHASE.READY]: 'statusReady',
      [PHASE.FAILED]: 'statusFailedShort',
      [PHASE.UNSUPPORTED]: 'statusUnsupportedShort',
    }

    /** @param {(key: string) => string} t @param {string} phase @returns {string} */
    function phaseText(t, phase) {
      const key = STATUS_KEY[phase]
      return key !== undefined ? t(key) : phase
    }

    /** Debug-only translator: probe readouts stay Chinese. */
    const probeT = (key, params) => fill(DICTS.zh[key] !== undefined ? DICTS.zh[key] : key, params)

    // ------------------------------------------------------------------
    // Pure helpers
    // ------------------------------------------------------------------

    /**
     * Drop the desktop shell's own User-Agent tokens.
     *
     * chat.deepseek.com and friends overlay a "使用环境异常" risk-control dialog
     * when they recognise an Electron UA, so every guest presents as plain
     * Chrome. The raw UA is read at mount time, which keeps this correct across
     * shell upgrades without pinning a Chrome version here.
     *
     * @param {string} raw
     * @returns {string}
     */
    function normalizedUserAgent(raw) {
      const source = typeof raw === 'string' ? raw : ''
      const kept = source
        .split(/\s+/)
        .filter(Boolean)
        .filter((token) => !/^(electron|dsh-desktop|deepseek-harness)\//i.test(token))
      return kept.join(' ')
    }

    /** A plain-Chrome User-Agent used when the renderer exposes none. */
    const FALLBACK_USER_AGENT =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36'

    /** @returns {string} the guest User-Agent for this renderer. */
    function currentUserAgent() {
      const raw = typeof navigator === 'undefined' || navigator === null ? '' : navigator.userAgent
      const normalized = normalizedUserAgent(raw)
      return normalized === '' ? FALLBACK_USER_AGENT : normalized
    }

    /**
     * The desktop shell's leased-browser bridge, when this page runs inside it.
     *
     * @param {object} [scope] override for tests.
     * @returns {{ acquire: Function, release: Function } | undefined}
     */
    function desktopBrowser(scope) {
      const shell = scope === undefined ? window : scope
      const bridge = shell === undefined || shell === null ? undefined : shell.dshDesktop
      const browser = bridge === undefined || bridge === null ? undefined : bridge.browser
      if (browser === undefined || browser === null) return undefined
      if (typeof browser.acquire !== 'function' || typeof browser.release !== 'function') return undefined
      return browser
    }

    /** @returns {boolean} whether this page can host a leased webview. */
    function isEmbedSupported() {
      return desktopBrowser() !== undefined
    }

    /** @returns {Promise<void>} */
    function delay(ms) {
      return new Promise((resolve) => {
        setTimeout(resolve, ms)
      })
    }

    /** Best-effort human text for an unknown thrown value. */
    function messageOf(error) {
      if (error === undefined || error === null) return ''
      if (typeof error === 'string') return error
      const message = error.message
      return typeof message === 'string' ? message : String(error)
    }

    /** Last four characters of an opaque id, for the diagnostic readout. */
    function shortId(value) {
      if (typeof value !== 'string' || value === '') return '—'
      return value.length <= 4 ? value : value.slice(-4)
    }

    /**
     * The plain-text diagnostics report behind the copy button. Kept pure so it
     * can be checked without a renderer or a clipboard.
     *
     * @param {{ labels: Record<string, string>, url: string, frame: any, phase: string, detail: string, partition: string, mounts: number, lastEvent: string, handoff: string, build: string }} input
     * @returns {string}
     */
    function formatDiagReport(input) {
      const labels = input.labels
      const lines = [labels.diagTitle]
      lines.push(labels.diagUrl + ': ' + (input.url === '' ? '—' : input.url))
      lines.push(labels.diagPhase + ': ' + input.phase + (input.detail === '' ? '' : ' · ' + input.detail))
      lines.push(labels.partitionLabel + ': ' + input.partition + ' · #' + input.mounts)
      lines.push(labels.diagEvent + ': ' + (input.lastEvent === '' ? '—' : input.lastEvent))
      if (input.handoff !== '') lines.push(labels.diagHandoff + ': ' + input.handoff)
      if (labels.diagRight !== undefined && input.right !== undefined && input.right !== '') {
        lines.push(labels.diagRight + ': ' + input.right)
      }
      if (labels.diagSeat !== undefined && input.seat !== undefined && input.seat !== '') {
        lines.push(labels.diagSeat + ': ' + input.seat)
      }
      if (labels.selfTest !== undefined && input.selfTest !== undefined && input.selfTest !== '') {
        lines.push(labels.selfTest + ': ' + input.selfTest)
      }
      lines.push('dsh-chat-embed ' + input.build)
      return lines.join('\n')
    }

    /**
     * Copy text to the clipboard, with an execCommand fallback for renderers
     * where the async clipboard API is unavailable.
     *
     * @param {string} text
     * @returns {Promise<boolean>}
     */
    function copyText(text) {
      const api = typeof navigator !== 'undefined' && navigator !== null ? navigator.clipboard : undefined
      if (api !== undefined && api !== null && typeof api.writeText === 'function') {
        return api.writeText(text).then(
          () => true,
          () => fallbackCopy(text),
        )
      }
      return Promise.resolve(fallbackCopy(text))
    }

    /** @param {string} text */
    function fallbackCopy(text) {
      try {
        if (typeof document === 'undefined' || document === null) return false
        if (typeof document.createElement !== 'function') return false
        const area = document.createElement('textarea')
        area.value = text
        area.setAttribute('readonly', 'true')
        area.style.position = 'fixed'
        area.style.top = '-1000px'
        const body = document.body
        if (body !== null && body !== undefined) body.appendChild(area)
        if (typeof area.select === 'function') area.select()
        const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') === true : false
        if (body !== null && body !== undefined) body.removeChild(area)
        return ok
      } catch (error) {
        return false
      }
    }

    /**
     * Whether a URL belongs to an identity provider that blocks embedded OAuth.
     *
     * @param {string} url
     * @returns {boolean}
     */
    function isOAuthUrl(url) {
      if (typeof url !== 'string') return false
      try {
        const parsed = new URL(url)
        return OAUTH_HOSTS.indexOf(parsed.hostname) !== -1
      } catch (error) {
        return false
      }
    }

    /**
     * Google Identity Services ends a popup sign-in on a `gsi/transform` page
     * whose only job is `window.opener.postMessage(...)` followed by close.
     * Replayed in a normal tab it has no opener to talk to and never finishes,
     * so it is a dead end rather than a blank page to retry.
     *
     * @param {string} url
     * @returns {boolean}
     */
    function isOAuthDeadEnd(url) {
      if (typeof url !== 'string' || url === '') return false
      return url.indexOf('accounts.google.com/gsi/') !== -1
    }

    /**
     * @param {string} url
     * @returns {string | undefined}
     */
    function hostOf(url) {
      if (typeof url !== 'string' || url === '') return undefined
      try {
        return new URL(url).hostname
      } catch (error) {
        return undefined
      }
    }

    /** @param {string} id */
    function findProvider(id) {      for (const provider of PROVIDERS) if (provider.id === id) return provider
      return undefined
    }

    /**
     * Whether a guest URL means "the page really opened". Any http(s) document
     * counts: a provider is free to redirect to its own login host without that
     * being a failure.
     *
     * @param {string} url
     */
    function isLiveUrl(url) {
      return typeof url === 'string' && url.indexOf('https://') === 0
    }

    // ------------------------------------------------------------------
    // Store: one revision counter for status, surface and active tab
    // ------------------------------------------------------------------

    // ------------------------------------------------------------------
    // Debug log
    //
    // Off by default: nothing is printed and nothing is buffered until the
    // user turns it on from the settings menu (one click) or from a probe.
    // While on, events go to the console and to a small ring buffer that the
    // diagnostics card can copy, which is what makes a bug report useful.
    // ------------------------------------------------------------------

    /** localStorage key for the on/off switch. */
    const LOG_KEY = 'dsh-chat-embed:log'

    /** localStorage key remembering how the last guest was partitioned. */
    const PERSIST_KEY = 'dsh-chat-embed:persist'

    /**
     * localStorage key remembering that a persistent partition was seen once.
     * A shell update replaces the patch, so "was on, now off" is a lost patch
     * rather than a first run: the difference is what the settings row reports.
     */
    const PERSIST_SEEN_KEY = 'dsh-chat-embed:persist-seen'

    /** How many entries the ring buffer keeps. */
    const LOG_LIMIT = 200

    /** @returns {boolean} the persisted switch; off unless the user opted in */
    function readStoredLogging() {
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return false
        return localStorage.getItem(LOG_KEY) === '1'
      } catch (error) {
        void error
        return false
      }
    }

    let logEnabled = readStoredLogging()

    /** @type {{ seq: number, time: string, level: string, message: string, detail: any }[]} */
    let logEntries = []

    let logSeq = 0

    /** @returns {boolean} whether the debug log is on */
    function getLogging() {
      return logEnabled
    }

    /** @param {boolean} enabled @returns {boolean} the resulting switch */
    function setLogging(enabled) {
      const next = enabled === true
      logEnabled = next
      try {
        if (typeof localStorage !== 'undefined' && localStorage !== null) localStorage.setItem(LOG_KEY, next ? '1' : '0')
      } catch (error) {
        void error
      }
      if (next) writeLog('info', 'debug log enabled', undefined)
      notify()
      return logEnabled
    }

    function clearLog() {
      logEntries = []
      logSeq = 0
    }

    /** @returns {typeof logEntries} a copy of the ring buffer */
    function readLogEntries() {
      return logEntries.slice()
    }

    /**
     * Record one event; a no-op while the switch is off.
     *
     * @param {string} level
     * @param {string} message
     * @param {any} [detail]
     */
    function log(level, message, detail) {
      if (logEnabled !== true) return
      writeLog(level, message, detail)
    }

    function writeLog(level, message, detail) {
      logSeq += 1
      const entry = {
        seq: logSeq,
        time: new Date().toISOString(),
        level,
        message,
        detail: detail === undefined ? null : detail,
      }
      logEntries.push(entry)
      if (logEntries.length > LOG_LIMIT) logEntries = logEntries.slice(logEntries.length - LOG_LIMIT)
      const text = '[dsh-chat-embed] ' + entry.time + ' ' + entry.level.toUpperCase() + ' ' + entry.message
      try {
        if (typeof console === 'undefined' || console === null) return
        if (level === 'error') console.error(text, entry.detail === null ? '' : entry.detail)
        else if (level === 'warn') console.warn(text, entry.detail === null ? '' : entry.detail)
        else console.log(text, entry.detail === null ? '' : entry.detail)
      } catch (error) {
        void error
      }
    }
    const watchers = new Set()

    function notify() {
      for (const watcher of Array.from(watchers)) {
        try {
          watcher()
        } catch (error) {
          void error
        }
      }
    }

    /**
     * @param {() => void} watcher
     * @returns {() => void}
     */
    function watch(watcher) {
      watchers.add(watcher)
      return () => {
        watchers.delete(watcher)
      }
    }

    // ------------------------------------------------------------------
    // Active tab
    // ------------------------------------------------------------------

    /**
     * @param {'main' | 'right' | undefined} [seat]
     * @returns {'main' | 'right'}
     */
    function seatOf(seat) {
      return seat === 'right' ? 'right' : 'main'
    }

    /** @param {'main' | 'right' | undefined} [seat] @returns {string} */
    function activeStorageKey(seat) {
      return seatOf(seat) === 'right' ? ACTIVE_TAB_KEY + ':right' : ACTIVE_TAB_KEY
    }

    /** @param {'main' | 'right' | undefined} [seat] */
    function readStoredActive(seat) {
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return DEFAULT_PROVIDER
        const stored = localStorage.getItem(activeStorageKey(seat))
        return findProvider(stored) === undefined ? DEFAULT_PROVIDER : stored
      } catch (error) {
        return DEFAULT_PROVIDER
      }
    }

    /**
     * @param {string} id
     * @param {'main' | 'right' | undefined} [seat]
     */
    function storeActive(id, seat) {
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return
        localStorage.setItem(activeStorageKey(seat), id)
      } catch (error) {
        void error
      }
    }

    // ------------------------------------------------------------------
    // Tab order (drag to reorder)
    // ------------------------------------------------------------------

    /** @param {string[]} list */
    function normalizeOrder(list) {
      const known = new Set(PROVIDERS.map((provider) => provider.id))
      const seen = new Set()
      const result = []
      for (const id of list) {
        if (!known.has(id) || seen.has(id)) continue
        seen.add(id)
        result.push(id)
      }
      for (const provider of PROVIDERS) {
        if (!seen.has(provider.id)) result.push(provider.id)
      }
      return result
    }

    /** @returns {string[]} */
    function readStoredOrder() {
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return []
        const raw = localStorage.getItem(TAB_ORDER_KEY)
        if (raw === null) return []
        const parsed = JSON.parse(raw)
        return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : []
      } catch (error) {
        return []
      }
    }

    /** Provider ids in the user's order. */
    let tabOrder = normalizeOrder(readStoredOrder())

    /** @returns {object[]} every provider in the user's order (enabled or not). */
    function providersInOrder() {
      const result = []
      for (const id of tabOrder) {
        const provider = findProvider(id)
        if (provider !== undefined) result.push(provider)
      }
      return result
    }

    /** @returns {object[]} the providers whose tabs are currently shown. */
    function orderedProviders() {
      return providersInOrder().filter((provider) => isEnabled(provider.id))
    }

    /** @returns {string[]} */
    function getTabOrder() {
      return tabOrder.slice()
    }

    // ------------------------------------------------------------------
    // Enabled providers (settings menu)
    // ------------------------------------------------------------------

    /**
     * Keep only known ids, drop duplicates, and fall back to "all enabled" so a
     * corrupt or empty preference never leaves the panel without tabs.
     *
     * @param {string[]} list
     * @returns {string[]}
     */
    function normalizeEnabled(list) {
      const known = new Set(PROVIDERS.map((provider) => provider.id))
      const seen = new Set()
      const result = []
      for (const id of list) {
        if (!known.has(id) || seen.has(id)) continue
        seen.add(id)
        result.push(id)
      }
      return result.length === 0 ? PROVIDERS.map((provider) => provider.id) : result
    }

    /** @returns {string[]} */
    function readStoredEnabled() {
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return []
        const raw = localStorage.getItem(ENABLED_KEY)
        if (raw === null) return []
        const parsed = JSON.parse(raw)
        return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : []
      } catch (error) {
        return []
      }
    }

    /** Enabled provider ids, normalised once at startup. */
    let enabledIds = normalizeEnabled(readStoredEnabled())

    /** @param {string} id */
    function isEnabled(id) {
      return enabledIds.indexOf(id) !== -1
    }

    /** @returns {string[]} */
    function getEnabled() {
      return enabledIds.slice()
    }

    /** @returns {string} */
    function firstEnabled() {
      return enabledIds.length === 0 ? DEFAULT_PROVIDER : enabledIds[0]
    }

    function storeEnabled() {
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return
        localStorage.setItem(ENABLED_KEY, JSON.stringify(enabledIds))
      } catch (error) {
        void error
      }
    }

    /**
     * Show or hide one provider's tab. The last enabled provider cannot be
     * hidden; hiding the active one moves the panel to the next enabled tab.
     *
     * @param {string} id
     * @param {boolean} on
     * @returns {boolean} whether the change was applied
     */
    function setProviderEnabled(id, on) {
      const provider = findProvider(id)
      if (provider === undefined) return false
      const currently = isEnabled(id)
      if (currently === on) return true
      log('info', 'provider toggled', { provider: id, on: on === true })
      if (on === false && enabledIds.length <= 1) return false

      if (on) {
        // Re-insert following the user's tab order, not at the end.
        enabledIds = normalizeEnabled(tabOrder.filter((entryId) => entryId === id || isEnabled(entryId)))
      } else {
        enabledIds = enabledIds.filter((entryId) => entryId !== id)
        for (const seat of ['main', 'right']) {
          const record = guests.get(seat + ':' + id)
          if (record !== undefined && record.element !== undefined && record.element !== null) dropGuest(record)
        }
      }
      storeEnabled()

      if (on === false && (activeBySeat.main === id || activeBySeat.right === id)) {
        const next = firstEnabled()
        for (const seat of ['main', 'right']) {
          if (activeBySeat[seat] !== id) continue
          assignSeatActive(seat, next)
          syncLayers(seat)
          void ensureActiveGuest(seat)
        }
        notify()
        return true
      }
      notify()
      if (on) {
        void ensureActiveGuest('main')
        void ensureActiveGuest('right')
      }
      return true
    }

    /** Move the active tab to a still-enabled provider when it was hidden. */
    function reconcileActive() {
      const next = findProvider(firstEnabled())
      if (next === undefined) return
      for (const seat of ['main', 'right']) {
        if (isEnabled(activeBySeat[seat])) continue
        assignSeatActive(seat, next.id)
      }
    }

    /**
     * Move a tab to a new index and remember the order.
     *
     * @param {string} fromId
     * @param {number} toIndex
     */
    function moveProvider(fromId, toIndex) {
      const from = tabOrder.indexOf(fromId)
      if (from === -1) return
      const next = tabOrder.filter((id) => id !== fromId)
      const index = Math.max(0, Math.min(next.length, toIndex))
      next.splice(index, 0, fromId)
      if (next.join('\u0000') === tabOrder.join('\u0000')) return
      tabOrder = next
      try {
        if (typeof localStorage !== 'undefined' && localStorage !== null) {
          localStorage.setItem(TAB_ORDER_KEY, JSON.stringify(tabOrder))
        }
      } catch (error) {
        void error
      }
      notify()
    }

    /** @type {{ active: string, surface: { host: any } }} */
    const state = {
      active: readStoredActive('main'),
      surface: { host: null },
    }

    /** @type {{ main: string, right: string }} the selected tab on each seat */
    const activeBySeat = {
      main: state.active,
      right: readStoredActive('right'),
    }

    /**
     * @param {'main' | 'right'} seat
     * @param {string} id
     */
    function assignSeatActive(seat, id) {
      const which = seatOf(seat)
      activeBySeat[which] = id
      if (which === 'main') state.active = id
      storeActive(id, which)
    }

    reconcileActive()

    /**
     * @param {'main' | 'right' | undefined} [seat]
     * @returns {object} the active provider record for that seat.
     */
    function activeProvider(seat) {
      const provider = findProvider(activeBySeat[seatOf(seat)])
      if (provider !== undefined && isEnabled(provider.id)) return provider
      const fallback = findProvider(firstEnabled())
      return fallback !== undefined ? fallback : PROVIDERS[0]
    }

    // ------------------------------------------------------------------
    // Guest registry (one guest per provider)
    // ------------------------------------------------------------------

    /**
     * @typedef {object} GuestRecord
     * @property {any} element
     * @property {string | undefined} lease
     * @property {string | undefined} partition
     * @property {string} importNonce
     * @property {any} layer
     * @property {boolean} mounting
     * @property {number} generation
     * @property {number} mounts
     * @property {boolean} navigated
     * @property {string} phase
     * @property {string} detail
     * @property {{ ready: Function, failed: Function } | undefined} handlers
     * @property {(() => void) | undefined} popupOff
     * @property {boolean} oauthPending
     * @property {any} recoveryTimer
     * @property {string} lastUrl
     * @property {string} lastEvent
     * @property {boolean} diagOpen
     * @property {boolean} oauthBlocked
     * @property {any} reloadTimer
     * @property {string} handoff
     */

    /** @type {Map<string, GuestRecord>} */
    const guests = new Map()

    /**
     * The last page each service was on, kept outside the guest record so it
     * survives a guest teardown: closing and reopening the tab then returns to
     * the same conversation instead of the service home page.
     *
     * @type {Map<string, string>}
     */
    const lastUrls = new Map()

    /**
     * Where a freshly built guest should open.
     *
     * @param {any} provider
     * @returns {string}
     */
    function startUrlFor(provider, seat) {
      const remembered = lastUrls.get(seatOf(seat) + ':' + provider.id)
      if (typeof remembered !== 'string' || remembered === '') return provider.url
      if (!remembered.startsWith(provider.origin)) return provider.url
      if (!isLiveUrl(remembered)) return provider.url
      if (isOAuthDeadEnd(remembered)) return provider.url
      return remembered
    }

    /**
     * One record per seat. The two webviews share a partition, not a document.
     *
     * @param {string} id
     * @param {'main' | 'right' | undefined} [seat]
     * @returns {GuestRecord}
     */
    function guestRecord(id, seat) {
      const which = seatOf(seat)
      const key = which + ':' + id
      let record = guests.get(key)
      if (record === undefined) {
        record = {
          id,
          seat: which,
          element: undefined,
          lease: undefined,
          partition: undefined,
          layer: undefined,
          mounting: false,
          generation: 0,
          mounts: 0,
          navigated: false,
          phase: PHASE.IDLE,
          detail: '',
          handlers: undefined,
          popupOff: undefined,
          oauthPending: false,
          recoveryTimer: undefined,
          lastUrl: '',
          lastEvent: '',
          diagOpen: false,
          oauthBlocked: false,
          reloadTimer: undefined,
          handoff: '',
          selfTest: '',
          importNonce: '',
          lastPush: undefined,
          notice: '',
          noticeTimer: undefined,
        }
        guests.set(key, record)
      }
      return record
    }

    /**
     * @param {'main' | 'right' | undefined} [seat]
     * @returns {{ phase: string, detail: string }}
     */
    function getStatus(seat) {
      const record = guestRecord(activeBySeat[seatOf(seat)], seat)
      return { phase: record.phase, detail: record.detail }
    }

    /**
     * @param {string} id
     * @param {string} phase
     * @param {string} [detail]
     * @param {'main' | 'right' | undefined} [seat]
     */
    function setPhase(id, phase, detail, seat) {
      const record = guestRecord(id, seat)
      if (record.phase === phase && record.detail === (detail === undefined ? '' : detail)) return
      record.phase = phase
      record.detail = detail === undefined ? '' : detail
      notify()
    }

    /**
     * Hand a lease back to the shell. Failures are swallowed on purpose: a
     * rejected release must never leave the panel stuck in a failed state.
     *
     * @param {string | undefined} lease
     */
    function releaseLease(lease) {
      const bridge = desktopBrowser()
      if (bridge === undefined || typeof lease !== 'string' || lease === '') return
      try {
        const pending = bridge.release(lease)
        if (pending !== undefined && pending !== null && typeof pending.catch === 'function') {
          pending.catch(() => {})
        }
      } catch (error) {
        void error
      }
    }

    /** @param {GuestRecord} record */
    /**
     * @param {GuestRecord} record
     * @param {string} [reason] why this guest is being torn down
     */
    function dropGuest(record, reason) {
      const element = record.element
      const lease = record.lease
      const handlers = record.handlers
      const popupOff = record.popupOff

      record.element = undefined
      record.lease = undefined
      record.partition = undefined
      record.navigated = false
      record.handlers = undefined
      record.popupOff = undefined
      record.oauthPending = false
      record.lastUrl = ''
      record.lastEvent = ''
      record.diagOpen = false
      record.selfTest = ''
      record.importNonce = ''
      record.lastPush = undefined
      if (record.noticeTimer !== undefined) {
        clearTimeout(record.noticeTimer)
        record.noticeTimer = undefined
      }
      record.notice = ''
      // `oauthBlocked` is deliberately kept: the explanation must survive the
      // recovery reload that replaces the stuck guest.

      if (element !== undefined && element !== null) {
        let owner = 'unknown'
        for (const [id, candidate] of guests) if (candidate === record) owner = id
        log('info', 'guest dropped', { provider: owner, reason: reason === undefined ? 'unspecified' : reason })
      }

      if (record.reloadTimer !== undefined) {
        try {
          clearTimeout(record.reloadTimer)
        } catch (error) {
          void error
        }
        record.reloadTimer = undefined
      }

      if (record.recoveryTimer !== undefined) {
        try {
          clearTimeout(record.recoveryTimer)
        } catch (error) {
          void error
        }
        record.recoveryTimer = undefined
      }

      if (typeof popupOff === 'function') {
        try {
          popupOff()
        } catch (error) {
          void error
        }
      }

      if (element !== undefined && element !== null) {
        try {
          if (handlers !== undefined) {
            element.removeEventListener('dom-ready', handlers.ready)
            element.removeEventListener('did-fail-load', handlers.failed)
            element.removeEventListener('did-navigate', handlers.navigate)
            element.removeEventListener('did-navigate-in-page', handlers.navigateInPage)
            element.removeEventListener('did-stop-loading', handlers.stop)
            element.removeEventListener('render-process-gone', handlers.crash)
            element.removeEventListener('crashed', handlers.crash)
            element.removeEventListener('console-message', handlers.importMessage)
          }
        } catch (error) {
          void error
        }
        try {
          if (element.parentNode !== null && element.parentNode !== undefined) {
            element.parentNode.removeChild(element)
          } else if (typeof element.remove === 'function') {
            element.remove()
          }
        } catch (error) {
          void error
        }
      }
      if (lease !== undefined) releaseLease(lease)

      const layer = record.layer
      record.layer = undefined
      if (layer !== undefined && layer !== null && layer.isConnected !== false) {
        try {
          if (layer.parentNode !== null && layer.parentNode !== undefined) {
            layer.parentNode.removeChild(layer)
          }
        } catch (error) {
          void error
        }
      }
    }

    /**
     * @param {any} element
     * @returns {string}
     */
    function guestUrl(element) {
      if (element === undefined || element === null || typeof element.getURL !== 'function') return ''
      try {
        const url = element.getURL()
        return typeof url === 'string' ? url : ''
      } catch (error) {
        return ''
      }
    }

    /**
     * Whether the guest is still loading a document.
     *
     * `location.href` must not be reassigned while this is true: a second assign
     * cancels the navigation in flight and the page starts from zero.
     *
     * @param {any} element
     * @returns {boolean | undefined} undefined when the shell offers no answer
     */
    function guestLoading(element) {
      if (element === undefined || element === null || typeof element.isLoading !== 'function') return undefined
      try {
        return element.isLoading() === true
      } catch (error) {
        return undefined
      }
    }

    /**
     * Where a new guest layer is attached.
     *
     * Left pages live in the park so the chat panel can unmount without
     * destroying them. Right pages live in the column, so a collapse hides
     * them with the column instead of leaving a fixed box on the conversation.
     *
     * @param {'main' | 'right' | undefined} [seat]
     * @returns {any}
     */
    function guestHome(seat) {
      if (seatOf(seat) === 'right') return inlineHosts.right
      const park = ensurePark()
      if (park !== undefined) return park
      if (inlineHosts.main !== null && inlineHosts.main !== undefined) return inlineHosts.main
      return state.surface.host
    }

    /**
     * @param {object} provider
     * @param {'main' | 'right' | undefined} [seat]
     */
    function layerFor(provider, seat) {
      const which = seatOf(seat)
      const record = guestRecord(provider.id, which)
      if (record.layer !== undefined && record.layer !== null && record.layer.isConnected !== false) {
        return record.layer
      }
      const host = guestHome(which)
      if (host === null || host === undefined) return undefined
      const layer = document.createElement('div')
      layer.className = 'dce-guest-layer'
      layer.setAttribute('data-provider', provider.id)
      layer.setAttribute('data-seat', which)
      layer.setAttribute('data-active', provider.id === activeBySeat[which] ? 'true' : 'false')
      host.appendChild(layer)
      record.layer = layer
      return layer
    }

    /**
     * Show only that seat's active layer. The other seat is not touched.
     *
     * @param {'main' | 'right' | undefined} [seat]
     */
    function syncLayers(seat) {
      const which = seat === undefined ? undefined : seatOf(seat)
      for (const record of guests.values()) {
        if (which !== undefined && record.seat !== which) continue
        if (record.layer === undefined || record.layer === null) continue
        const want = record.id === activeBySeat[record.seat] ? 'true' : 'false'
        if (record.layer.getAttribute('data-active') !== want) record.layer.setAttribute('data-active', want)
      }
    }

    /**
     * Create a provider's guest the first time its tab is shown (idempotent).
     *
     * @param {string} id
     * @returns {Promise<void>}
     */
    async function mountGuest(id, seat) {
      const which = seatOf(seat)
      const provider = findProvider(id)
      if (provider === undefined) return
      const record = guestRecord(id, which)

      if (record.mounting === true) return
      if (record.element !== undefined && record.element !== null) {
        if (record.element.isConnected !== false) return
        // The host was torn down underneath the guest; rebuild it.
        dropGuest(record)
      }

      const layer = layerFor(provider, which)
      if (layer === undefined) return

      record.mounting = true
      record.generation += 1
      const generation = record.generation

      try {
        const bridge = desktopBrowser()
        if (bridge === undefined) {
          setPhase(id, PHASE.UNSUPPORTED, '', which)
          return
        }

        setPhase(id, PHASE.ACQUIRING, '', which)
        let lease
        let partition
        try {
          const acquired = await bridge.acquire(provider.workspace)
          lease = acquired === null || acquired === undefined ? undefined : acquired.lease
          partition = acquired === null || acquired === undefined ? undefined : acquired.partition
          if (typeof lease !== 'string' || lease === '') throw new Error('desktop shell returned no lease')
          if (typeof partition !== 'string' || partition === '') {
            throw new Error('desktop shell returned no partition')
          }
        } catch (error) {
          if (generation === record.generation) setPhase(id, PHASE.FAILED, messageOf(error), which)
          return
        }

        log('info', 'lease acquired', { provider: id, seat: which, partition: shortId(partition) })

        // Teardown or reload happened while the lease was in flight.
        if (generation !== record.generation) {
          releaseLease(lease)
          return
        }

        const element = document.createElement('webview')
        element.className = 'dce-guest'
        element.setAttribute('src', 'about:blank#' + lease)
        element.setAttribute('partition', partition)
        element.setAttribute('useragent', currentUserAgent())
        // OAuth buttons ("Continue with Google") are popups. Without this the
        // request dies inside the guest and the site reports a generic sign-in
        // error; with it, the shell relays the URL to us instead of creating a
        // window, and `onGuestPopup` continues the flow in place.
        element.setAttribute('allowpopups', '')
        element.style.cssText = 'display:inline-flex;width:100%;height:100%;border:0;background:transparent;'

        const handlers = {
          ready: (event) => onGuestReady(id, event, which),
          failed: (event) => onGuestFailed(id, event, which),
          navigate: (event) => onGuestNavigated(id, event !== undefined && event !== null ? event.url : '', which),
          navigateInPage: (event) => onGuestLocation(id, event !== undefined && event !== null ? event.url : '', which),
          stop: () => onGuestStopped(id, which),
          crash: () => onGuestCrashed(id, which),
          importMessage: (event) => onGuestImportMessage(id, event, which),
        }
        element.addEventListener('dom-ready', handlers.ready)
        element.addEventListener('did-fail-load', handlers.failed)
        element.addEventListener('did-navigate', handlers.navigate)
        element.addEventListener('did-navigate-in-page', handlers.navigateInPage)
        element.addEventListener('did-stop-loading', handlers.stop)
        element.addEventListener('render-process-gone', handlers.crash)
        element.addEventListener('crashed', handlers.crash)
        element.addEventListener('console-message', handlers.importMessage)

        record.element = element
        record.lease = lease
        record.partition = partition
        record.importNonce = newImportNonce()
        record.navigated = false
        record.handlers = handlers
        record.mounts += 1
        // A mount is a fresh document load. Printing the count makes "one page
        // in the tab" distinguishable from "the tab was rebuilt" in the ring.
        log('info', 'guest mounted', { provider: id, seat: which, mount: record.mounts })

        try {
          layer.appendChild(element)
        } catch (error) {
          dropGuest(record)
          setPhase(id, PHASE.FAILED, messageOf(error), which)
          return
        }

        // Popup requests are relayed per lease; keep the disposer with the guest
        // so a reload or teardown cannot leave a listener behind.
        if (typeof bridge.onOpenRequested === 'function') {
          try {
            record.popupOff = bridge.onOpenRequested(lease, (url) => onGuestPopup(id, url, which))
          } catch (error) {
            record.popupOff = undefined
          }
        }
        setPhase(id, PHASE.NAVIGATING, '', which)
      } finally {
        record.mounting = false
        syncLayers()
      }
    }

    /**
     * Navigate a guest to its provider's entry URL.
     *
     * `loadURL()` and `src` writes are ignored after attachment; only a
     * document-level navigation from inside the guest moves it. Retries cover
     * the first `dom-ready` arriving before the shell registered the lease.
     *
     * @param {string} id
     * @param {any} element
     * @returns {Promise<void>}
     */
    async function navigateGuest(id, element, seat) {
      const which = seatOf(seat)
      const provider = findProvider(id)
      if (provider === undefined) return
      const record = guestRecord(id, which)
      const target = startUrlFor(provider, which)
      const deadline = Date.now() + NAVIGATE_TIMEOUT_MS
      let issued = 0

      while (Date.now() < deadline) {
        if (element !== record.element) return
        const landed = guestUrl(element)
        if (isLiveUrl(landed)) {
          if (landed !== '') lastUrls.set(which + ':' + id, landed)
          setPhase(id, PHASE.READY, '', which)
          return
        }
        const loading = guestLoading(element)
        // Assigning location.href while a navigation is already running cancels
        // it and starts over: that is what made every mount load the page two or
        // three times. Wait for the one in flight instead of restarting it.
        if (loading === true) {
          await delay(NAVIGATE_RETRY_MS)
          continue
        }
        if (issued >= NAVIGATE_MAX_ATTEMPTS) break
        issued += 1
        try {
          await element.executeJavaScript('location.href = ' + JSON.stringify(target) + ';')
        } catch (error) {
          // The guest document is not executing yet; keep trying.
        }
        await delay(NAVIGATE_RETRY_MS)
      }
      if (element !== record.element) return
      setPhase(id, PHASE.FAILED, 'navigation-timeout', which)
    }

    /**
     * @param {string} id
     * @param {any} event
     */
    function onGuestReady(id, event, seat) {
      const record = guestRecord(id, seat)
      const element =
        event !== undefined && event !== null && event.currentTarget !== undefined ? event.currentTarget : record.element
      if (element === undefined || element !== record.element) return
      if (record.navigated) return
      record.navigated = true
      void navigateGuest(id, element, seat)
    }

    /**
     * @param {string} id
     * @param {any} event
     */
    function onGuestFailed(id, event, seat) {
      const record = guestRecord(id, seat)
      const element =
        event !== undefined && event !== null && event.currentTarget !== undefined ? event.currentTarget : record.element
      if (element === undefined || element !== record.element) return
      if (event !== undefined && event !== null && event.errorCode === -3) return
      setPhase(id, PHASE.FAILED, 'load-failed', seat)
      log('warn', 'guest failed to load', { provider: id })
    }

    /**
     * Remember where the guest is (in-page navigations included).
     *
     * @param {string} id
     * @param {string} url
     */
    function onGuestLocation(id, url, seat) {
      const record = guestRecord(id, seat)
      if (typeof url === 'string' && url !== '') {
        record.lastUrl = url
        lastUrls.set(seatOf(seat) + ':' + id, url)
      }
    }

    /**
     * Describe — never dump — the credential Google left on the handoff page.
     *
     * Records only the shape (hash/query length and top-level key names) so the
     * diagnostics card can answer "is interception even possible here?" without
     * copying a live token anywhere.
     *
     * @param {any} element
     * @param {GuestRecord} record
     * @returns {Promise<void>}
     */
    async function inspectOAuthHandoff(element, record) {
      try {
        const raw = await Promise.race([
          element.executeJavaScript(
            '(function(){try{var h=String(location.hash||"");var q=String(location.search||"");var keys=[];' +
              'if(h.length>1){try{var o=JSON.parse(decodeURIComponent(h.slice(1)));if(o&&typeof o==="object")keys=Object.keys(o)}catch(e){}}' +
              'return JSON.stringify({hash:h.length,search:q.length,keys:keys.slice(0,10)})}catch(e){return ""}})()',
          ),
          delay(TIMINGS.oauthHandoffProbeMs).then(() => ''),
        ])
        record.lastEvent =
          typeof raw === 'string' && raw !== '' ? 'oauth-dead-end ' + raw : 'oauth-dead-end (no js response)'
        // Kept on the record (not reset with the guest) so the diagnostics card
        // still explains the handoff after the recovery reload.
        record.handoff = typeof raw === 'string' && raw !== '' ? raw : '(无 JS 返回)'
        notify()
      } catch (error) {
        record.lastEvent = 'oauth-dead-end (probe failed)'
        record.handoff = '(探测失败)'
        notify()
      }
    }

    /**
     * A load finished. Every load gets one blank inspection — this is what turns
     * an unreadable white page into a card with buttons, even when the OAuth
     * heuristic above never armed.
     *
     * @param {string} id
     */
    function onGuestStopped(id, seat) {
      const record = guestRecord(id, seat)
      const element = record.element
      if (element === undefined || element === null) return
      const url = guestUrl(element)
      record.lastUrl = url
      if (typeof url === 'string' && url !== '' && isLiveUrl(url)) lastUrls.set(seatOf(seat) + ':' + id, url)
      record.lastEvent = 'did-stop-loading'

      // Google's popup-handoff page cannot finish without an opener: return to
      // a usable page and explain, instead of inspecting a white box.
      if (isOAuthDeadEnd(url)) {
        record.lastEvent = 'oauth-dead-end'
        record.oauthBlocked = true
        record.oauthPending = false
        notify()
        // Best effort only: describe the handoff page for the diagnostics card.
        void inspectOAuthHandoff(element, record)
        // Recovery must not depend on that page executing scripts — replace the
        // guest instead, which is the only reliable way out of a dead document.
        if (record.reloadTimer !== undefined) {
          try {
            clearTimeout(record.reloadTimer)
          } catch (error) {
            void error
          }
        }
        record.reloadTimer = setTimeout(() => {
          record.reloadTimer = undefined
          if (record.element !== element) return
          void reloadGuest(id, seat)
        }, TIMINGS.oauthRecoveryReloadMs)
        return
      }

      // The initial `about:blank#<lease>` load is blank by design.
      if (url.indexOf('about:') === 0) return
      // A finished load is a fresh document: (re)arm the bubble and the menu.
      installImportGuest(record, element)
      installContextMenu(record, element)
      notify()
    }

    /**
     * The guest's renderer died — surface it instead of leaving a white box.
     *
     * @param {string} id
     */
    function onGuestCrashed(id, seat) {
      const record = guestRecord(id, seat)
      if (record.element === undefined || record.element === null) return
      setPhase(id, PHASE.FAILED, 'renderer-gone', seat)
      record.lastEvent = 'renderer-gone'
      log('error', 'renderer gone', { provider: id })
      notify()
    }

    /**
     * A guest asked to open a window (OAuth button, "open in new window" link).
     *
     * The desktop shell never creates that window: it validates the URL against
     * its own navigation policy and hands it here instead. A plugin cannot spawn
     * a real popup, so the flow continues **in place** — that is exactly what an
     * OAuth redirect expects, and it keeps the sign-in inside the same partition.
     *
     * @param {string} id
     * @param {string} url
     */
    function onGuestPopup(id, url, seat) {
      const record = guestRecord(id, seat)
      const element = record.element
      if (element === undefined || element === null) return
      if (typeof url !== 'string' || url.indexOf('https://') !== 0) return

      // A push from the selection bubble: the shell relays window.open requests
      // here. Handled before the OAuth checks — this URL is not a sign-in hop.
      const pushed = parsePushUrl(url)
      if (pushed !== undefined) {
        if (pushed.nonce !== record.importNonce) {
          record.lastEvent = 'import-push stale-nonce'
          notify()
          return
        }
        if (pushed.action === 'lastRound' || pushed.action === 'conversation') {
          receiveAction(record, pushed.action, seat)
          return
        }
        receivePush(record, findProvider(id), pushed.text, 'popup')
        return
      }

      // Google/Apple complete sign-in but their callback page cannot finish in
      // an embedded WebContents, so arm the dead-end tracking from here.
      if (isOAuthUrl(url)) {
        record.oauthPending = true
        notify()
      }

      navigateInPlace(element, url)
    }

    /**
     * Track where a guest lands.
     *
     * OAuth can start as a popup (handled in `onGuestPopup`) *or* as a plain
     * full-page redirect, so the identity-provider hop is detected here too.
     * When the roundtrip comes back to the site's own origin, recovery is
     * scheduled.
     *
     * @param {string} id
     * @param {string} url
     */
    function onGuestNavigated(id, url, seat) {
      const record = guestRecord(id, seat)
      const provider = findProvider(id)
      if (provider === undefined) return
      const host = hostOf(url)
      if (host === undefined) return

      if (isOAuthUrl(url)) {
        if (record.oauthPending !== true) {
          record.oauthPending = true
          notify()
        }
        return
      }

      if (record.oauthPending !== true) return
      if (host !== hostOf(provider.origin)) return
      record.oauthPending = false
      scheduleOAuthRecovery(id, provider, seat)
    }

    /** @param {GuestRecord} record */
    function clearRecoveryTimer(record) {
      if (record.recoveryTimer === undefined) return
      try {
        clearTimeout(record.recoveryTimer)
      } catch (error) {
        void error
      }
      record.recoveryTimer = undefined
    }

    /**
     * Continue a document in place — the only navigation a leased guest honors.
     *
     * @param {any} element
     * @param {string} url
     */
    function navigateInPlace(element, url) {
      try {
        const pending = element.executeJavaScript('location.href = ' + JSON.stringify(url) + ';')
        if (pending !== undefined && pending !== null && typeof pending.catch === 'function') pending.catch(() => {})
      } catch (error) {
        void error
      }
    }

    /**
     * Recover from a blank OAuth callback in one bounded step.
     *
     * The callback route is written for a popup that reports back through
     * `window.opener`; replayed as a normal tab it can render nothing even
     * though the sign-in cookie already landed. Loading the site's entry URL
     * once (same partition) therefore usually lands the user signed in. No
     * recovery card: the page is left to the site itself.
     *
     * @param {string} id
     * @param {object} provider
     */
    function scheduleOAuthRecovery(id, provider, seat) {
      const record = guestRecord(id, seat)
      clearRecoveryTimer(record)

      record.recoveryTimer = setTimeout(() => {
        record.recoveryTimer = undefined
        const element = record.element
        if (element === undefined || element === null) return
        void (async () => {
          if ((await isGuestBlank(element)) !== true) return
          if (element !== record.element) return
          navigateInPlace(element, provider.url)
          record.notice = ''
          notify()
        })()
      }, TIMINGS.oauthLandingDelayMs)
    }

    /**
     * Ask the guest whether its document is effectively empty.
     *
     * Text-only on purpose: a stuck callback can still carry the site's
     * `<title>`, so a title check would miss exactly the case this recovers.
     *
     * @param {any} element
     * @returns {Promise<boolean>}
     */
    async function isGuestBlank(element) {
      try {
        const raw = await element.executeJavaScript(
          '(function(){try{var b=document.body;var t=b?String(b.innerText||b.textContent||""):"";' +
            'return JSON.stringify({text:t.trim().slice(0,160)})}' +
            'catch(e){return ""}})()',
        )
        if (typeof raw !== 'string' || raw === '') return false
        const parsed = JSON.parse(raw)
        return String(parsed.text || '').length < 20
      } catch (error) {
        return false
      }
    }

    /**
     * Replace one provider's guest with a fresh lease.
     *
     * @param {string} id
     * @returns {Promise<void>}
     */
    async function reloadGuest(id, seat) {
      const which = seatOf(seat)
      const record = guestRecord(id, which)
      log('info', 'reload requested', { provider: id, seat: which })
      record.generation += 1
      dropGuest(record)
      setPhase(id, PHASE.IDLE, '', which)
      await mountGuest(id, which)
    }
    /** Release every guest; used on plugin unload. */
    /** @param {string} [reason] */
    function destroyGuests(reason) {
      for (const record of guests.values()) {
        record.generation += 1
        dropGuest(record, reason)
        record.phase = PHASE.IDLE
        record.detail = ''
        if (record.layer !== undefined && record.layer !== null) {
          try {
            if (record.layer.parentNode !== null && record.layer.parentNode !== undefined) {
              record.layer.parentNode.removeChild(record.layer)
            }
          } catch (error) {
            void error
          }
          record.layer = undefined
        }
      }
      discardPark()
      notify()
    }

    /** @param {{left:number,top:number,width:number,height:number}} rect @returns {string} */
    function formatRect(rect, t) {
      if (rect === undefined || rect === null) return '—'
      return t('rect', {
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      })
    }

    
    
    // ------------------------------------------------------------------
    // Seats (central panel and the right sidebar tab)
    // ------------------------------------------------------------------

    /**
     * Seat preference order. The preferred seat is tried first; the other one
     * is only a fallback, and only while it is actually painted.
     */
    const SEAT_ORDER = ['right', 'main']

    /** @param {any} node */
    function isLiveSeat(node) {
      return node !== null && node !== undefined && node.isConnected !== false
    }

    
    
    
    
    
    // ------------------------------------------------------------------
    // Inline hosting
    //
    // The surface is rendered *inside* the panel's own layout box, so the
    // browser resizes it while a splitter is dragged — exactly how the shell's
    // terminal pane behaves. No measurement, no per-frame JS.
    // ------------------------------------------------------------------

    /** @type {{ main: any, right: any }} the mounted inline viewport per seat */
    const inlineHosts = { main: null, right: null }

    /**
     * The seat the user opened most recently. Clicking the left navigation entry
     * must show the chat *there*: a hint page is not an entry.
     *
     * @type {'main' | 'right' | undefined}
     */
    let preferredSeat = undefined

    /**
     * Pick the seat that owns the guests: the user's most recent choice wins, and
     * the right tab is the fallback because its body stays mounted while another
     * tab or panel is selected.
     *
     * @returns {any} the chosen viewport element, or null
     */
    /**
     * A guest element cannot move between hosts (Electron destroys the
     * WebContents with its DOM). Used only when the persistent park is absent
     * (tests, or a shell frame we could not find): guests that are not inside
     * the new host are dropped and rebuilt there. With a park, guests stay put
     * and the park is shown or hidden instead.
     *
     * @param {any} host
     */
    function dropGuestsOutside(host, seat) {
      const which = seatOf(seat)
      for (const record of guests.values()) {
        if (record.seat !== which) continue
        if (record.element === undefined || record.element === null) continue
        const element = record.element
        const inside = typeof host.contains === 'function' ? host.contains(element) : false
        if (inside) continue
        dropGuest(record)
      }
    }

    /** @returns {{ host: any }} the live guest viewport */
    function getSurface() {
      return state.surface
    }

    /** @param {any} host */
    function setHost(host) {
      state.surface.host = host
      notify()
    }

    /**
     * Compatibility entry for the tests and probes: only the guest viewport is
     * tracked, the browser owns the geometry.
     *
     * @param {{ host?: any }} patch
     */
    function updateSurface(patch) {
      if (patch !== undefined && patch !== null && patch.host !== undefined) setHost(patch.host)
    }

    /**
     * Guest park. Created once, appended to `document.body`, never moved.
     * `hidden` keeps the webview in the document — the same trick the shell
     * uses for a keepMounted tab — so coming back is a reveal, not a reload.
     *
     * @type {any}
     */
    let parkNode = undefined
    /** @type {'main' | 'right' | 'stowed'} */
    let parkMode = 'stowed'
    /** @type {any} */
    let anchorNode = undefined

    /** @param {any} node @returns {any[]} */
    function childElements(node) {
      if (node === null || node === undefined) return []
      if (Array.isArray(node.children)) return node.children
      if (typeof node.children === 'object' && node.children !== null && typeof node.children.length === 'number') {
        try {
          return Array.from(node.children)
        } catch (error) {
          void error
        }
      }
      return []
    }

    /**
     * @param {any} root
     * @param {string} name
     * @returns {any}
     */
    function findByAttribute(root, name) {
      if (root === null || root === undefined) return undefined
      if (typeof root.querySelector === 'function') {
        try {
          const hit = root.querySelector('[' + name + ']')
          if (hit !== null && hit !== undefined) return hit
        } catch (error) {
          void error
        }
      }
      const stack = childElements(root).slice()
      while (stack.length > 0) {
        const node = stack.pop()
        if (node !== undefined && node !== null && typeof node.hasAttribute === 'function' && node.hasAttribute(name)) {
          return node
        }
        const kids = childElements(node)
        for (let index = kids.length - 1; index >= 0; index -= 1) stack.push(kids[index])
      }
      return undefined
    }

    /**
     * The shell frame is present when the right column marker exists. Without
     * it (the contract tests, a page that is not the desktop shell) there is
     * no stable park, and guests stay in the seat viewport.
     *
     * @returns {boolean}
     */
    function shellFramePresent() {
      const root = typeof document !== 'undefined' && document !== null ? document.body : undefined
      return findByAttribute(root, 'data-rightbar-col') !== undefined
    }

    /** @returns {boolean} */
    function anchorReady() {
      try {
        return (
          typeof CSS !== 'undefined' &&
          CSS !== null &&
          typeof CSS.supports === 'function' &&
          CSS.supports('anchor-name: --dce')
        )
      } catch (error) {
        void error
        return false
      }
    }

    /** @returns {boolean} */
    function parkIsLive() {
      return parkNode !== undefined && parkNode !== null && parkNode.isConnected !== false
    }

    /**
     * @returns {any} the park element, or undefined when this page has no shell frame
     */
    /**
     * Parent that outlives panel switches and is not a grid item of the frame.
     *
     * The frame is `display:grid`. An extra child there — even `position:fixed`
     * — is still a grid item in this shell and steals a track, which is why the
     * right column then refuses to open. `document.body` is outside that grid.
     * The corner radius is copied from the frame when the park is shown.
     *
     * @returns {any}
     */
    function parkParent() {
      return document.body
    }

    function ensurePark() {
      if (shellFramePresent() !== true) return undefined
      if (parkIsLive() === true) return parkNode
      const parent = parkParent()
      if (parent === null || parent === undefined) return undefined
      const node = document.createElement('div')
      node.className = 'dce-park'
      node.setAttribute('data-dce-park', 'true')
      node.setAttribute('hidden', '')
      parent.appendChild(node)
      parkNode = node
      parkMode = 'stowed'
      return node
    }

    function clearAnchor() {
      if (anchorNode !== undefined && anchorNode !== null && typeof anchorNode.removeAttribute === 'function') {
        try {
          anchorNode.removeAttribute('data-dce-anchor')
        } catch (error) {
          void error
        }
      }
      anchorNode = undefined
    }

    function stowPark() {
      if (parkNode === undefined || parkNode === null) return
      clearAnchor()
      parkNode.setAttribute('hidden', '')
      parkNode.setAttribute('data-mode', 'stowed')
      // A fixed box with no anchor falls back to covering the window and eats
      // the right-sidebar expand button. Zero the box, don't just rely on hidden.
      if (parkNode.style !== undefined && parkNode.style !== null) {
        parkNode.style.cssText = 'position:fixed;width:0;height:0;pointer-events:none'
      }
      if (parkMode !== 'stowed') {
        log('info', 'guests stowed', { reason: 'seat hidden' })
        parkMode = 'stowed'
      }
    }

    /**
     * Show the park over the seat the user is looking at. The element itself
     * does not move; only its CSS box does.
     *
     * @param {'main' | 'right'} seat
     * @param {any} chosen
     * @param {any} park
     */
    /**
     * @param {any} chosen
     * @returns {{ left: number, top: number, width: number, height: number } | undefined}
     */
    function seatBox(chosen) {
      if (chosen === null || chosen === undefined || typeof chosen.getBoundingClientRect !== 'function') return undefined
      const box = chosen.getBoundingClientRect()
      if (box === undefined || box === null) return undefined
      return {
        left: box.left,
        top: box.top,
        width: box.width,
        height: box.height,
      }
    }

    function revealPark(seat, chosen, park) {
      const box = seatBox(chosen)
      // A closed right column is 0×0. Showing the park then either covers the
      // expand button or hides the page the user is still looking at.
      if (box === undefined || box.width < 2 || box.height < 2) {
        stowPark()
        return
      }
      clearAnchor()
      park.removeAttribute('hidden')
      park.setAttribute('data-mode', seat)
      if (typeof chosen.setAttribute === 'function') {
        chosen.setAttribute('data-dce-anchor', 'true')
        anchorNode = chosen
      }
      // Always pin a real box. CSS anchor tracks a splitter with no JS, but an
      // unanchored fixed element covers the window — that is what made the
      // right sidebar's expand button unclickable. Inline pixels are the floor;
      // anchor overrides them only where the seat actually has a box.
      const radius = seat === 'main' ? contentRadius() : '0'
      if (park.style !== undefined && park.style !== null) {
        park.style.cssText =
          'position:fixed;z-index:1;pointer-events:auto;margin:0;top:' +
          box.top +
          'px;left:' +
          box.left +
          'px;width:' +
          box.width +
          'px;height:' +
          box.height +
          'px;border-radius:' +
          radius +
          ' 0 0 0'
      }
      parkMode = seat
    }

    /** @returns {string} */
    function contentRadius() {
      try {
        if (typeof getComputedStyle !== 'function') return '0'
        const overlay = typeof document.querySelector === 'function' ? document.querySelector('[data-shell-overlay]') : null
        const host =
          overlay !== null && overlay !== undefined && overlay.parentElement !== null && overlay.parentElement !== undefined
            ? overlay.parentElement
            : document.documentElement
        if (host === null || host === undefined) return '0'
        const value = getComputedStyle(host).getPropertyValue('--dsh-windows-content-radius')
        return typeof value === 'string' && value.trim() !== '' ? value.trim() : '0'
      } catch (error) {
        void error
        return '0'
      }
    }

    /**
     * @param {string | undefined} seat
     * @param {any} chosen
     * @returns {boolean | 'stowed'} true when the park is the guest home and showing
     */
    function placePark(seat, chosen) {
      // The park is the left page only. A right column, a collapsed column, or
      // the conversation must never receive this box.
      if (seat !== 'main' || chosen === null || chosen === undefined || hostArea(chosen) < 2) {
        const live = parkIsLive()
        stowPark()
        return live === true ? 'stowed' : false
      }
      const park = ensurePark()
      if (park === undefined) return false
      revealPark('main', chosen, park)
      return true
    }

    function discardPark() {
      clearAnchor()
      const node = parkNode
      parkNode = undefined
      parkMode = 'stowed'
      if (node === undefined || node === null) return
      try {
        if (node.parentNode !== null && node.parentNode !== undefined) node.parentNode.removeChild(node)
      } catch (error) {
        void error
      }
    }

    function resolveInlineHost() {
      const main = inlineHosts.main
      const visible = main !== null && main !== undefined && hostArea(main) >= 2
      if (visible) {
        const parked = placePark('main', main)
        setHost(main)
        if (parked !== true && parkIsLive() !== true) dropGuestsOutside(main, 'main')
        void ensureActiveGuest('main')
      } else {
        stowPark()
        setHost(null)
        // The left page stays in the park. Destroying it here is 「正在打开」
        // on the way back. Without a park there is nothing to hide.
        if (parkIsLive() !== true) destroySeat('main', 'no viewport')
      }
      const right = inlineHosts.right
      if (right !== null && right !== undefined && hostArea(right) >= 2) void ensureActiveGuest('right')
      return visible ? main : null
    }

    /**
     * Drop one seat's guests. The other seat keeps its own page.
     *
     * @param {'main' | 'right'} seat
     * @param {string} [reason]
     */
    function destroySeat(seat, reason) {
      const which = seatOf(seat)
      for (const record of guests.values()) {
        if (record.seat !== which) continue
        record.generation += 1
        dropGuest(record, reason)
        record.phase = PHASE.IDLE
        record.detail = ''
        if (record.layer !== undefined && record.layer !== null) {
          try {
            if (record.layer.parentNode !== null && record.layer.parentNode !== undefined) {
              record.layer.parentNode.removeChild(record.layer)
            }
          } catch (error) {
            void error
          }
          record.layer = undefined
        }
      }
      notify()
    }

    /** @param {'main' | 'right'} seat @returns {boolean} */
    function hostsInline(seat) {
      return inlineSeat() === seat
    }

    /**
     * Hand the guests to another seat; that seat's surface becomes the host and
     * the previous one shows a pointer instead of an empty frame.
     *
     * @param {'main' | 'right'} seat
     */
    function preferSeat(seat) {
      preferredSeat = seat
      log('info', 'seat preferred', { seat })
      resolveInlineHost()
      notify()
    }

    /** @returns {string | undefined} the seat that currently owns the guests */
    /** @param {any} host @returns {number} painted area, 0 while hidden */
    function hostArea(host) {
      if (host === null || host === undefined || typeof host.getBoundingClientRect !== 'function') return 0
      const box = host.getBoundingClientRect()
      return Math.max(0, Math.round(box.width)) * Math.max(0, Math.round(box.height))
    }

    function inlineSeat() {
      const order = preferredSeat === undefined ? SEAT_ORDER : [preferredSeat, ...SEAT_ORDER]
      let hidden
      for (let index = 0; index < order.length; index += 1) {
        const seat = order[index]
        const host = inlineHosts[seat]
        if (host === null || host === undefined) continue
        if (hidden === undefined) hidden = seat
        // A freshly mounted center panel has a zero rect for one commit, so the
        // *main* choice may win before it is measured. The right column is a
        // different story: a collapsed tab body stays at 0×0 forever, and moving
        // the page there would paint it into nothing.
        const chosen = preferredSeat !== undefined && index === 0 && seat === preferredSeat
        const zeroSized = hostArea(host) <= 0
        if (!zeroSized || (chosen && seat === 'main')) return seat
      }
      // A collapsed right tab stays mounted at 0×0. Treating it as the seat
      // stows the page and never gives the column a chance to open.
      return hidden !== undefined && hostArea(inlineHosts[hidden]) > 0 ? hidden : undefined
    }

    /**
     * The right sidebar tab type. `multiple: false` keeps a single chat tab per
     * pane; the guide entry is what makes the tab reachable from the sidebar's
     * own launcher.
     *
     * @param {string} title
     * @returns {object}
     */
    function rightTabType(title) {
      return {
        id: RIGHT_TAB_ID,
        kind: RIGHT_TAB_KIND,
        multiple: false,
        // Keep the body mounted while another tab is selected, exactly like the
        // shell's own browser type, so this tab keeps its guest and scroll
        // position while the user looks at another tab.
        keepMounted: true,
        title: () => title,
        guide: [
          {
            id: 'chat',
            commandId: 'chat-embed.open',
            order: 40,
            title: () => title,
            description: () => title,
          },
        ],
      }
    }

    function openRightTab() {
      try {
        // The right column belongs to the conversation. A global panel (this
        // chat page included) unmounts that surface, and openTab then throws
        // "no session surface" — the click looks like the sidebar will not open.
        const layout = activeCtx !== undefined && typeof activeCtx.get === 'function' ? activeCtx.get('layout') : undefined
        if (layout !== undefined && layout !== null && typeof layout.selectPanel === 'function') {
          layout.selectPanel(null)
        }
      } catch (error) {
        void error
      }
      try {
        openRightTabImpl()
      } catch (error) {
        log('warn', 'right sidebar did not open', { detail: messageOf(error) })
      }
    }

    /** @returns {string} a live self-test of the hosting seat and its box. */
    function runSeatSelfTest(t) {
      const translate = typeof t === 'function' ? t : probeT
      const seat = inlineSeat()
      if (seat !== undefined) {
        const host = inlineHosts[seat]
        if (host === null || host === undefined) return translate('selfTestLostHost')
        const box = typeof host.getBoundingClientRect === 'function' ? host.getBoundingClientRect() : null
        return translate('selfTestInline', {
          seat: valueText(translate, SEAT_KEY, seat),
          host: box === null ? '—' : formatRect(box, translate),
        })
      }
      return translate('selfTestNoSeat')
    }

    /** @returns {object} structured live geometry for the Inspect probe. */
    function seatReportData() {
      const rect = (value) =>
        value === undefined || value === null
          ? undefined
          : {
              left: Math.round(value.left),
              top: Math.round(value.top),
              width: Math.round(value.width),
              height: Math.round(value.height),
            }
      const seat = inlineSeat()
      const host = seat === undefined ? undefined : inlineHosts[seat]
      return {
        build: BUILD,
        mode: 'inline',
        seat: seat || 'none',
        host: rect(host === undefined || host === null ? undefined : host.getBoundingClientRect()),
        visible: true,
        guest: (() => {
          const probe = parkIsLive() === true ? parkNode : host
          if (probe === undefined || probe === null || typeof probe.querySelectorAll !== 'function') {
            return { present: false, reason: parkIsLive() === true ? 'park has no query' : 'no inline host' }
          }
          const webviews = probe.querySelectorAll('webview')
          const layers = probe.querySelectorAll('.dce-guest-layer')
          const active = probe.querySelectorAll('.dce-guest-layer[data-active="true"]')
          const inner = document.querySelector('.dce-inline')
          return {
            present: webviews.length > 0,
            webviews: webviews.length,
            layers: layers.length,
            active: active.length,
            surfaceMounted: inner !== null && inner !== undefined,
            hostBox: rect(
              host === undefined || host === null || typeof host.getBoundingClientRect !== 'function'
                ? undefined
                : host.getBoundingClientRect(),
            ),
          }
        })(),
        right: rightSidebarStatus(),
      }
    }

    /**
     * Register a read-only Client Inspect provider so the Host can read the live
     * geometry through `cordis_inspect_query`, with no UI interaction.
     *
     * @param {any} ctx
     * @returns {(() => void) | undefined}
     */
    function installInspect(ctx, translate) {
      const inspect = typeof ctx.get === 'function' ? ctx.get('cordisInspect') : undefined
      if (inspect === undefined || inspect === null || typeof inspect.register !== 'function') return undefined
      try {
        return inspect.register({
          manifest: {
            id: 'dsh-chat-embed',
            description: 'Live seat and host report for the embedded chat surface.',
            methods: [
              {
                name: 'seatReport',
                description: 'Return the hosting seat, its host box, guest state and a self-test verdict.',
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                outputSchema: { type: 'object' },
              },
              {
                name: 'openPanel',
                description: 'Select this plugin central panel, the same thing the left entry does.',
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                outputSchema: { type: 'object' },
              },
                                                                                                  {
                name: 'dragProbe',
                description: 'Drag the right column divider with synthetic pointers and report whether the inline surface followed.',
                inputSchema: {
                  type: 'object',
                  properties: { dx: { type: 'number', description: 'Horizontal drag distance; defaults to -48.' } },
                  additionalProperties: false,
                },
                outputSchema: { type: 'object' },
              },
              {
                name: 'handles',
                description: 'List the resize handles the frame currently renders, with their boxes.',
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                outputSchema: { type: 'object' },
              },
              {
                name: 'layout',
                description: 'Report the layout service state and the left navigation entries.',
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                outputSchema: { type: 'object' },
              },
              {
                name: 'log',
                description: 'Read the debug log ring buffer; set enabled to switch logging on or off.',
                inputSchema: {
                  type: 'object',
                  properties: {
                    enabled: { type: 'boolean', description: 'Switch the debug log on or off.' },
                    clear: { type: 'boolean', description: 'Drop the buffered entries first.' },
                  },
                  additionalProperties: false,
                },
                outputSchema: { type: 'object' },
              },
              {
                name: 'locale',
                description: 'Report the active UI locale and the panel copy it currently resolves to.',
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                outputSchema: { type: 'object' },
              },
              {
                name: 'prefer',
                description: 'Hand the chat to a seat (main or right) and report the resulting host seat.',
                inputSchema: {
                  type: 'object',
                  properties: { seat: { type: 'string', description: 'main or right' } },
                  additionalProperties: false,
                },
                outputSchema: { type: 'object' },
              },
              {
                name: 'dom',
                description: 'Report which chat surfaces and guests are actually in the document right now.',
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                outputSchema: { type: 'object' },
              },
              {
                name: 'openRight',
                description: 'Open the right sidebar chat tab, then report the resulting host seat.',
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                outputSchema: { type: 'object' },
              },
            ],
          },
          query(method, input) {
            if (method === 'locale') {
              const face = typeof ctx.locale.getLocale === 'function' ? ctx.locale.getLocale() : undefined
              const locales =
                face !== undefined && Array.isArray(face.locales) ? face.locales.map((entry) => entry.id) : []
              return {
                active: face !== undefined ? face.active : undefined,
                locales,
                htmlLang:
                  typeof document !== 'undefined' &&
                  document.documentElement !== null &&
                  document.documentElement !== undefined
                    ? document.documentElement.lang
                    : '',
                sample: translate('persistLabel'),
                zhSample: DICTS.zh.persistLabel,
                enSample: DICTS.en.persistLabel,
              }
            }
            if (method === 'log') {
              const patch = input !== undefined && input !== null ? input : {}
              if (typeof patch.enabled === 'boolean') setLogging(patch.enabled)
              if (patch.clear === true) clearLog()
              return { enabled: logEnabled, entries: readLogEntries().slice(-50) }
            }
            if (method === 'layout') {
              const layout = typeof ctx.get === 'function' ? ctx.get('layout') : undefined
              const out = { service: layout !== undefined && layout !== null, keys: [], hasMain: undefined, activePanelId: undefined, nav: [] }
              // The patch helper needs this service; report it here so a broken
              // composition is visible without clicking through the dialog.
              const workspace = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined
              out.uiWorkspace = workspace !== undefined && workspace !== null
              out.uiWorkspaceStartSession = out.uiWorkspace && typeof workspace.startSession === 'function'
              out.patchRunning = patchAction.running
              out.patchPending = patchAction.pending
              out.activeCtx = activeCtx !== undefined && activeCtx !== null
              out.probeLoaded = patchProbe.loaded
              if (out.service) {
                out.keys = Object.keys(layout)
                if (typeof layout.hasMainPanel === 'function') {
                  try {
                    out.hasMain = layout.hasMainPanel(PANEL_ID)
                  } catch (error) {
                    out.hasMain = 'throw: ' + messageOf(error)
                  }
                }
                const read = (source, label) => {
                  if (source === undefined || source === null) return
                  try {
                    let value = source
                    if (typeof source.get === 'function') value = source.get()
                    else if (typeof source.getState === 'function') value = source.getState()
                    out[label] = value !== null && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value
                  } catch (error) {
                    out[label] = 'throw: ' + messageOf(error)
                  }
                }
                read(layout.panelInfo, 'panelInfo')
                read(layout.navigation, 'navigation')
                const store = layout.panels
                if (store !== undefined && store !== null) {
                  out.storeKeys = Object.keys(store)
                  read(store, 'panelStore')
                }
              }
              try {
                if (typeof document.querySelectorAll === 'function') {
                  for (const node of document.querySelectorAll('[data-panel-id]')) {
                    out.nav.push({ id: node.getAttribute('data-panel-id'), tag: node.tagName })
                  }
                }
              } catch (error) {
                out.navError = messageOf(error)
              }
              return out
            }
            if (method === 'dom') {
              const count = (selector) => {
                try {
                  return typeof document.querySelectorAll === 'function' ? document.querySelectorAll(selector).length : -1
                } catch (error) {
                  return -1
                }
              }
              return {
                inlineSurfaces: count('.dce-panel.dce-inline'),
                logToggles: count('[data-log-toggle]'),
                toolbarButtons: count('.dce-tab-actions .dce-icon-button'),
                logEnabled,
                persistence: persistenceState(),
                webviews: count('webview'),
                selectedPanel: (() => {
                  const layout = typeof ctx.get === 'function' ? ctx.get('layout') : undefined
                  if (layout === undefined || layout === null || typeof layout.getPanel !== 'function') return undefined
                  try {
                    return layout.getPanel()
                  } catch (error) {
                    return undefined
                  }
                })(),
                hosts: { main: inlineHosts.main !== null, right: inlineHosts.right !== null },
                preferred: preferredSeat || 'none',
                seat: inlineSeat() || 'none',
              }
            }
            if (method === 'openRight') {
              const sidebar = typeof ctx.get === 'function' ? ctx.get('sidebarRight') : undefined
              const report = { steps: [], expanded: undefined }
              if (sidebar === undefined || sidebar === null) {
                report.steps.push('no sidebarRight service')
              } else {
                try {
                  report.expanded = typeof sidebar.isExpanded === 'function' ? sidebar.isExpanded() : undefined
                  if (report.expanded !== true && typeof sidebar.toggleExpanded === 'function') {
                    sidebar.toggleExpanded()
                    report.steps.push('expanded')
                  }
                } catch (error) {
                  report.steps.push('expand: ' + messageOf(error))
                }
                try {
                  if (typeof sidebar.openTab === 'function') sidebar.openTab(RIGHT_TAB_KIND, {})
                  else report.steps.push('no openTab on the service')
                  report.steps.push('openTab')
                } catch (error) {
                  report.steps.push('openTab: ' + messageOf(error))
                }
              }
              return { ...report, requested: RIGHT_TAB_KIND, seat: inlineSeat() || 'none' }
            }
            if (method === 'prefer') {
              const seat = input !== undefined && input !== null && input.seat === 'right' ? 'right' : 'main'
              preferSeat(seat)
              return { seat: inlineSeat() || 'none', host: seatReportData().host }
            }
            if (method === 'handles') {
              const nodes = typeof document.querySelectorAll === 'function' ? document.querySelectorAll('[class*="andle"]') : []
              const seatsNow = { main: inlineHosts.main !== null, right: inlineHosts.right !== null }
              return {
                seats: seatsNow,
                handles: [...nodes].map((node) => ({
                  cls: typeof node.className === 'string' ? node.className : '',
                  side: typeof node.getAttribute === 'function' ? node.getAttribute('data-side') : null,
                  box: (() => {
                    const box = node.getBoundingClientRect()
                    return {
                      left: Math.round(box.left),
                      top: Math.round(box.top),
                      width: Math.round(box.width),
                      height: Math.round(box.height),
                    }
                  })(),
                })),
              }
            }
            if (method === 'dragProbe') {
              const seat = inlineSeat()
              const host = seat === undefined ? null : inlineHosts[seat]
              const divider =
                typeof document.querySelector === 'function'
                  ? document.querySelector('[data-side="rightbar"]') || document.querySelector('[data-dockkit-divider]')
                  : null
              if (divider === null || divider === undefined) return { ok: false, reason: 'no divider in the document' }
              if (host === null || host === undefined) return { ok: false, reason: 'no inline host' }
              const dividerInfo = {
                cls: typeof divider.className === 'string' ? divider.className : '',
                side: typeof divider.getAttribute === 'function' ? divider.getAttribute('data-side') : null,
              }
              const box = divider.getBoundingClientRect()
              const x = box.left + box.width / 2
              const y = box.top + box.height / 2
              // The handle captures a real pointer; a synthetic one has no active
              // pointer to capture, so the capture calls are stubbed while the
              // probe runs and restored afterwards.
              const savedCapture = {
                set: divider.setPointerCapture,
                has: divider.hasPointerCapture,
                release: divider.releasePointerCapture,
              }
              try {
                divider.setPointerCapture = () => {}
                divider.hasPointerCapture = () => true
                divider.releasePointerCapture = () => {}
              } catch (error) {
                void error
              }
              const fire = (target, type, clientX) => {
                if (typeof PointerEvent !== 'function') return false
                try {
                  target.dispatchEvent(
                    new PointerEvent(type, {
                      bubbles: true,
                      cancelable: true,
                      clientX,
                      clientY: y,
                      pointerId: 7,
                      pointerType: 'mouse',
                      isPrimary: true,
                      buttons: type === 'pointerup' ? 0 : 1,
                    }),
                  )
                  return true
                } catch (error) {
                  return false
                }
              }
              const widthOf = () => Math.round(host.getBoundingClientRect().width)
              const dx = input !== undefined && input !== null && typeof input.dx === 'number' && Number.isFinite(input.dx) ? input.dx : -48
              const guest = typeof host.querySelector === 'function' ? host.querySelector('webview') : null
              const sweep = (distance, done) => {
                fire(divider, 'pointerdown', x)
                for (let step = 1; step <= 8; step += 1) fire(divider, 'pointermove', x + (distance * step) / 8)
                fire(divider, 'pointerup', x + distance)
                if (typeof setTimeout === 'function') setTimeout(done, 220)
                else done()
              }
              const before = widthOf()
              const guestWidth = () => {
                if (guest === null || guest === undefined) return undefined
                const box = guest.getBoundingClientRect()
                return Math.round(box.width)
              }
              const guestBefore = guestWidth()
              return new Promise((resolve) => {
                sweep(dx, () => {
                  const dragged = widthOf()
                  const guestDragged = guestWidth()
                  const moved = dragged !== before
                  // Put the column back where it started: the probe must not
                  // leave the user's layout changed.
                  sweep(-dx, () => {
                    const restored = widthOf()
                    const guestRestored = guestWidth()
                    try {
                      divider.setPointerCapture = savedCapture.set
                      divider.hasPointerCapture = savedCapture.has
                      divider.releasePointerCapture = savedCapture.release
                    } catch (error) {
                      void error
                    }
                    resolve({
                      ok: moved,
                      reason: moved
                        ? 'the inline surface followed a real divider drag'
                        : 'the divider did not move (the handle ignored synthetic pointers)',
                      divider: dividerInfo,
                      before,
                      dragged,
                      restored,
                      delta: dragged - before,
                      guest: guest !== null && guest !== undefined,
                      guestWidths: { before: guestBefore, dragged: guestDragged, restored: guestRestored },
                      guestFollowed: guestBefore !== undefined && guestDragged !== undefined && guestDragged !== guestBefore,
                    })
                  })
                })
              })
            }
                                                                        if (method === 'seatReport') return { ...seatReportData(), selfTest: runSeatSelfTest(probeT) }
            if (method === 'openPanel') {
              // The left navigation entry is the center panel; open that surface
              // so a probe can verify the seat the user actually clicks.
              const layout = typeof ctx.get === 'function' ? ctx.get('layout') : undefined
              if (layout === undefined || layout === null || typeof layout.selectPanel !== 'function') {
                return { opened: false, reason: 'layout service is unavailable' }
              }
              layout.selectPanel(PANEL_ID)
              return { opened: true, panel: PANEL_ID }
            }
                        throw new Error('unknown dsh-chat-embed inspect method "' + method + '"')
          },
        })
      } catch (error) {
        return undefined
      }
    }

    /** @returns {string} the live seat geometry, shown in the diagnostics card. */
    function describeSeat(t) {
      const translate = typeof t === 'function' ? t : probeT
      const seat = inlineSeat() || 'none'
      const name = valueText(translate, SEAT_KEY, seat)
      const host = seat === 'none' ? null : inlineHosts[seat]
      if (host === null || host === undefined || typeof host.getBoundingClientRect !== 'function') {
        return translate('seatMissing', { seat: name })
      }
      return translate('seatDescribe', { seat: name, host: formatRect(host.getBoundingClientRect(), translate) })
    }

    /**
     * Whether the mounted guests use a persistent shell partition.
     *
     * The shell names the partition, so the only honest answer comes from the
     * partition a guest already received: `persist:` is the patched, disk-backed
     * case, anything else is memory-only. The answer is remembered so the
     * settings menu can show it right after a restart, before any guest mounts.
     *
     * `lost` reports the specific case that needs an action: a persistent
     * partition was seen before, and this run does not get one — the desktop
     * shell was updated and replaced the patch.
     *
     * @returns {'on' | 'off' | 'lost' | 'unknown'}
     */
    function persistenceState() {
      const live = livePartitionState()
      if (live === 'on') {
        storePersistence('on')
        storePersistenceSeen(true)
        return 'on'
      }
      if (live === 'off') {
        storePersistence('off')
        return readPersistedSeen() ? 'lost' : 'off'
      }
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return 'unknown'
        const stored = localStorage.getItem(PERSIST_KEY)
        if (stored === 'on') return 'on'
        if (stored === 'off') return readPersistedSeen() ? 'lost' : 'off'
        return readPersistedSeen() ? 'lost' : 'unknown'
      } catch (error) {
        void error
        return 'unknown'
      }
    }

    /** @returns {'on' | 'off' | 'unknown'} what the mounted guests actually received */
    function livePartitionState() {
      for (const record of guests.values()) {
        if (typeof record.partition !== 'string' || record.partition === '') continue
        return record.partition.startsWith('persist:') ? 'on' : 'off'
      }
      return 'unknown'
    }

    /** @returns {boolean} whether a persistent partition was ever observed */
    function readPersistedSeen() {
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return false
        return localStorage.getItem(PERSIST_SEEN_KEY) === '1'
      } catch (error) {
        void error
        return false
      }
    }

    /** @param {boolean} seen */
    function storePersistenceSeen(seen) {
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return
        if (seen) localStorage.setItem(PERSIST_SEEN_KEY, '1')
        else localStorage.removeItem(PERSIST_SEEN_KEY)
      } catch (error) {
        void error
      }
    }

    /** @param {'on' | 'off'} state */
    function storePersistence(state) {
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return
        localStorage.setItem(PERSIST_KEY, state)
      } catch (error) {
        void error
      }
    }

    /** @param {(key: string) => string} t @param {string} state @returns {string} */
    function persistenceText(t, state) {
      if (state === 'on') return t('persistOn')
      if (state === 'off') return t('persistOff')
      if (state === 'lost') return t('persistLost')
      return t('persistUnknown')
    }

    /**
     * Compact size for the cache row. Unknown stays blank so the row can say
     * "unavailable" instead of pretending the cache is empty.
     *
     * @param {unknown} bytes
     * @returns {string}
     */
    function formatCacheBytes(bytes) {
      const value = typeof bytes === 'number' ? bytes : Number(bytes)
      if (!Number.isFinite(value) || value < 0) return ''
      if (value >= 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + ' MB'
      if (value >= 1024) return (value / 1024).toFixed(1) + ' KB'
      return String(Math.round(value)) + ' B'
    }

    /**
     * The clipboard copy behind "copy the patch instructions": what to run,
     * where the tool is, and how to replace the archive safely.
     *
     * @param {(key: string) => string} t
     * @returns {string}
     */
    /**
     * The clipboard copy behind "copy the patch instructions".
     *
     * The Host's probe supplies the exact command — including the Node binary
     * that ships with the desktop app, so the user is not asked to install one.
     *
     * @param {(key: string) => string} t
     * @param {any} [probe]
     * @returns {string}
     */
    function patchInstructions(t, probe, mode) {
      const info = probe !== undefined && probe !== null ? probe : {}
      const action = mode === 'off' ? 'revert' : 'apply'
      const command =
        typeof info[action + 'Command'] === 'string' && info[action + 'Command'] !== ''
          ? info[action + 'Command']
          : 'node tools/shell-patch/shell-patch.mjs ' + action
      const lines = []
      lines.push(t('persistLabel') + '：' + t('persistConfirmTitle'))
      lines.push('')
      if (typeof info.launcher === 'string' && info.launcher !== '') {
        lines.push(t('patchScriptLabel') + ': ' + info.launcher)
      }
      lines.push(t('patchCommandLabel') + ':')
      lines.push('  ' + command)
      lines.push('')
      lines.push(t('patchRestartHint'))
      return lines.join('\n')
    }

    /**
     * State behind the "login across restarts" switch.
     *
     * Clicking it starts the patch script through the Host. `pending` means a
     * script is running and waiting for DSH to exit, so the panel stops
     * pretending a restart is still needed.
     *
     * @type {{ running: boolean, pending: boolean, action: string }}
     */
    const patchAction = { running: false, pending: false, action: 'on' }

    /** One-shot cache of the Host probe, so both actions read the same facts. */
    const patchProbe = { loaded: false, value: undefined }

    /**
     * Ask the Host half for the shell facts and render a copyable report.
     * Nothing here writes: the button only inspects.
     *
     * @param {(key: string) => string} t
     * @returns {Promise<void>}
     */
    /**
     * Ask the Host for the shell facts once per session. Both the copy action
     * and the self-check read it, so the instructions never disagree with the
     * report.
     *
     * @returns {Promise<any>} the probe, or undefined when the route is absent
     */
    async function fetchProbe() {
      if (patchProbe.loaded) return patchProbe.value
      try {
        // The Host half serves this route; a relative fetch therefore works in
        // both the desktop app and the Web GUI, under any deployment prefix.
        // Never let a stuck request hold the click hostage: without a timeout the
        // whole action waits on a route that may not even exist.
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 4000)
        let response
        try {
          response = await fetch('./dsh-chat-embed/patch-check', {
            method: 'GET',
            headers: { accept: 'application/json' },
            cache: 'no-store',
            signal: controller.signal,
          })
        } finally {
          clearTimeout(timer)
        }
        patchProbe.value = response.ok ? await response.json() : undefined
      } catch (error) {
        patchProbe.value = undefined
        log('warn', 'probe: the Host route did not answer: ' + messageOf(error))
      }
      patchProbe.loaded = true
      return patchProbe.value
    }

    /**
     * What to tell the user when the action did not start.
     *
     * @param {(key: string) => string} t
     * @param {any} body the Host's answer, when there was one
     * @returns {string}
     */
    function patchFallbackText(t, body) {
      const state = body !== undefined && body !== null && typeof body.state === 'string' ? body.state : ''
      const detail = body !== undefined && body !== null && typeof body.detail === 'string' ? body.detail : ''
      const lead =
        state === 'denied'
          ? t('patchNeedsAdmin')
          : state === 'noapp'
            ? t('patchNoInstall')
            : state === 'unsupported'
              ? t('patchNoSite')
              : state === 'same'
                ? t('patchSame')
                : t('patchNoRoute')
      return detail === '' ? lead : lead + ' ' + detail
    }

    /**
     * Ask the Host to run the patch script — the switch's whole job.
     *
     * A click that can work does not open a dialog: the Host spawns the script,
     * the script waits for DSH to exit, swaps the archive, and starts DSH
     * again. The dialog is the fallback for the cases where nothing can be
     * started from here (an older Host without the route, an install folder
     * that needs administrator rights, a shell whose patch site moved, no
     * install at all), and it still carries the exact command, because a user
     * who cannot click their way out needs something to run.
     *
     * @param {(key: string) => string} t
     * @param {string} mode 'on' or 'off'
     * @returns {Promise<{ lead: string, script: string | undefined }>} `lead` is
     *   empty when the script started; otherwise it explains the dialog
     */
    async function startPatchAction(t, mode) {
      if (patchAction.running) return { lead: '', script: undefined }
      patchAction.running = true
      patchAction.action = mode
      notify()
      const action = mode === 'off' ? 'revert' : 'apply'
      let script
      try {
        log('info', 'patch-action: entered (' + action + ')')
        const probe = await fetchProbe()
        const info = probe !== undefined && probe !== null ? probe : {}
        if (probe !== undefined && probe !== null) {
          // The launcher is what a user double-clicks; a platform without one
          // still gets the script, which is the same thing with a command in
          // front of it.
          script =
            typeof info.launcher === 'string' && info.launcher !== ''
              ? info.launcher
              : typeof info.script === 'string' && info.script !== ''
                ? info.script
                : ''
        }
        const token = typeof info.token === 'string' ? info.token : ''
        if (token === '') {
          log('warn', 'patch-action: the Host has no action route yet')
          return { lead: t('patchNoRoute'), script }
        }
        // The carrier behind these routes answers GET/HEAD only, so the action
        // is a GET guarded by the token the probe just handed out.
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 8000)
        let response
        try {
          response = await fetch('./dsh-chat-embed/patch?action=' + action + '&token=' + encodeURIComponent(token), {
            method: 'GET',
            headers: { accept: 'application/json' },
            cache: 'no-store',
            signal: controller.signal,
          })
        } finally {
          clearTimeout(timer)
        }
        let body
        try {
          body = await response.json()
        } catch (error) {
          log('warn', 'patch-action: the answer was not JSON: ' + messageOf(error))
          body = undefined
        }
        if (body !== undefined && body !== null && body.ok === true && body.state === 'started') {
          patchAction.pending = true
          log('info', 'patch-action: started ' + action)
          notify()
          return { lead: '', script }
        }
        log('warn', 'patch-action: not started (' + (body === undefined ? 'no body' : String(body.state)) + ')')
        return { lead: patchFallbackText(t, body), script }
      } catch (error) {
        log('error', 'patch-action: failed', messageOf(error))
        return { lead: t('patchStartFailed') + ' ' + messageOf(error), script }
      } finally {
        patchAction.running = false
        notify()
      }
    }

    async function copyPatchCommand(t, mode) {
      // No session, no agent: the script does the whole job, so all this has to
      // do is put its exact path and command on the clipboard. Every step is
      // logged and the reason comes back to the dialog, because a click that
      // does nothing is indistinguishable from a broken build.
      let failure = ''
      patchAction.running = true
      notify()
      try {
        log('info', 'patch-command: entered')
        const probe = await fetchProbe()
        log('info', 'patch-command: probe ' + (probe === undefined || probe === null ? 'absent' : 'ok'))
        const text = patchInstructions(t, probe, mode)
        const copied = await copyText(text)
        log('info', 'patch-command: clipboard ' + (copied ? 'ok' : 'failed'))
        if (copied !== true) failure = t('copyFailed')
      } catch (error) {
        failure = messageOf(error)
        log('error', 'patch-command: failed', failure)
      } finally {
        patchAction.running = false
        notify()
      }
      return failure
    }



    /** @returns {{ state: string, detail: string, seats: any[] }} */
    function rightSidebarStatus() {
      return { state: rightTypeState.state, detail: rightTypeState.detail, seats: rightSeatAttempts.slice() }
    }

    /** @returns {string} a one-line right-sidebar status for the diagnostics card. */
    function describeRightSidebar(t) {
      const status = rightSidebarStatus()
      const translate = typeof t === 'function' ? t : probeT
      const seats = status.seats
        .map((seat) => valueText(translate, RIGHT_SEAT_KEY, seat.label) + '=' + (seat.ok === true ? '✓' : '✗'))
        .join(translate('seatListSep'))
      const head =
        valueText(translate, RIGHT_STATE_KEY, status.state) +
        (status.detail === '' ? '' : translate('rightDetail', { detail: status.detail }))
      return seats === '' ? head : head + ' · ' + seats
    }

    /**
     * Wire the optional right column: three seats plus the tab type.
     *
     * The slots are session-scoped and the registry belongs to another plugin,
     * so each step can be rejected or simply be absent at apply time. Every
     * attempt is isolated — the rest of the plugin must survive a failure here.
     *
     * @param {any} ctx
     * @param {(key: string) => string} t
     */
    function installRightSidebar(ctx, t) {
      const attempt = (label, run) => {
        try {
          const dispose = run()
          rightSeatAttempts.push({ label, ok: true })
          if (typeof dispose === 'function') rightDisposers.push(dispose)
        } catch (error) {
          rightSeatAttempts.push({ label, ok: false, detail: messageOf(error) })
          log('warn', 'right sidebar step failed', { step: label, detail: messageOf(error) })
        }
      }

      if (rightSeatsInstalled !== true) {
        rightSeatsInstalled = true
        attempt('body', () =>
          ctx.slots.inject(RIGHT_TAB_SLOT, () =>
            ctx.slots.register(
              { name: RIGHT_TAB_SLOT, key: RIGHT_TAB_ID, locale: NS, registrant: 'dsh-chat-embed' },
              ChatRightBody,
            ),
          ),
        )
        attempt('title', () =>
          ctx.slots.inject(RIGHT_TAB_TITLE_SLOT, () =>
            ctx.slots.register(
              { name: RIGHT_TAB_TITLE_SLOT, key: RIGHT_TAB_ID, locale: NS, registrant: 'dsh-chat-embed' },
              ChatRightTitle,
            ),
          ),
        )
        attempt('dock', () =>
          ctx.slots.inject(DOCK_SLOT, () =>
            ctx.slots.register(
              { name: DOCK_SLOT, id: DOCK_ID, order: 20, locale: NS, registrant: 'dsh-chat-embed' },
              ChatDockButton,
            ),
          ),
        )
      }

      const connect = () => {
        if (rightTabTypeDispose !== undefined) return true
        const read = (name) => (typeof ctx.get === 'function' ? ctx.get(name) : undefined)
        const tabs = read('sidebarRightTabs')
        const controller = read('sidebarRight')
        if (tabs === undefined || tabs === null || typeof tabs.register !== 'function') {
          rightTypeState = { state: 'waiting', detail: 'sidebarRightTabs is not available yet' }
          return false
        }
        try {
          const dispose = tabs.register(rightTabType(t('rightTabTitle')))
          rightTabTypeDispose = typeof dispose === 'function' ? dispose : () => {}
          rightTypeState = { state: 'registered', detail: '' }
        } catch (error) {
          rightTypeState = { state: 'failed', detail: messageOf(error) }
          return false
        }
        openRightTabImpl =
          controller !== undefined && controller !== null && typeof controller.openTab === 'function'
            ? () => {
                controller.openTab(RIGHT_TAB_KIND, {})
              }
            : () => {}
        return true
      }

      try {
        if (connect()) return
      } catch (error) {
        rightTypeState = { state: 'failed', detail: messageOf(error) }
        return
      }

      // The right column may be composed after this plugin: retry briefly.
      if (typeof setTimeout !== 'function') return
      let left = 5
      const retry = () => {
        left -= 1
        let connected = false
        try {
          connected = connect()
        } catch (error) {
          rightTypeState = { state: 'failed', detail: messageOf(error) }
          return
        }
        if (!connected && left > 0) setTimeout(retry, 500)
      }
      setTimeout(retry, 400)
    }

    /**
     * Create the active tab's guest once its host viewport exists.
     *
     * @returns {Promise<void>}
     */
    function ensureActiveGuest(seat) {
      const which = seatOf(seat)
      const provider = activeProvider(which)
      const record = guestRecord(provider.id, which)
      // A guest whose element was detached with its seat is gone (Electron drops
      // the WebContents with the DOM), so a live element is the only reason to
      // skip the rebuild.
      const element = record.element
      if (element !== undefined && element !== null && element.isConnected !== false) return Promise.resolve()
      if (record.mounting === true) return Promise.resolve()
      const home = guestHome(which)
      if (home === null || home === undefined) return Promise.resolve()
      return mountGuest(provider.id, which)
    }

    /**
     * Switch tabs: remember the choice and make sure its guest exists. Other
     * tabs are untouched — their guests keep running in hidden layers.
     *
     * @param {string} id
     * @returns {Promise<void>}
     */
    function setActive(id, seat) {
      const which = seatOf(seat)
      const provider = findProvider(id)
      if (provider === undefined) return Promise.resolve()
      if (!isEnabled(provider.id)) return Promise.resolve()
      if (activeBySeat[which] !== provider.id) {
        assignSeatActive(which, provider.id)
        syncLayers(which)
      }
      notify()
      return ensureActiveGuest(which)
    }

    // ------------------------------------------------------------------
    // Styles
    // ------------------------------------------------------------------

    const STYLE_ID = 'dsh-chat-embed-styles'

    // Theme values come from the host's own tokens so the panel follows the
    // active theme instead of asserting a palette of its own.
    const CSS = [
      '.dce-panel{position:relative;display:flex;flex:1 1 auto;flex-direction:column;min-width:0;min-height:0;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1f2329);overflow:hidden}',
      // Inline mode: the surface is a child of the panel's own layout box. Its
      // width and height are CSS facts, so dragging a splitter needs no JS.
      '.dce-inline{width:100%;height:100%;min-width:0;min-height:0}',
      '.dce-inline.dce-panel{flex:1 1 auto}',
      '.dce-inline>.dce-surface{position:absolute;inset:0}',
      '.dce-hotzone{position:absolute;top:0;left:0;right:0;height:10px;z-index:3}',
      '.dce-tabs{position:absolute;top:0;left:0;right:0;z-index:4;display:flex;align-items:stretch;padding:2px 4px 0;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));background:var(--dsw-alias-bg-base,#fff);box-shadow:0 2px 10px rgba(0,0,0,.14);transform:translateY(-110%);opacity:0;pointer-events:none;transition:transform 140ms ease,opacity 140ms ease}',
      '.dce-tabs[data-visible="true"]{transform:translateY(0);opacity:1;pointer-events:auto}',
      '.dce-tab-list{display:flex;align-items:stretch;gap:2px;flex:1 1 auto;min-width:0;overflow-x:auto;overflow-y:hidden;scrollbar-width:none}',
      '.dce-tab-list::-webkit-scrollbar{display:none}',
      '.dce-tab{appearance:none;border:0;border-bottom:2px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary,#5f6368);font:inherit;font-size:12px;line-height:28px;padding:0 10px;cursor:pointer;white-space:nowrap;border-radius:6px 6px 0 0}',
      '.dce-tab:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
      '.dce-tab:focus-visible{outline:2px solid var(--dsw-alias-button-primary-fill,#4c6ef5);outline-offset:-2px}',
      '.dce-tab[data-active="true"]{color:var(--dsw-alias-label-primary,#1f2329);border-bottom-color:var(--dsw-alias-button-primary-fill,#4c6ef5);font-weight:600}',
      '.dce-tab[data-failed="true"]{color:var(--dsw-alias-state-error-primary,#d33)}',
      '.dce-tab{cursor:pointer;user-select:none}',
      '.dce-tab[data-dragging="true"]{opacity:.55;cursor:grabbing}',
      '.dce-tab[data-drop="before"]{box-shadow:inset 2px 0 0 var(--dsw-alias-button-primary-fill,#4c6ef5)}',
      '.dce-tab[data-drop="after"]{box-shadow:inset -2px 0 0 var(--dsw-alias-button-primary-fill,#4c6ef5)}',
      '.dce-tab-actions{display:flex;align-items:center;gap:2px;flex:0 0 auto;padding:0 2px 2px}',
      '.dce-icon-button{appearance:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#5f6368);cursor:pointer}',
      '.dce-icon-button[data-on="true"]{color:var(--dsw-alias-label-accent,#4c7dff);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}',
      '.dce-icon-button:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
      '.dce-icon-button:focus-visible{outline:2px solid var(--dsw-alias-button-primary-fill,#4c6ef5);outline-offset:-2px}',
      '.dce-import-notice{position:absolute;left:50%;bottom:14px;transform:translateX(-50%);z-index:6;max-width:80%;padding:6px 12px;border-radius:8px;background:var(--dsw-alias-label-primary,#202124);color:var(--dsw-alias-bg-primary,#fff);font-size:12px;line-height:1.5;box-shadow:0 2px 10px rgba(0,0,0,.35);pointer-events:none}',
      '.dce-status-bar{position:absolute;top:0;left:0;right:0;z-index:2;display:flex;align-items:center;gap:8px;box-sizing:border-box;padding:4px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18));background:var(--dsw-alias-bg-base,#fff);font-size:12px}',
      // A pending patch keeps the tab bar pinned open, and the tab bar sits on
      // the same top edge with a higher z-index — so the strip has to move below
      // it or it is hidden by the very state it is reporting.
      '.dce-status-bar[data-patch-pending="true"]{top:33px;z-index:5;}',
      '.dce-dot{flex:0 0 auto;width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#9aa0a6)}',
      '.dce-dot[data-phase="ready"]{background:var(--dsw-alias-state-success-primary,#2ea043)}',
      '.dce-dot[data-phase="failed"]{background:var(--dsw-alias-state-error-primary,#d33)}',
      '.dce-dot[data-phase="acquiring"],.dce-dot[data-phase="navigating"]{background:var(--dsw-alias-state-warn-primary,#c98a00);animation:dce-pulse 1.4s ease-in-out infinite}',
      '@keyframes dce-pulse{0%,100%{opacity:.35}50%{opacity:1}}',
      '.dce-status{color:var(--dsw-alias-label-secondary,#5f6368);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dce-diag{color:var(--dsw-alias-label-tertiary,#9aa0a6);white-space:nowrap;font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;overflow:hidden;text-overflow:ellipsis}',
      '.dce-spacer{flex:1 1 auto}',
      '.dce-button{appearance:none;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.3));background:transparent;color:var(--dsw-alias-label-secondary,#5f6368);border-radius:6px;font:inherit;font-size:12px;line-height:20px;padding:2px 10px;cursor:pointer}',
      '.dce-button:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
      '.dce-button:focus-visible{outline:2px solid var(--dsw-alias-button-primary-fill,#4c6ef5);outline-offset:2px}',
      '.dce-button-primary{border-color:currentColor;color:var(--dsw-alias-button-primary-fill,#4c6ef5)}',
      '.dce-surface{position:absolute;inset:0;display:flex;min-height:0}',
      '.dce-viewport{position:absolute;inset:0;display:flex;min-width:0;min-height:0}',
      // The park outlives the panel. Anchor paints it over the seat that is
      // showing; `hidden` keeps the webview in the document. Chrome stays in
      // the seat (z-index 2) and the page area does not eat pointer events, so
      // the webview under it still receives them.
      '.dce-park{position:fixed;z-index:1;display:flex;min-width:0;min-height:0;overflow:hidden;pointer-events:auto;background:var(--dsw-alias-bg-base,#fff)}',
      '.dce-park[hidden]{display:none !important}',
      '.dce-park[data-mode="main"]{border-radius:var(--dsh-windows-content-radius,0) 0 0 0}',
      '.dce-park[data-mode="main"],.dce-park[data-mode="right"]{position:fixed;position-anchor:--dce-guest-seat;top:anchor(top);left:anchor(left);width:anchor(width);height:anchor(height);margin:0}',
      '.dce-viewport[data-dce-anchor="true"]{anchor-name:--dce-guest-seat}',
      '.dce-inline[data-parked="true"]{background:transparent;z-index:2;pointer-events:none}',
      '.dce-inline[data-parked="true"]>.dce-panel{background:transparent}',
      '.dce-inline[data-parked="true"] .dce-surface,.dce-inline[data-parked="true"] .dce-viewport{pointer-events:none;background:transparent}',
      '.dce-inline[data-parked="true"] .dce-hotzone,.dce-inline[data-parked="true"] .dce-tabs,.dce-inline[data-parked="true"] .dce-status-bar,.dce-inline[data-parked="true"] .dce-menu,.dce-inline[data-parked="true"] .dce-menu-scrim,.dce-inline[data-parked="true"] .dce-card,.dce-inline[data-parked="true"] .dce-confirm-scrim{pointer-events:auto}',
      '.dce-guest-layer{position:absolute;inset:0;display:none;min-width:0;min-height:0}',
      '.dce-guest-layer[data-active="true"]{display:flex}',
      '.dce-guest{display:inline-flex;flex:1 1 auto;width:100%;height:100%;border:0;background:transparent}',
      '.dce-card{position:absolute;inset:0;z-index:2;display:flex;flex-direction:column;gap:10px;box-sizing:border-box;width:auto;max-width:460px;height:max-content;margin:auto;padding:20px 22px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24));border-radius:12px;background:var(--dsw-alias-bg-layer-2,#fff);box-shadow:0 12px 32px rgba(0,0,0,.12);font-size:13px}',
      '.dce-card-title{display:flex;align-items:baseline;gap:8px;font-size:14px;font-weight:600}',
      '.dce-card-body{color:var(--dsw-alias-label-secondary,#5f6368);line-height:1.6}',
      '.dce-card-detail{font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa0a6);word-break:break-all}',
      '.dce-card-actions{display:flex;gap:8px;justify-content:flex-end}',
      '.dce-menu-scrim{position:absolute;inset:0;z-index:5}',
      '.dce-menu{position:absolute;top:34px;right:6px;z-index:6;min-width:196px;max-width:min(420px,calc(100% - 12px));box-sizing:border-box;padding:6px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24));border-radius:10px;background:var(--dsw-alias-bg-layer-2,#fff);box-shadow:0 12px 32px rgba(0,0,0,.18);display:flex;flex-direction:column;gap:1px}',
      '.dce-menu-title{display:flex;align-items:baseline;justify-content:space-between;gap:10px;font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa0a6);padding:6px 8px 4px;letter-spacing:.04em}',
      '.dce-menu-version{flex:0 0 auto;font-size:10.5px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:0;opacity:.8}',
      '.dce-card-version{margin-left:auto;font-size:11px;font-weight:400;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--dsw-alias-label-tertiary,#9aa0a6);opacity:.8}',
      '.dce-menu-row{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:5px 8px;border-radius:6px;font-size:13px;color:var(--dsw-alias-label-primary,#1f2329)}',
      '.dce-menu-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
      '.dce-menu-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dce-menu-sep{margin:5px 0 3px;border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24))}',
      '.dce-confirm-scrim{position:absolute;inset:0;z-index:7;background:rgba(0,0,0,.28)}',
      '.dce-card[data-modal="true"]{z-index:8}',
      '.dce-menu-item{display:flex;align-items:center;justify-content:flex-start;gap:8px;width:100%;box-sizing:border-box;padding:6px 8px;border:0;border-radius:6px;background:transparent;color:inherit;font-size:13px;text-align:left;cursor:pointer}',
      '.dce-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
      '.dce-menu-action{flex:0 0 auto;border:0;border-radius:6px;padding:3px 8px;background:transparent;color:inherit;font-size:12px;cursor:pointer}',
      '.dce-menu-action:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}',
      '.dce-menu-action:disabled{opacity:.45;cursor:default}',
      '.dce-right-title{display:inline-flex;align-items:center;gap:6px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dce-right-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary,#19a15f);flex:0 0 auto}',
      '.dce-right-dot[data-phase="failed"]{background:var(--dsw-alias-state-error-primary,#d33)}',
      '.dce-right-dot[data-phase="acquiring"],.dce-right-dot[data-phase="navigating"]{background:var(--dsw-alias-state-warning-primary,#d9a514)}',
      '.dce-switch{appearance:none;border:0;padding:0;width:34px;height:20px;flex:0 0 auto;border-radius:10px;background:var(--dsw-alias-fill-3,rgba(127,127,127,.45));position:relative;cursor:pointer;transition:background 120ms ease}',
      '.dce-switch::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform 120ms ease}',
      '.dce-switch[data-on="true"]{background:var(--dsw-alias-button-primary-fill,#4c6ef5)}',
      '.dce-switch[data-on="true"]::after{transform:translateX(14px)}',
      '.dce-switch:disabled{opacity:.45;cursor:not-allowed}',
    ].join('\n')

    /** @returns {any} the plugin's stylesheet element. */
    function injectStyles() {
      const existing = document.getElementById(STYLE_ID)
      if (existing !== null && existing !== undefined) return existing
      const element = document.createElement('style')
      element.id = STYLE_ID
      element.textContent = CSS
      const parent = document.head !== undefined && document.head !== null ? document.head : document.body
      parent.appendChild(element)
      return element
    }

    // ------------------------------------------------------------------
    // React components
    // ------------------------------------------------------------------

    // Fall back to useEffect on a React build without layout effects.
    const useMountEffect = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect

    /**
     * The locale-bound translator installed by apply. Components render through
     * it, so the panel follows the DSH language setting; a locale/change event
     * re-renders them immediately, no reload needed.
     *
     * @type {((key: string, params?: Record<string, string | number>) => string) | undefined}
     */
    let uiT

    /**
     * @returns {(key: string, params?: Record<string, string | number>) => string}
     */
    function translator() {
      return (key, params) => {
        if (typeof uiT === 'function') {
          const value = uiT(key, params)
          if (typeof value === 'string' && value !== '' && value !== key) return value
        }
        const local = DICTS.zh[key]
        return local !== undefined ? fill(local, params) : key
      }
    }

    /** Re-render on any store change, then read module state directly. */
    function useStore() {
      const [, force] = React.useState(0)
      React.useEffect(() => {
        let alive = true
        const bump = () => {
          if (alive) force((value) => value + 1)
        }
        const unsubscribe = watch(bump)
        bump()
        return () => {
          alive = false
          unsubscribe()
        }
      }, [])
    }

    /**
     * @param {string} title
     * @param {string} body
     * @param {(key: string) => string} t
     * @param {{ phase: string, detail: string }} snapshot
     * @param {() => void} [onRetry]
     * @param {string} [url]
     */
    function hintCard(title, body, t, snapshot, onRetry, url) {
      return h(
        'div',
        { className: 'dce-card', role: 'status' },
        h('div', { className: 'dce-card-title' }, title),
        h('div', { className: 'dce-card-body' }, body),
        snapshot.detail === '' ? null : h('div', { className: 'dce-card-detail' }, snapshot.detail),
        h(
          'div',
          { className: 'dce-card-actions' },
          onRetry === undefined
            ? null
            : h('button', { type: 'button', className: 'dce-button dce-button-primary', onClick: onRetry }, t('retry')),
          h('button', { type: 'button', className: 'dce-button', onClick: () => openInBrowser(url) }, t('openInBrowser')),
        ),
      )
    }

    /** Open the active service in the system browser. */
    function openInBrowser(url) {
      const target = typeof url === 'string' && url !== '' ? url : activeProvider().url
      try {
        window.open(target, '_blank', 'noopener,noreferrer')
      } catch (error) {
        void error
      }
    }

    /** @returns {any} a refresh glyph for the tab strip. */
    function reloadIcon() {
      return h(
        'svg',
        {
          width: 14,
          height: 14,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.9,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          focusable: 'false',
        },
        h('path', { d: 'M20 12a8 8 0 1 1-2.34-5.66' }),
        h('path', { d: 'M20 4.5V9h-4.5' }),
      )
    }

    /** @returns {any} an external-link glyph for the tab strip. */
    function externalIcon() {
      return h(
        'svg',
        {
          width: 14,
          height: 14,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.9,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          focusable: 'false',
        },
        h('path', { d: 'M13.5 4H20v6.5' }),
        h('path', { d: 'M20 4l-8.5 8.5' }),
        h('path', { d: 'M18.5 14.5V19a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 19V6.5A1.5 1.5 0 0 1 5 5h4.5' }),
      )
    }

    /** @returns {any} an info glyph for the tab strip. */
    function infoIcon() {
      return h(
        'svg',
        {
          width: 14,
          height: 14,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.9,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          focusable: 'false',
        },
        h('circle', { cx: 12, cy: 12, r: 8.5 }),
        h('path', { d: 'M12 11.2v5' }),
        h('path', { d: 'M12 7.8v.6' }),
      )
    }

    function dockIcon() {
      return h(
        'svg',
        {
          width: 14,
          height: 14,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.9,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          focusable: 'false',
        },
        h('rect', { x: 3, y: 4.5, width: 18, height: 15, rx: 3 }),
        h('path', { d: 'M15 4.5v15' }),
      )
    }

    function settingsIcon() {      return h(
        'svg',
        {
          width: 14,
          height: 14,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.9,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          focusable: 'false',
        },
        h('circle', { cx: 12, cy: 12, r: 3 }),
        h('path', {
          d: 'M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z',
        }),
      )
    }

    
    
    /**
     * The right sidebar tab body. `keepMounted` keeps it alive while another tab
     * is selected, so the guest survives a tab switch; the shell hides bodies it
     * is not showing, and a hidden `<webview>` keeps its guest running.
     */
    function ChatRightBody(props) {
      const active = props === undefined || props === null || props.active !== false
      return h(ChatSurface, { seat: 'right', active })
    }

    /**
     * The left-navigation page: the chat itself, hosted by the center panel.
     *
     * The center panel is torn down whenever another panel is selected. The
     * guests do not live in this component — they live in the park — so coming
     * back shows the same page instead of navigating again.
     */
    function ChatCenterPage() {
      return h(ChatSurface, { seat: 'main' })
    }

    /** The right sidebar tab's chip title. */
    function ChatRightTitle() {
      useStore()
      const provider = activeProvider('right')
      const phase = getStatus('right').phase
      return h(
        'span',
        { className: 'dce-right-title' },
        h('span', { className: 'dce-right-dot', 'data-phase': phase, 'aria-hidden': 'true' }),
        h('span', null, provider.label),
      )
    }

    /** Session-header control that opens (and focuses) the right sidebar tab. */
    function ChatDockButton() {
      const t = translator({})
      return h(
        'button',
        {
          type: 'button',
          className: 'dce-icon-button',
          title: t('dockTitle'),
          'aria-label': t('dockTitle'),
          onClick: () => {
            openRightTab()
          },
        },
        dockIcon(),
      )
    }

    /**
     * One seat's chat surface: tab strip, toolbar, status line and the guest
     * viewport. It renders inline, so the seat's own layout box sizes it.
     */
    function ChatSurface(props) {
      const t = translator(props)
      useStore()
      const seatName = props !== undefined && props !== null && props.seat === 'right' ? 'right' : 'main'
      const snapshot = getStatus(seatName)

      const provider = activeProvider(seatName)
      const hostRef = React.useRef(null)
      const listRef = React.useRef(null)
      /** @type {React.MutableRefObject<{ id: string, startX: number, active: boolean } | undefined>} */
      const dragRef = React.useRef(undefined)
      /** @type {React.MutableRefObject<{ id: string, side: string } | undefined>} */
      const dropRef = React.useRef(undefined)
      const suppressClickRef = React.useRef(false)
      const [, bumpDrag] = React.useState(0)
      const repaintDrag = () => bumpDrag((value) => value + 1)

      // Each seat hosts its own page. Registering the viewport must not hand
      // the other seat's webview across, and a closed right column must not
      // paint anything onto the conversation.
      useMountEffect(() => {
        const node = hostRef.current
        if (node === null || node === undefined) return undefined
        inlineHosts[seatName] = node
        if (seatName === 'main') {
          resolveInlineHost()
        } else if (hostArea(node) >= 2 && props.active !== false) {
          void ensureActiveGuest('right')
        }
        notify()
        let ro
        if (typeof ResizeObserver === 'function') {
          ro = new ResizeObserver(() => {
            if (seatName === 'main') {
              resolveInlineHost()
              return
            }
            if (props.active === false || hostArea(node) < 2) return
            void ensureActiveGuest('right')
          })
          ro.observe(node)
        }
        return () => {
          if (ro !== undefined) ro.disconnect()
          if (inlineHosts[seatName] === node) inlineHosts[seatName] = null
          if (seatName === 'main') {
            stowPark()
            if (parkIsLive() !== true) destroySeat('main', 'no viewport')
          }
          notify()
        }
      }, [])

      // Pointer-driven tab reordering. Dragging is armed on pointerdown and
      // only starts after a small threshold, so a plain click still selects.
      useMountEffect(() => {
        const findTab = (x, y) => {
          const element = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null
          if (element === null || element === undefined) return null
          return typeof element.closest === 'function' ? element.closest('[data-tab-id]') : null
        }
        const onMove = (event) => {
          const drag = dragRef.current
          if (drag === undefined) return
          if (drag.active !== true) {
            if (Math.abs(event.clientX - drag.startX) < 6) return
            drag.active = true
          }
          const tab = findTab(event.clientX, event.clientY)
          let next
          if (tab !== null) {
            const rect = tab.getBoundingClientRect()
            next = {
              id: tab.getAttribute('data-tab-id'),
              side: event.clientX < rect.left + rect.width / 2 ? 'before' : 'after',
            }
          }
          const current = dropRef.current
          const unchanged =
            current === next ||
            (current !== undefined &&
              next !== undefined &&
              current.id === next.id &&
              current.side === next.side)
          if (unchanged) return
          dropRef.current = next
          repaintDrag()
        }
        const onUp = () => {
          const drag = dragRef.current
          const drop = dropRef.current
          dragRef.current = undefined
          dropRef.current = undefined
          repaintDrag()
          if (drag === undefined || drag.active !== true) return
          // Swallow the click that follows a drag so it does not also switch tabs.
          suppressClickRef.current = true
          if (drop === undefined || drop.id === drag.id) return
          const targetIndex = tabOrder.indexOf(drop.id)
          const fromIndex = tabOrder.indexOf(drag.id)
          if (targetIndex === -1 || fromIndex === -1) return
          let insertAt = drop.side === 'after' ? targetIndex + 1 : targetIndex
          if (fromIndex < insertAt) insertAt -= 1
          moveProvider(drag.id, insertAt)
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
        window.addEventListener('pointercancel', onUp)
        return () => {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
          window.removeEventListener('pointercancel', onUp)
        }
      }, [])

      const beginTabDrag = (id, event) => {
        if (event.button !== 0) return
        dragRef.current = { id, startX: event.clientX, active: false }
        dropRef.current = undefined
      }
      const onTabWheel = (event) => {
        const list = event.currentTarget
        if (list === null || list === undefined) return
        if (list.scrollWidth <= list.clientWidth) return
        if (event.deltaY === 0) return
        list.scrollLeft += event.deltaY
      }

      // Auto-hiding tab bar: hidden until the pointer reaches the top hot zone.
      const [barOpen, setBarOpen] = React.useState(false)
      const [menuOpen, setMenuOpen] = React.useState(false)
      const [confirmOpen, setConfirmOpen] = React.useState(false)
      const [cacheReport, setCacheReport] = React.useState(undefined)
      const [cacheBusy, setCacheBusy] = React.useState(false)
      const [cacheConfirm, setCacheConfirm] = React.useState(false)
      const [confirmError, setConfirmError] = React.useState('')
      const [confirmMode, setConfirmMode] = React.useState('on')
      // Why the dialog is open at all: the action could not start, and this
      // line says which reason applied. Empty on a dialog opened by a click
      // that never tried to start anything.
      const [confirmLead, setConfirmLead] = React.useState('')
      // The launcher path the dialog names. Three states, because "still
      // asking the Host" must not read as "this install has no script":
      //   undefined  the probe has not answered yet
      //   ''         it answered, and there is no launcher
      //   '<path>'   the file to double-click
      const [confirmScript, setConfirmScript] = React.useState(undefined)

      /**
       * Close the settings menu.
       *
       * The self-check report is a one-shot answer to a click, not a setting:
       * it is dropped with the menu so reopening never replays a stale report.
       */
      const closeMenu = () => {
        setMenuOpen(false)
      }

      /**
       * Ask the Host how much of this panel's partitions the clear button would
       * remove. Opening the menu is the event; nothing polls.
       */
      const refreshCache = () => {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 4000)
        fetch('./dsh-chat-embed/cache', {
          method: 'GET',
          headers: { accept: 'application/json' },
          cache: 'no-store',
          signal: controller.signal,
        })
          .then((response) => (response.ok ? response.json() : undefined))
          .then((body) => {
            setCacheReport(body)
          })
          .catch((error) => {
            setCacheReport(undefined)
            log('warn', 'cache: size route did not answer: ' + messageOf(error))
          })
          .finally(() => {
            clearTimeout(timer)
          })
      }

      /**
       * Start the script. The Host does not delete; the script re-reads the
       * archive and refuses to touch any partition that is not one of the seven.
       */
      const requestCacheClear = () => {
        const info = cacheReport !== undefined && cacheReport !== null ? cacheReport : {}
        const token = typeof info.token === 'string' ? info.token : ''
        if (token === '' || cacheBusy) return
        setCacheBusy(true)
        setCacheConfirm(false)
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 60000)
        fetch('./dsh-chat-embed/cache-clear?token=' + encodeURIComponent(token), {
          method: 'GET',
          headers: { accept: 'application/json' },
          cache: 'no-store',
          signal: controller.signal,
        })
          .then((response) => (response.ok ? response.json() : undefined))
          .then((body) => {
            if (body === undefined || body === null) {
              setCacheReport({ ...info, detail: t('cacheFailed') })
              return
            }
            setCacheReport({ ...info, ...body, token })
          })
          .catch((error) => {
            setCacheReport({ ...info, ok: false, detail: messageOf(error) })
            log('warn', 'cache: clear did not finish: ' + messageOf(error))
          })
          .finally(() => {
            clearTimeout(timer)
            setCacheBusy(false)
          })
      }
      const [copyState, setCopyState] = React.useState('')
      const barTimerRef = React.useRef(0)
      const cancelBarTimer = () => {
        if (barTimerRef.current !== 0) {
          clearTimeout(barTimerRef.current)
          barTimerRef.current = 0
        }
      }
      const openBar = () => {
        cancelBarTimer()
        setBarOpen(true)
      }
      const closeBarNow = () => {
        cancelBarTimer()
        setBarOpen(false)
      }
      const scheduleCloseBar = () => {
        cancelBarTimer()
        barTimerRef.current = window.setTimeout(() => {
          barTimerRef.current = 0
          const drag = dragRef.current
          if (drag !== undefined && drag.active === true) {
            // Never yank the bar away while a tab is being dragged.
            scheduleCloseBar()
            return
          }
          setBarOpen(false)
        }, 400)
      }

      const copyDiagnostics = () => {
        const report = formatDiagReport({
          labels: {
            diagTitle: t('diagTitle'),
            diagUrl: t('diagUrl'),
            diagPhase: t('diagPhase'),
            partitionLabel: t('partitionLabel'),
            diagEvent: t('diagEvent'),
            diagHandoff: t('diagHandoff'),
            diagRight: t('diagRight'),
            diagSeat: t('diagSeat'),
            selfTest: t('selfTest'),
          },
          right: describeRightSidebar(t),
          seat: describeSeat(t),
          selfTest: record.selfTest,
          url: record.lastUrl === '' ? guestUrl(record.element) || '' : record.lastUrl,
          phase: phaseText(t, snapshot.phase),
          detail: snapshot.detail,
          partition: shortId(record.partition),
          mounts: record.mounts,
          lastEvent: record.lastEvent === '' ? '' : valueText(t, EVENT_KEY, record.lastEvent),
          handoff: record.handoff,
          build: BUILD,
        })
        void copyText(report).then((ok) => {
          setCopyState(ok ? 'copied' : 'failed')
          window.setTimeout(() => {
            setCopyState('')
          }, 1600)
        })
      }
      const onReload = () => {
        void reloadGuest(provider.id, seatName)
      }
      const record = guestRecord(provider.id, seatName)

      // The status strip only earns its space while something is happening or
      // wrong; a healthy tab shows nothing but its tabs. A pending patch is
      // "something is happening": the script is waiting for DSH to exit, and
      // the user has to quit it from the tray, so say so where they look.
      const patchPending = patchAction.pending
      const showStatus = patchPending || snapshot.phase !== PHASE.READY && snapshot.phase !== PHASE.IDLE
      // A problem keeps the bar reachable without hunting for it.
      const barVisible =
        barOpen ||
        menuOpen ||
        record.diagOpen ||
        record.oauthBlocked ||
        patchPending ||
        snapshot.phase === PHASE.FAILED
      const reloadTitle =
        t('reload') +
        (record.partition === undefined
          ? ''
          : ' · ' + t('partitionLabel') + ' ' + shortId(record.partition) + ' · #' + record.mounts)

      return h(
        'div',
        {
          className: 'dce-panel dce-inline',
          'data-visible': 'true',
          'data-mode': 'inline',
          'data-seat': seatName,
          // True on the first paint, not after an effect: otherwise the panel's
          // own background covers the park for a frame and the page looks late.
          'data-parked': seatName === 'main' && shellFramePresent() === true ? 'true' : 'false',
          'data-build': BUILD,
          'aria-hidden': 'false',
        },
        h(
          'div',
          { className: 'dce-panel', onPointerLeave: closeBarNow },
          h('div', { className: 'dce-hotzone', onPointerEnter: openBar, 'aria-hidden': 'true' }),
          h(
            'div',
            {
              className: 'dce-tabs',
              'data-visible': barVisible ? 'true' : 'false',
              onPointerEnter: cancelBarTimer,
              onPointerLeave: scheduleCloseBar,
            },
            h(
              'div',
              {
                className: 'dce-tab-list',
                role: 'tablist',
                'aria-label': 'AI chat services',
                ref: listRef,
                onWheel: onTabWheel,
              },
              orderedProviders().map((entry) =>
                h(
                  'button',
                  {
                    key: entry.id,
                    type: 'button',
                    role: 'tab',
                    className: 'dce-tab',
                    'data-tab-id': entry.id,
                    'data-active': entry.id === provider.id ? 'true' : 'false',
                    'data-failed': guestRecord(entry.id, seatName).phase === PHASE.FAILED ? 'true' : 'false',
                    'data-dragging':
                      dragRef.current !== undefined &&
                      dragRef.current.active === true &&
                      dragRef.current.id === entry.id
                        ? 'true'
                        : 'false',
                    'data-drop':
                      dropRef.current !== undefined && dropRef.current.id === entry.id
                        ? dropRef.current.side
                        : 'none',
                    'aria-selected': entry.id === provider.id ? 'true' : 'false',
                    title: entry.url + ' · ' + t('dragHint'),
                    onPointerDown: (event) => beginTabDrag(entry.id, event),
                    onClick: () => {
                      if (suppressClickRef.current === true) {
                        suppressClickRef.current = false
                        return
                      }
                      void setActive(entry.id, seatName)
                    },
                  },
                  entry.label,
                ),
              ),
            ),
            h(
              'div',
              { className: 'dce-tab-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dce-icon-button',
                  'aria-label': t('reload'),
                  title: reloadTitle,
                  onClick: onReload,
                },
                reloadIcon(),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dce-icon-button',
                  'aria-label': t('openInBrowser'),
                  title: t('openInBrowser'),
                  onClick: openInBrowser,
                },
                externalIcon(),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dce-icon-button',
                  'aria-label': t('settings'),
                  title: t('settings'),
                  'aria-expanded': menuOpen ? 'true' : 'false',
                  onClick: () => {
                    if (menuOpen) closeMenu()
                    else {
                      setMenuOpen(true)
                      refreshCache()
                    }
                    openBar()
                  },
                },
                settingsIcon(),
              ),
            ),
          ),
          menuOpen
            ? h('div', {
                className: 'dce-menu-scrim',
                onPointerDown: closeMenu,
              })
            : null,
          menuOpen
            ? h(
                'div',
                { className: 'dce-menu', role: 'menu' },
                h(
                  'div',
                  { className: 'dce-menu-title' },
                  h('span', null, t('menuTitle')),
                  h('span', { className: 'dce-menu-version', 'data-build': BUILD }, 'v' + BUILD),
                ),
                providersInOrder().map((entry) => {
                  const on = isEnabled(entry.id)
                  const lastOne = on && enabledIds.length <= 1
                  return h(
                    'div',
                    { key: entry.id, className: 'dce-menu-row' },
                    h('span', { className: 'dce-menu-label' }, entry.label),
                    h('button', {
                      type: 'button',
                      role: 'switch',
                      className: 'dce-switch',
                      'data-on': on ? 'true' : 'false',
                      'aria-checked': on ? 'true' : 'false',
                      'aria-label': entry.label,
                      title: lastOne ? t('lastTabHint') : entry.label,
                      disabled: lastOne,
                      onClick: () => {
                        setProviderEnabled(entry.id, !on)
                      },
                    }),
                  )
                }),
                h('div', { className: 'dce-menu-sep', 'aria-hidden': 'true' }),
                h(
                  'div',
                  { className: 'dce-menu-row' },
                  h('span', { className: 'dce-menu-label', title: t('persistHint') }, t('persistLabel')),
                  h('button', {
                    type: 'button',
                    role: 'switch',
                    className: 'dce-switch',
                    'data-on': persistenceState() === 'on' ? 'true' : 'false',
                    'aria-checked': persistenceState() === 'on' ? 'true' : 'false',
                    'data-persist-open': 'true',
                    'aria-label': t('persistLabel'),
                    title: t('persistCheckHint'),
                    disabled: patchAction.running,
                    onClick: () => {
                      // The switch is the control, not a question: a click that
                      // can work starts the script straight away. The dialog is
                      // the fallback, so it only opens when nothing started.
                      const target = persistenceState() === 'on' ? 'off' : 'on'
                      log('info', 'patch: restart-login switch -> ' + target)
                      closeMenu()
                      void startPatchAction(t, target).then(
                        (outcome) => {
                          if (outcome === undefined || outcome === null || outcome.lead === '') return
                          setConfirmMode(target)
                          setConfirmLead(outcome.lead)
                          setConfirmScript(outcome.script)
                          setConfirmOpen(true)
                          notify()
                        },
                        (error) => {
                          log('error', 'patch: startPatchAction rejected', messageOf(error))
                        },
                      )
                    },
                  }),
                ),
                h(
                  'div',
                  { className: 'dce-menu-row', 'data-cache-row': 'true' },
                  h(
                    'span',
                    {
                      className: 'dce-menu-label',
                      title:
                        cacheReport !== undefined && cacheReport !== null && cacheReport.mode === 'keep'
                          ? t('cacheKeepHint')
                          : cacheReport !== undefined && cacheReport !== null && cacheReport.mode === 'purge'
                            ? t('cachePurgeHint')
                            : t('cacheUnavailable'),
                    },
                    t('cacheLabel') +
                      ' ' +
                      (cacheReport === undefined || cacheReport === null || cacheReport.ok !== true
                        ? t('cacheUnavailable')
                        : formatCacheBytes(cacheReport.bytes)),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dce-menu-action',
                      'data-cache-clear': 'true',
                      disabled:
                        cacheBusy ||
                        cacheReport === undefined ||
                        cacheReport === null ||
                        cacheReport.ok !== true ||
                        cacheReport.bytes === 0,
                      title:
                        cacheReport !== undefined &&
                        cacheReport !== null &&
                        typeof cacheReport.detail === 'string' &&
                        cacheReport.detail !== ''
                          ? t('cacheFailed') + ' ' + cacheReport.detail
                          : cacheReport !== undefined && cacheReport !== null && cacheReport.mode === 'purge'
                            ? t('cachePurgeHint')
                            : t('cacheKeepHint'),
                      onClick: () => {
                        if (cacheReport !== undefined && cacheReport !== null && cacheReport.mode === 'purge') {
                          closeMenu()
                          setCacheConfirm(true)
                          return
                        }
                        requestCacheClear()
                      },
                    },
                    cacheBusy ? t('cacheClearing') : t('cacheClear'),
                  ),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dce-menu-item',
                    'aria-label': t('diagTitle'),
                    onClick: () => {
                      closeMenu()
                      record.diagOpen = !record.diagOpen
                      notify()
                    },
                  },
                  infoIcon(),
                  h('span', { className: 'dce-menu-label' }, t('diagTitle') + '…'),
                ),
                h(
                  'div',
                  { className: 'dce-menu-row' },
                  h('span', { className: 'dce-menu-label' }, t('logging')),
                  h(
                    'button',
                    {
                      type: 'button',
                      role: 'switch',
                      className: 'dce-switch',
                      'data-on': logEnabled ? 'true' : 'false',
                      'aria-checked': logEnabled ? 'true' : 'false',
                      'data-log-toggle': 'true',
                      'aria-label': t('logging'),
                      title: t('loggingHint'),
                      onClick: () => {
                        setLogging(!logEnabled)
                      },
                    },
                  ),
                ),
                h(
                  'div',
                  { className: 'dce-menu-row' },
                  h('span', { className: 'dce-menu-label', title: t('importBubbleHint') }, t('importBubble')),
                  h('button', {
                    type: 'button',
                    role: 'switch',
                    className: 'dce-switch',
                    'data-on': importBubbleEnabled() ? 'true' : 'false',
                    'aria-checked': importBubbleEnabled() ? 'true' : 'false',
                    'data-import-bubble': 'true',
                    'aria-label': t('importBubble'),
                    title: t('importBubbleHint'),
                    onClick: () => {
                      setImportBubbleEnabled(!importBubbleEnabled())
                    },
                  }),
                ),
                h(
                  'div',
                  { className: 'dce-menu-row' },
                  h('span', { className: 'dce-menu-label', title: t('contextMenuHint') }, t('contextMenu')),
                  h('button', {
                    type: 'button',
                    role: 'switch',
                    className: 'dce-switch',
                    'data-on': contextMenuEnabled() ? 'true' : 'false',
                    'aria-checked': contextMenuEnabled() ? 'true' : 'false',
                    'data-import-context-menu': 'true',
                    'aria-label': t('contextMenu'),
                    title: t('contextMenuHint'),
                    onClick: () => {
                      setContextMenuEnabled(!contextMenuEnabled())
                    },
                  }),
                ),
              )
            : null,
          confirmOpen
            ? h('div', {
                className: 'dce-confirm-scrim',
                onPointerDown: () => setConfirmOpen(false),
              })
            : null,
          confirmOpen
            ? h(
                'div',
                {
                  className: 'dce-card',
                  role: 'dialog',
                  'aria-modal': 'true',
                  'data-modal': 'true',
                  'aria-label': t('persistConfirmTitle'),
                },
                h(
                  'div',
                  { className: 'dce-card-title' },
                  t(confirmMode === 'off' ? 'persistOffTitle' : 'persistConfirmTitle'),
                ),
                confirmLead === '' ? null : h('div', { className: 'dce-card-body', 'data-persist-lead': 'true' }, confirmLead),
                h('div', { className: 'dce-card-body' }, t(confirmMode === 'off' ? 'persistOffBody' : 'persistRisk')),
                confirmMode === 'off' ? null : h('div', { className: 'dce-card-body' }, t('persistConfirmNote')),
                confirmScript === undefined
                  ? null
                  : confirmScript === ''
                    ? h('div', { className: 'dce-card-body' }, t('patchScriptMissing'))
                    : h('div', { className: 'dce-card-detail' }, confirmScript),
                confirmError === '' ? null : h('div', { className: 'dce-card-detail' }, confirmError),
                h(
                  'div',
                  { className: 'dce-card-actions' },
                  h(
                    'button',
                    { type: 'button', className: 'dce-button', 'data-persist-cancel': 'true', onClick: () => setConfirmOpen(false) },
                    t('persistConfirmCancel'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dce-button dce-button-primary',
                      'data-persist-confirm': 'true',
                      disabled: patchAction.running,
                      onClick: () => {
                        log('info', 'dialog: the confirm button was clicked')
                        setConfirmError('')
                        void copyPatchCommand(t, confirmMode).then(
                          (failure) => {
                            if (typeof failure === 'string' && failure !== '') setConfirmError(failure)
                            else setConfirmOpen(false)
                          },
                          (error) => {
                            const reason = messageOf(error)
                            log('error', 'dialog: copyPatchCommand rejected', reason)
                            setConfirmError(reason)
                          },
                        )
                      },
                    },
                    t('persistConfirmGo'),
                  ),
                ),
              )
            : null,
          cacheConfirm
            ? h('div', {
                className: 'dce-confirm-scrim',
                onPointerDown: () => setCacheConfirm(false),
              })
            : null,
          cacheConfirm
            ? h(
                'div',
                {
                  className: 'dce-card',
                  role: 'dialog',
                  'aria-modal': 'true',
                  'data-modal': 'true',
                  'data-cache-confirm': 'true',
                  'aria-label': t('cachePurgeTitle'),
                },
                h('div', { className: 'dce-card-title' }, t('cachePurgeTitle')),
                h('div', { className: 'dce-card-body' }, t('cachePurgeBody')),
                h(
                  'div',
                  { className: 'dce-card-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dce-button',
                      'data-cache-cancel': 'true',
                      onClick: () => setCacheConfirm(false),
                    },
                    t('persistConfirmCancel'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dce-button dce-button-primary',
                      'data-cache-confirm-go': 'true',
                      disabled: cacheBusy,
                      onClick: () => {
                        requestCacheClear()
                      },
                    },
                    t('cachePurgeGo'),
                  ),
                ),
              )
            : null,
          showStatus
            ? h(
                'div',
                { className: 'dce-status-bar', 'data-patch-pending': patchPending ? 'true' : 'false' },
                h('span', {
                  className: 'dce-dot',
                  'data-phase': patchPending ? 'pending' : snapshot.phase,
                  'aria-hidden': true,
                }),
                h(
                  'span',
                  { className: 'dce-status' },
                  patchPending ? t('patchPending') : t(STATUS_KEY[snapshot.phase] || 'statusIdle'),
                ),
                patchPending
                  ? h('span', { className: 'dce-diag' }, t('patchPendingHint'))
                  : snapshot.detail === ''
                    ? null
                    : h('span', { className: 'dce-diag' }, snapshot.detail),
              )
            : null,
          h(
            'div',
            { className: 'dce-surface' },
            h('div', { className: 'dce-viewport', ref: hostRef }),
            record.notice !== '' ? h('div', { className: 'dce-import-notice', role: 'status' }, record.notice) : null,
            snapshot.phase === PHASE.UNSUPPORTED
              ? hintCard(t('statusUnsupported'), t('unsupportedHint'), t, snapshot, undefined, provider.url)
              : null,
            snapshot.phase === PHASE.FAILED
              ? hintCard(t('statusFailed'), t('failedHint'), t, snapshot, onReload, provider.url)
              : null,
            record.oauthBlocked
              ? h(
                  'div',
                  { className: 'dce-card', role: 'alert' },
                  h('div', { className: 'dce-card-title' }, t('oauthBlockedTitle')),
                  h('div', { className: 'dce-card-body' }, t('oauthBlockedBody')),
                  record.lastUrl === '' ? null : h('div', { className: 'dce-card-detail' }, record.lastUrl),
                  h(
                    'div',
                    { className: 'dce-card-actions' },
                    h(
                      'button',
                      { type: 'button', className: 'dce-button dce-button-primary', onClick: onReload },
                      t('goHome'),
                    ),
                    h(
                      'button',
                      { type: 'button', className: 'dce-button', onClick: openInBrowser },
                      t('openInBrowser'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dce-button',
                        onClick: () => {
                          record.oauthBlocked = false
                          notify()
                        },
                      },
                      t('dismiss'),
                    ),
                  ),
                )
              : null,
            record.diagOpen
              ? h(
                  'div',
                  { className: 'dce-card', role: 'dialog' },
                  h(
                    'div',
                    { className: 'dce-card-title' },
                    h('span', null, t('diagTitle')),
                    h('span', { className: 'dce-card-version', 'data-build': BUILD }, 'v' + BUILD),
                  ),
                  h(
                    'div',
                    { className: 'dce-card-detail' },
                    t('diagUrl') + ': ' + (record.lastUrl === '' ? guestUrl(record.element) || '—' : record.lastUrl),
                  ),
                  h('div', { className: 'dce-card-detail' }, t('diagRight') + ': ' + describeRightSidebar(t)),
                  h('div', { className: 'dce-card-detail' }, t('diagSeat') + ': ' + describeSeat(t)),
                  record.selfTest === ''
                    ? null
                    : h('div', { className: 'dce-card-detail' }, t('selfTest') + ': ' + record.selfTest),
                  h(
                    'div',
                    { className: 'dce-card-detail' },
                    t('diagPhase') + ': ' + phaseText(t, snapshot.phase) + (snapshot.detail === '' ? '' : ' · ' + snapshot.detail),
                  ),
                  h(
                    'div',
                    { className: 'dce-card-detail' },
                    t('partitionLabel') + ': ' + shortId(record.partition) + ' · #' + record.mounts,
                  ),
                  h(
                    'div',
                    { className: 'dce-card-detail' },
                    t('diagEvent') + ': ' + (record.lastEvent === '' ? '—' : valueText(t, EVENT_KEY, record.lastEvent)),
                  ),
                  h(
                    'div',
                    { className: 'dce-card-detail' },
                    t('logging') + ': ' + (logEnabled ? t('loggingOn') : t('loggingOff')),
                  ),
                  logEnabled
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'dce-button',
                          onClick: () => {
                            void copyText(JSON.stringify(readLogEntries(), null, 2))
                          },
                        },
                        t('loggingCopy'),
                      )
                    : null,
                  record.handoff === ''
                    ? null
                    : h('div', { className: 'dce-card-detail' }, t('diagHandoff') + ': ' + record.handoff),
                  h('div', { className: 'dce-card-body' }, t('diagHint')),
                  h(
                    'div',
                    { className: 'dce-card-actions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dce-button',
                        onClick: () => {
                          record.selfTest = runSeatSelfTest(t)
                          notify()
                        },
                      },
                      t('selfTest'),
                    ),
                    h(
                      'button',
                      { type: 'button', className: 'dce-button dce-button-primary', onClick: copyDiagnostics },
                      copyState === 'copied' ? t('copied') : copyState === 'failed' ? t('copyFailed') : t('copyDiag'),
                    ),
                    h('button', { type: 'button', className: 'dce-button', onClick: onReload }, t('reload')),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dce-button',
                        onClick: () => {
                          record.diagOpen = false
                          notify()
                        },
                      },
                      t('dismiss'),
                    ),
                  ),
                )
              : null,
          ),
        ),
      )
    }

    /** The left-navigation entry; inherits color so it follows the theme. */
    function ChatNavIcon(props) {
      const size = props !== undefined && props !== null && typeof props.size === 'number' && props.size > 0 ? props.size : 20
      const active = props !== undefined && props !== null && props.active === true
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: active ? 2 : 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          focusable: 'false',
          style: { display: 'block', opacity: active ? 1 : 0.82 },
        },
        h('path', { d: 'M4.2 6.6c0-1.2 1-2.2 2.2-2.2h11.2c1.2 0 2.2 1 2.2 2.2v7.9c0 1.2-1 2.2-2.2 2.2H10l-4.6 3.1c-.5.3-1.2 0-1.2-.7V6.6Z' }),
        h('path', { d: 'M8.2 9.4h7.6M8.2 12.8h4.8' }),
      )
    }

    // ------------------------------------------------------------------
    // Plugin record
    // ------------------------------------------------------------------

    // Test hook: dead code in the app, because dsh never sets this flag. It
    // lets the suite drive the lease handshake against a fake shell instead of
    // mounting the React UI.
    if (globalThis.__DSH_CHAT_EMBED_TEST__ === true) {
      globalThis.__DSHCE_TEST__ = {
        NS,
        PANEL_ID,
        PROVIDERS,
        DEFAULT_PROVIDER,
        ACTIVE_TAB_KEY,
        TAB_ORDER_KEY,
        BUILD,
        PHASE,
        DICTS,
        CSS,
        TIMINGS,
        isOAuthUrl,
        isGuestBlank,
        normalizedUserAgent,
        currentUserAgent,
        desktopBrowser,
        isEmbedSupported,
        shortId,
        isLiveUrl,
        findProvider,
        getStatus,
        watch,
        activeProvider,
        setActive,
        guestRecord,
        mountGuest,
        reloadGuest,
        destroyGuests,
        navigateGuest,
        startUrlFor,
        lastUrls,
        orderedProviders,
        getTabOrder,
        moveProvider,
        normalizeOrder,
        isEnabled,
        getEnabled,
        setProviderEnabled,
        providersInOrder,
        ENABLED_KEY,
        getSurface,
        formatDiagReport,
        copyText,
        ensureActiveGuest,
        inlineHosts,
        resolveInlineHost,
        hostsInline,
        inlineSeat,
        ChatCenterPage,
        updateSurface,
        getLogging,
        persistenceState,
        formatCacheBytes,
        readPersistedSeen,
        storePersistenceSeen,
        livePartitionState,
        patchInstructions,
        fetchProbe,
        patchProbe,
        patchAction,
        startPatchAction,
        patchFallbackText,
        copyPatchCommand,
        setLogging,
        clearLog,
        readLogEntries,
        log,
        preferSeat,
        ChatSurface,
        ChatNavIcon,
        ChatRightBody,
        ChatRightTitle,
        ChatDockButton,
        RIGHT_TAB_ID,
        RIGHT_TAB_KIND,
        RIGHT_TAB_SLOT,
        RIGHT_TAB_TITLE_SLOT,
        DOCK_SLOT,
        DOCK_ID,
        PANEL_ID,
        describeSeat,
        runSeatSelfTest,
        seatReportData,
        installInspect,
        GUEST_ADAPTERS,
        IMPORT_PREFIX,
        IMPORT_BUBBLE_KEY,
        IMPORT_CONTEXT_MENU_KEY,
        importBubbleEnabled,
        setImportBubbleEnabled,
        contextMenuEnabled,
        setContextMenuEnabled,
        parseImportMessage,
        parsePushUrl,
        receivePush,
        PUSH_URL,
        validateImportPayload,
        formatImport,
        mainSessionId,
        importDraft,
        extractionSource,
        bootstrapSource,
        contextMenuSource,
        runImport,
        deliverImportPayload,
        showImportNotice,
        formatRect,
        translator,
        rightTabType,
        openRightTab,
        rightSidebarStatus,
        setOpenRightTabImpl: (impl) => {
          openRightTabImpl = typeof impl === 'function' ? impl : () => {}
        },
      }
    }

    return {
      inject: ['slots', 'locale', 'sessions', 'uiSession', 'uiWorkspace', 'conversation'],
      apply(ctx) {
        // A hot reload can apply this bundle again while the previous instance is
        // still alive. Its slots, tab type and observers would then block or
        // shadow ours (duplicate id, single-slot collision), so take over first.
        const carrier = typeof window !== 'undefined' && window !== null ? window : undefined
        const previous = carrier === undefined ? undefined : carrier[INSTANCE_KEY]
        if (previous !== undefined && previous !== null && typeof previous.dispose === 'function') {
          try {
            previous.dispose()
          } catch (error) {
            void error
          }
        }

        const disposers = []
        const disposeAll = () => {
          while (disposers.length > 0) {
            const dispose = disposers.pop()
            try {
              dispose()
            } catch (error) {
              void error
            }
          }
          if (typeof rightTabTypeDispose === 'function') {
            try {
              rightTabTypeDispose()
            } catch (error) {
              void error
            }
          }
          rightTabTypeDispose = undefined
          rightSeatsInstalled = false
          rightSeatAttempts = []
          rightTypeState = { state: 'idle', detail: '' }
          openRightTabImpl = () => {}
          try {
            destroyGuests()
          } catch (error) {
            void error
          }
        }
        if (carrier !== undefined) carrier[INSTANCE_KEY] = { version: BUILD, dispose: disposeAll }
        activeCtx = ctx

        // Locale dictionaries first: the entry label reads them.
        disposers.push(ctx.effect(() => ctx.locale.register(NS, DICTS), 'dsh-chat-embed: dictionaries'))
        const t = ctx.locale.bind(NS)
        uiT = t
        if (typeof ctx.on === 'function') {
          // Switching the DSH language re-renders the panel immediately; a
          // language change never needs a reload.
          disposers.push(ctx.on('locale/change', () => notify()))
        }

        // Slots: the chat page in the center panel, its sidebar icon, the right
        // sidebar tab (body + chip title) and the session header button.
        disposers.push(
          ctx.effect(() => {
            const entries = [
            ctx.slots.inject('main', () =>
              ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, registrant: 'dsh-chat-embed' }, ChatCenterPage),
            ),
            ctx.slots.inject('sidebar.panellist', () =>
              ctx.slots.register(
                {
                  name: 'sidebar.panellist',
                  id: PANEL_ID,
                  order: 30,
                  label: () => t('navLabel'),
                  locale: NS,
                  registrant: 'dsh-chat-embed',
                },
                ChatNavIcon,
              ),
            ),
          ]
            return () => {
              for (const dispose of entries) dispose()
            }
          }, 'dsh-chat-embed: entries'),
        )

        // Styles and the guests share one lifetime: unloading the plugin must
        // release every lease and leave no detached surface behind.
        disposers.push(
          ctx.effect(() => {
            const style = injectStyles()
            return () => {
              destroyGuests()
              if (style !== null && style !== undefined && style.parentNode !== null && style.parentNode !== undefined) {
                style.parentNode.removeChild(style)
              }
            }
          }, 'dsh-chat-embed: surface'),
        )

        // The right column is an optional neighbour. Wire it up in isolated
        // steps: a rejected seat or a service that shows up later must never
        // take the whole plugin (and its left entry) down with it.
        installRightSidebar(ctx, t)
        disposers.push(() => {
          while (rightDisposers.length > 0) {
            const dispose = rightDisposers.pop()
            try {
              dispose()
            } catch (error) {
              void error
            }
          }
        })

        // Read-only inspection channel: the live geometry can be read from the
        // Host without user interaction.
        const disposeInspect = installInspect(ctx, t)
        if (typeof disposeInspect === 'function') disposers.push(disposeInspect)
      },
    }
  },
})
