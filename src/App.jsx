import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'

const FONTS = {
  kaiti: { label: '楷体', css: '"KaiTi","STKaiti","楷体",serif' },
  fangsong: { label: '仿宋', css: '"FangSong","STFangsong","仿宋",serif' },
  fangzheng: { label: '方正', css: '"FZShuTi","FZSTK","方正舒体","方正",serif' },
}

const DEFAULT_SETTINGS = {
  theme: 'light',
  fontFamily: 'kaiti',
  fontSize: 18,
  lineHeight: 1.5,
  plainView: false,
}

const uid = () => `n_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
const escapeHtml = (s = '') =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

/* ---------- 导出：HTML → Markdown / LaTeX ---------- */

// 把编辑器 HTML 解析成 DOM
const parseHtml = (html) => {
  const div = document.createElement('div')
  div.innerHTML = html || ''
  return div
}

// 公式图片还原为 LaTeX 代码
const formulaCode = (el) => el?.getAttribute?.('alt') || ''

const htmlToMarkdown = (html) => {
  const root = parseHtml(html)
  const walk = (node) => {
    if (node.nodeType === Node.TEXT_NODE) return node.nodeValue
    if (node.nodeType !== Node.ELEMENT_NODE) return ''
    const tag = node.tagName.toLowerCase()
    const inner = Array.from(node.childNodes).map(walk).join('')
    if (tag === 'br') return '\n'
    if (tag === 'strong' || tag === 'b') return `**${inner}**`
    if (tag === 'em' || tag === 'i') return `*${inner}*`
    if (tag === 'u') return `<u>${inner}</u>`
    if (tag === 's' || tag === 'strike' || tag === 'del') return `~~${inner}~~`
    if (tag === 'img' && node.classList.contains('formula-img')) return `$${formulaCode(node)}$`
    if (tag === 'hr') return '\n---\n\n'
    if (tag === 'blockquote') return `\n${inner.split('\n').map((l) => `> ${l}`).join('\n')}\n\n`
    if (tag === 'pre') return `\n\`\`\`\n${inner}\n\`\`\`\n\n`
    if (tag === 'table') {
      const rows = Array.from(node.querySelectorAll('tr')).map((tr) =>
        '| ' + Array.from(tr.children).map((c) => (c.textContent || '').trim()).join(' | ') + ' |'
      )
      if (!rows.length) return ''
      const head = rows[0]
      const sep = head.replace(/[^|]/g, '-')
      return `\n${head}\n${sep}\n${rows.slice(1).join('\n')}\n\n`
    }
    if (tag === 'h2' || tag === 'h3') return `\n## ${inner}\n\n`
    if (node.classList?.contains('todo-item')) {
      const done = node.classList.contains('done') || node.querySelector('.todo-box')?.classList.contains('checked')
      const text = node.querySelector('.todo-text')?.textContent || inner
      return `- [${done ? 'x' : ' '}] ${text}\n`
    }
    if (node.classList?.contains('insert-stamp')) return inner
    if (tag === 'li') return `- ${inner}\n`
    if (tag === 'div' || tag === 'p') return `${inner}\n\n`
    return inner
  }
  return Array.from(root.childNodes).map(walk).join('').replace(/\n{3,}/g, '\n\n').trim()
}

// 用占位符分两轮替换，避免 \textbackslash{} 等命令里的 {} 被后续规则二次转义
const texEscape = (s = '') =>
  String(s)
    .replace(/\\/g, '\u0000')
    .replace(/~/g, '\u0001')
    .replace(/\^/g, '\u0002')
    .replace(/\{/g, '\\{').replace(/\}/g, '\\}')
    .replace(/\$/g, '\\$').replace(/%/g, '\\%')
    .replace(/&/g, '\\&').replace(/#/g, '\\#')
    .replace(/_/g, '\\_')
    .replace(/\u0000/g, '\\textbackslash{}')
    .replace(/\u0001/g, '\\textasciitilde{}')
    .replace(/\u0002/g, '\\textasciicircum{}')

const htmlToLatex = (html) => {
  const root = parseHtml(html)
  const walk = (node) => {
    if (node.nodeType === Node.TEXT_NODE) return texEscape(node.nodeValue)
    if (node.nodeType !== Node.ELEMENT_NODE) return ''
    const tag = node.tagName.toLowerCase()
    const inner = Array.from(node.childNodes).map(walk).join('')
    // <br> 不能用 LaTeX 的 \\ 换行：当它出现在段落开头或连续空行时，
    // 会报 "There's no line here to end" 导致 No pages of output。
    // 用 \par 分段最稳妥（连续空段落 LaTeX 会自动忽略）。
    if (tag === 'br') return '\n\\par\n'
    if (tag === 'strong' || tag === 'b') return `\\textbf{${inner}}`
    if (tag === 'em' || tag === 'i') return `\\textit{${inner}}`
    if (tag === 'u') return `\\underline{${inner}}`
    if (tag === 's' || tag === 'strike' || tag === 'del') return `\\sout{${inner}}`
    if (tag === 'img' && node.classList.contains('formula-img')) return `$${formulaCode(node)}$`
    if (tag === 'hr') return `\n\\par\\noindent\\rule{\\linewidth}{0.4pt}\\par\n`
    if (tag === 'blockquote') return `\n\\begin{quote}${inner}\\end{quote}\n`
    if (tag === 'pre') return `\n\\begin{verbatim}\n${inner}\n\\end{verbatim}\n`
    if (tag === 'table') {
      const rows = Array.from(node.querySelectorAll('tr')).map((tr) =>
        Array.from(tr.children).map((c) => texEscape((c.textContent || '').trim())).join(' & ')
      )
      if (!rows.length) return ''
      const cols = Math.max(1, rows[0].split(' & ').length)
      return `\n\\begin{tabular}{|${'l|'.repeat(cols)}}\n\\hline\n${rows.join(' \\\\\n\\hline\n')}\n\\hline\n\\end{tabular}\n`
    }
    if (node.classList?.contains('todo-item')) {
      const done = node.classList.contains('done') || node.querySelector('.todo-box')?.classList.contains('checked')
      const text = texEscape(node.querySelector('.todo-text')?.textContent || inner)
      return `\\par\\noindent ${done ? '$\\boxtimes$' : '$\\square$'} ${text}\n`
    }
    if (node.classList?.contains('insert-stamp')) return `\\emph{${inner}}`
    if (tag === 'mark') return `\\underline{${inner}}`
    if (tag === 'ul') return `\\begin{itemize}\n${inner}\\end{itemize}\n`
    if (tag === 'ol') return `\\begin{enumerate}\n${inner}\\end{enumerate}\n`
    if (tag === 'li') return `\\item ${inner}\n`
    if (tag === 'h1' || tag === 'h2' || tag === 'h3') return `\\par\\noindent\\textbf{${inner}}\\\n`
    if (tag === 'div' || tag === 'p') return `${inner}\n\n`
    return inner
  }
  return Array.from(root.childNodes).map(walk).join('').replace(/\n{3,}/g, '\n\n')
}

export default function App() {
  const [nodes, setNodes] = useState([])
  const [settings, setSettings] = useState(DEFAULT_SETTINGS)
  const [selectedId, setSelectedId] = useState(null)
  const [expanded, setExpanded] = useState(() => new Set())
  const [dragId, setDragId] = useState(null)
  const [dropTarget, setDropTarget] = useState(null) // { id, pos: 'before'|'after'|'inside' }
  const [unlocked, setUnlocked] = useState(false)
  const [hasPassword, setHasPassword] = useState(false)
  const [modal, setModal] = useState(null)
  const [missingFonts, setMissingFonts] = useState([])
  const [storageInfo, setStorageInfo] = useState(null)
  const [storageTarget, setStorageTarget] = useState('')
  const [storageBusy, setStorageBusy] = useState(false)
  const [pwd1, setPwd1] = useState('')
  const [pwd2, setPwd2] = useState('')
  const [toast, setToast] = useState('')
  const [moreOpen, setMoreOpen] = useState(false)
  const [insertOpen, setInsertOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [formatStyle, setFormatStyle] = useState(null)
  const [renamingId, setRenamingId] = useState(null)
  const [ready, setReady] = useState(false)
  const editorRef = useRef(null)
  const saveTimer = useRef(null)
  const composingRef = useRef(false)
  const savedSelectionRef = useRef(null)
  const contentSigRef = useRef(null)      // 上次字体重排所基于的内容签名
  const historyRef = useRef({})        // 每篇日记独立的内容快照历史
  const restoringRef = useRef(false)   // 撤销/重做恢复中，避免重复入栈

  const notify = useCallback((msg) => {
    setToast(msg)
    window.clearTimeout(notify.timer)
    notify.timer = window.setTimeout(() => setToast(''), 3200)
  }, [])

  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        // 先做启动检查：新电脑检测 + 字体检查/安装 + 密码重置
        let resetPwd = false
        let fontsMissing = false
        try {
          const chk = await invoke('check_startup')
          if (!alive) return
          if (chk?.isNewMachine && chk.missingFonts?.length) {
            fontsMissing = true
            setMissingFonts(chk.missingFonts)
          }
          if (chk?.passwordReset) resetPwd = true
        } catch (e) {
          // 检查失败不阻断应用，仅提示
          notify(`启动检查失败：${e}`)
        }

        const state = await invoke('load_state')
        if (!alive) return
        setNodes(state.nodes || [])
        setSettings({ ...DEFAULT_SETTINGS, ...(state.settings || {}) })
        const root = (state.nodes || []).find((n) => !n.parentId)
        if (root) {
          setSelectedId(root.id)
          setExpanded(new Set([root.id]))
        }
        const has = await invoke('has_password')
        if (!alive) return
        setHasPassword(has)
        if (fontsMissing) {
          // 字体缺失优先弹缺失对话框；用户关闭后再提示设密码
          setModal('fonts')
        } else if (!has || resetPwd) {
          // 首次运行或新电脑密码已重置 → 要求设置新密码
          setPwd1(''); setPwd2('')
          setModal('set')
        }
      } catch (e) {
        notify(`加载失败：${e}`)
      } finally {
        if (alive) setReady(true)
      }
    })()
    return () => { alive = false }
  }, [notify]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!ready) return
    window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => {
      invoke('save_state', { nodes, settings }).catch((e) => notify(`保存失败：${e}`))
    }, 500)
    return () => window.clearTimeout(saveTimer.current)
  }, [nodes, settings, ready, notify])

  const saveNow = useCallback(() => {
    invoke('save_state', { nodes, settings }).then(() => notify('已保存')).catch((e) => notify(`保存失败：${e}`))
  }, [nodes, settings, notify])

  const currentNode = useMemo(() => nodes.find((n) => n.id === selectedId), [nodes, selectedId])

  const exportDiary = useCallback(async (format) => {
    if (!currentNode) return notify('请先选择一篇日记')
    const title = currentNode.title || '未命名日记'
    // 导出前先把当前编辑器的最新内容同步进去
    const ed = editorRef.current
    const rawHtml = ed ? ed.innerHTML : (currentNode.content || '')
    const box = document.createElement('div')
    box.innerHTML = rawHtml
    box.querySelectorAll('.plain-line, .glyph-cn, .glyph-en').forEach((s) => {
      const parent = s.parentNode
      if (!parent) return
      while (s.firstChild) parent.insertBefore(s.firstChild, s)
      parent.removeChild(s)
    })
    const cleanHtml = box.innerHTML
    const content = format === 'md' ? htmlToMarkdown(cleanHtml) : htmlToLatex(cleanHtml)
    try {
      // 先让用户选择导出位置与文件名；取消则中止导出
      const targetPath = await invoke('pick_export_path', { title, format })
      if (!targetPath) return
      const path = await invoke('export_diary', { title, content, format, targetPath })
      notify(`已导出到：${path}`)
    } catch (e) {
      notify(`导出失败：${e}`)
    }
  }, [currentNode, notify])

  /* ---------- 文本实时转换 ---------- */

  // 展开所有字体标记，但保留其中的公式图片等子元素
  const flattenEditor = useCallback((ed) => {
    ed.querySelectorAll('.plain-line, .glyph-cn, .glyph-en').forEach((sp) => {
      const parent = sp.parentNode
      if (!parent) return
      while (sp.firstChild) parent.insertBefore(sp.firstChild, sp)
      parent.removeChild(sp)
    })
    ed.normalize()
  }, [])

  // 找到某个容器内「最后一条视觉行」首个字符的位置（在该容器当前字体下测量）
  const lastLineStartIn = useCallback((root) => {
    // 测量末行时必须把所有可见文本都算上，包括待办/引用等 data-block 里的文字。
    // 否则这些块会被当成「不存在」，导致它们前面的正文行被误判成末行而保持
    // 默认字体——这正是「反复点待办后前一行不变换」的根因。待办占据真实视觉
    // 行，只有它后面还有正文时，那行正文才是末行；待办是最后内容时，前面的
    // 正文就该保持装饰字体。
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (!n.nodeValue) return NodeFilter.FILTER_REJECT
        return NodeFilter.FILTER_ACCEPT
      },
    })
    const cs = []
    let n
    while ((n = walker.nextNode())) {
      for (let i = 0; i < n.nodeValue.length; i++) cs.push({ node: n, offset: i })
    }
    if (!cs.length) return null
    const rg = document.createRange()
    // 正向按视觉行分组：块级布局下文档顺序即视觉顺序，最后一次出现「更靠下」
    // 的字符，就是整个文本最后一条视觉行的起点。相比原先「从末尾反向、遇到
    // 行距突变就 break」的做法，这种方法不会因为待办等 data-block 夹在中间、
    // 空行不占字符偏移或测量噪声而把倒数第二行误判成末行。
    let top = null
    let start = 0
    for (let i = 0; i < cs.length; i++) {
      try {
        rg.setStart(cs[i].node, cs[i].offset)
        rg.setEnd(cs[i].node, cs[i].offset + 1)
        const r = rg.getBoundingClientRect()
        if (r.height === 0 && r.width === 0) continue
        if (top === null || r.top > top + 3) {
          top = r.top
          start = i
        }
      } catch (_) { /* ignore */ }
    }
    return { cs, start }
  }, [])

  // 边界相对编辑器的纯文本字符偏移（按 Unicode 字符计数，过滤块级换行）
  const boundaryOffset = useCallback((ed, node, offset) => {
    const pre = document.createRange()
    pre.selectNodeContents(ed)
    try { pre.setEnd(node, offset) } catch (_) { return null }
    return Array.from(pre.toString()).filter((c) => c !== '\n' && c !== '\r').length
  }, [])

  // 捕获完整选区（含鼠标拖选范围与选择方向），而不仅是光标位置
  const captureSelection = useCallback((ed) => {
    const sel = window.getSelection()
    if (!sel || !sel.rangeCount) return null
    const r = sel.getRangeAt(0)
    if (!ed.contains(r.startContainer) || !ed.contains(r.endContainer)) return null
    const start = boundaryOffset(ed, r.startContainer, r.startOffset)
    const end = boundaryOffset(ed, r.endContainer, r.endOffset)
    if (start == null || end == null) return null
    const anchor = boundaryOffset(ed, sel.anchorNode, sel.anchorOffset)
    const focus = boundaryOffset(ed, sel.focusNode, sel.focusOffset)
    return {
      start,
      end,
      backward: anchor != null && focus != null && anchor > focus,
    }
  }, [boundaryOffset])

  // 按字符偏移恢复选区（保留拖动选中的范围，不再折叠成单个光标）
  const restoreSelection = useCallback((ed, info) => {
    if (!info || document.activeElement !== ed) return
    const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT, {
      acceptNode(n) { return n.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT },
    })
    const texts = []
    let n
    while ((n = walker.nextNode())) texts.push(n)
    if (!texts.length) return
    const locate = (target) => {
      let acc = 0
      for (const t of texts) {
        const chars = Array.from(t.nodeValue)
        if (acc + chars.length >= target) {
          return { node: t, offset: chars.slice(0, target - acc).join('').length }
        }
        acc += chars.length
      }
      const last = texts[texts.length - 1]
      return { node: last, offset: last.nodeValue.length }
    }
    const a = locate(info.start)
    const b = locate(info.end)
    if (!a || !b) return
    try {
      const rr = document.createRange()
      if (info.backward) { rr.setStart(b.node, b.offset); rr.setEnd(a.node, a.offset) }
      else { rr.setStart(a.node, a.offset); rr.setEnd(b.node, b.offset) }
      const sel = window.getSelection()
      sel.removeAllRanges()
      sel.addRange(rr)
    } catch (_) { /* ignore */ }
  }, [])

  // 主体：记录选区 → 展平 → 在默认字体下测量最后一行 → 整行标记 → 恢复选区
  const transformText = useCallback(() => {
    const ed = editorRef.current
    if (!ed) return
    if (composingRef.current) return

    // 用户正在拖选（非折叠选区）：绝不改动 DOM。
    // 任何 flatten/重建都会让浏览器重排节点，在跨越 plain-line span 边界时
    // 极易丢失选区，导致批量删除/批量格式化失效。选区存在时原样保留即可，
    // 待输入或删除后（选区折叠）再正常重排字体。
    const liveSel = window.getSelection()
    if (liveSel && !liveSel.isCollapsed && liveSel.rangeCount && ed.contains(liveSel.anchorNode)) {
      savedSelectionRef.current = captureSelection(ed)
      return
    }

    // 关键：只在「内容/相关设置真正变化」时才重建字体标记。
    // onKeyUp / onMouseUp 在每次移动光标（方向键、点击定位）都会触发本函数，
    // 此时内容没变。若仍 flatten+重建 span 并按字符偏移恢复光标，光标在空行、
    // <br>、块边界处会因偏移无法区分「文本末尾」与「后面的空块」而跳到别处。
    // 光标移动根本不需要重排 DOM，直接跳过即可彻底避免跳行。
    const sig = `${selectedId}|${unlocked && settings.plainView ? 1 : 0}|${settings.fontFamily}|${ed.textContent}`
    if (sig === contentSigRef.current) return
    contentSigRef.current = sig

    // 原文阅览（密码解锁）：全部默认字体
    if (unlocked && settings.plainView) {
      flattenEditor(ed)
      return
    }

    // 先把选区完整记下来（含鼠标拖选的范围），DOM 改动后再原样恢复
    const selInfo = captureSelection(ed) || savedSelectionRef.current
    flattenEditor(ed)

    // 在正文实际使用的分包字体下测量最后一行起点，避免正文末行被掏空留白。
    // 测出的仅是「分包字体下一行」的字符范围，随后由下面的收缩把 span 压到
    // 默认字体下也只占一行，多出的字符留在正文末行，正好填满留白。
    const info = lastLineStartIn(ed)

    if (!info) {
      savedSelectionRef.current = selInfo
      restoreSelection(ed, selInfo)
      return
    }

    const sc = info.cs[info.start]
    const sn = sc.node
    // 若末行落在待办/引用等 data-block 内，说明最后内容是插入块而非正文输入行。
    // 此时不应把任何正文行标成默认字体：待办文字要保持装饰字体，它前面的正文
    // 也不是末行（只有待办被删掉、正文重新成为最后一行时才轮到它变默认）。
    let inInsertBlock = false
    for (let p = sn.parentElement; p && p !== ed; p = p.parentElement) {
      if (p.hasAttribute?.('data-block')) { inInsertBlock = true; break }
    }
    if (inInsertBlock) {
      savedSelectionRef.current = selInfo
      restoreSelection(ed, selInfo)
      return
    }
    const parent = sn.parentNode
    const tail = sn.nodeValue.slice(sc.offset)
    const head = sn.nodeValue.slice(0, sc.offset)
    const frag = document.createDocumentFragment()
    if (head) frag.appendChild(document.createTextNode(head))
    const span = document.createElement('span')
    span.className = 'plain-line'
    span.appendChild(document.createTextNode(tail))
    let sib = sn.nextSibling
    while (sib) {
      const nx = sib.nextSibling
      // 遇到插入的独立块（待办/表格/分割线等）就停止，不把它们卷进尾行字体标记
      if (sib.nodeType === Node.ELEMENT_NODE && sib.hasAttribute('data-block')) break
      span.appendChild(sib)
      sib = nx
    }
    frag.appendChild(span)
    parent.replaceChild(frag, sn)

    // 默认字体比正文分包字体略宽，直接渲染可能折成两行。这里不移动任何字符
    // （移动会让最后一行混排、正文末行留白），而是微调字间距让整行恰好放下。
    // 测量自然宽度前先临时 nowrap，避免读到换行后的容器宽度。
    span.style.whiteSpace = 'nowrap'
    const natural = span.getBoundingClientRect().width
    const avail = ed.clientWidth
    const chars = Array.from(span.textContent).length
    if (natural > avail && chars > 1) {
      // 额外留 2px 余量，避免四舍五入后又折行
      span.style.letterSpacing = `${Math.floor((avail - natural - 2) / (chars - 1))}px`
    }
    // 若字间距已归零仍放不下（极端长尾行），恢复换行让浏览器自行处理，避免溢出
    if (span.style.letterSpacing === '0px' && natural > avail) {
      span.style.whiteSpace = 'normal'
    }

    savedSelectionRef.current = selInfo
    restoreSelection(ed, selInfo)
  }, [captureSelection, restoreSelection, flattenEditor, lastLineStartIn, unlocked, settings.plainView, settings.fontFamily, selectedId])

  // 编辑器当前内容的“干净 HTML”（展开字体标记），用于保存与撤销历史
  const cleanEditorHtml = useCallback(() => {
    const ed = editorRef.current
    if (!ed) return null
    const clone = ed.cloneNode(true)
    clone.querySelectorAll('.plain-line, .glyph-cn, .glyph-en').forEach((s) => {
      const parent = s.parentNode
      if (!parent) return
      while (s.firstChild) parent.insertBefore(s.firstChild, s)
      parent.removeChild(s)
    })
    clone.normalize()
    return clone.innerHTML
  }, [])

  // 记录撤销历史：连续输入在 600ms 内合并为一步，避免逐字撤销
  const pushHistory = useCallback((html) => {
    if (restoringRef.current || html == null || !selectedId) return
    const h = historyRef.current[selectedId] || (historyRef.current[selectedId] = { stack: [], index: -1, at: 0 })
    if (h.stack[h.index] === html) return
    const now = Date.now()
    if (h.index > 0 && now - h.at < 600) {
      h.stack[h.index] = html            // 合并到上一步
    } else {
      h.stack = h.stack.slice(0, h.index + 1)
      h.stack.push(html)
      if (h.stack.length > 200) h.stack.shift()
      h.index = h.stack.length - 1
    }
    h.at = now
  }, [selectedId])

  // 输入后：保存「展平后」的纯文本结构（不持久化标记 span），再异步重排字体
  const handleInput = useCallback(() => {
    const html = cleanEditorHtml()
    if (html == null) return
    pushHistory(html)
    setNodes((prev) => prev.map((n) => (n.id === selectedId ? { ...n, content: html } : n)))
    requestAnimationFrame(transformText)
  }, [selectedId, transformText, cleanEditorHtml, pushHistory])

  // 撤销 / 重做：基于内容快照，不依赖 execCommand（后者会被字体重排破坏）
  const applyHistory = useCallback((html) => {
    const ed = editorRef.current
    if (!ed) return
    restoringRef.current = true
    ed.innerHTML = html || '<div><br></div>'
    savedSelectionRef.current = null
    contentSigRef.current = null   // 强制重新测量尾行字体标记
    setNodes((prev) => prev.map((n) => (n.id === selectedId ? { ...n, content: html } : n)))
    requestAnimationFrame(() => {
      transformText()
      restoringRef.current = false
    })
  }, [selectedId, transformText])

  const doUndo = useCallback(() => {
    const h = historyRef.current[selectedId]
    if (!h || h.index <= 0) return notify('没有可撤销的操作')
    h.index -= 1
    h.at = 0
    applyHistory(h.stack[h.index])
  }, [selectedId, applyHistory, notify])

  const doRedo = useCallback(() => {
    const h = historyRef.current[selectedId]
    if (!h || h.index >= h.stack.length - 1) return notify('没有可重做的操作')
    h.index += 1
    h.at = 0
    applyHistory(h.stack[h.index])
  }, [selectedId, applyHistory, notify])

  // 切换日记时，用当前内容作为历史起点
  useEffect(() => {
    if (!selectedId) return
    const h = historyRef.current[selectedId]
    if (!h || !h.stack.length) {
      const html = currentNode?.content || '<div><br></div>'
      historyRef.current[selectedId] = { stack: [html], index: 0, at: 0 }
    }
  }, [selectedId]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!editorRef.current || !currentNode) return
    if (editorRef.current.innerHTML !== currentNode.content) {
      editorRef.current.innerHTML = currentNode.content || '<div><br></div>'
    }
    contentSigRef.current = null   // 切换日记时强制重排
    const raf = requestAnimationFrame(transformText)
    return () => cancelAnimationFrame(raf)
  }, [selectedId]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const raf = requestAnimationFrame(transformText)
    return () => cancelAnimationFrame(raf)
  }, [transformText])

  const focusEditor = () => editorRef.current?.focus()

  // 持续记住用户在编辑器里的选区；点击工具栏按钮时据此恢复，避免批量操作丢失目标
  useEffect(() => {
    const onSelectionChange = () => {
      const ed = editorRef.current
      if (!ed || document.activeElement !== ed) return
      const info = captureSelection(ed)
      if (info) savedSelectionRef.current = info
    }
    document.addEventListener('selectionchange', onSelectionChange)
    return () => document.removeEventListener('selectionchange', onSelectionChange)
  }, [captureSelection])

  const runCommand = (cmd, value = null) => {
    const ed = editorRef.current
    if (!ed) return
    ed.focus()
    restoreSelection(ed, savedSelectionRef.current)
    document.execCommand(cmd, false, value)
    handleInput()
  }

  // 编辑器内快捷键：撤销 / 重做 / 待办内回车跳出到下一行
  const handleEditorKeyDown = (e) => {
    const mod = e.ctrlKey || e.metaKey
    if (mod) {
      const key = e.key.toLowerCase()
      if (key === 'z' && !e.shiftKey) { e.preventDefault(); doUndo() }
      else if (key === 'y' || (key === 'z' && e.shiftKey)) { e.preventDefault(); doRedo() }
      return
    }

    // 待办文字位于 flex 子项(.todo-text)内，浏览器原生回车会把 <br> 塞进
    // 待办块内部并被 flex 布局搞乱，无法换行。这里拦截回车，在待办块之后
    // 新建一行并把光标移过去，保证「回车跳到下一行」正常。
    if (e.key === 'Enter') {
      const ed = editorRef.current
      if (!ed) return
      const sel = window.getSelection()
      if (!sel || !sel.rangeCount) return
      const a = sel.anchorNode
      const el = a?.nodeType === Node.TEXT_NODE ? a.parentElement : a

      // 待办文字：原生回车会把 <br> 塞进 flex 子项，手动在待办块之后换行
      const todoText = el?.closest?.('.todo-text')
      if (todoText && ed.contains(todoText)) {
        const item = todoText.closest('.todo-item')
        if (item && item.parentNode) {
          e.preventDefault()
          const next = item.nextSibling
          const isEmptyLine = (n) => n && n.nodeType === Node.ELEMENT_NODE && n.tagName === 'DIV' &&
            (n.childNodes.length === 0 || (n.childNodes.length === 1 && n.firstChild.nodeName === 'BR'))
          let target = isEmptyLine(next) ? next : null
          if (!target) {
            target = document.createElement('div')
            target.appendChild(document.createElement('br'))
            item.parentNode.insertBefore(target, next)
          }
          const rg = document.createRange()
          rg.setStart(target, 0)
          rg.collapse(true)
          sel.removeAllRanges()
          sel.addRange(rg)
          savedSelectionRef.current = captureSelection(ed)
          handleInput()
        }
        return
      }

      // 最后一行（.plain-line，默认字体 + nowrap）：原生回车在 span 边界处
      // 经常吞掉换行或让文本与光标分离。手动按光标位置拆分，保证「光标后的
      // 文本随光标一起移到下一行」，与标准编辑器行为一致。
      let block = el
      while (block && block !== ed && block.nodeName !== 'DIV' && block.nodeName !== 'P') block = block.parentElement
      const plain = block && block !== ed ? block.querySelector?.('.plain-line') : null
      if (!plain || !ed.contains(plain) || !sel.isCollapsed) return

      e.preventDefault()
      // 光标相对 plain 文本开头的字符偏移（Unicode 字符计数）
      const rr = document.createRange()
      rr.setStart(plain, 0)
      try { rr.setEnd(a, sel.anchorOffset) } catch (_) {}
      const off = Array.from(rr.toString()).length
      const chars = Array.from(plain.textContent)
      const headTxt = chars.slice(0, off).join('')
      const tailTxt = chars.slice(off).join('')

      // 新行：光标后的文本直接标记为 plain-line（默认字体末行）。拆分后的
      // 文本更短、不会折行，因此无需再算 nowrap / letter-spacing 压缩。
      const newBlock = document.createElement('div')
      if (tailTxt) {
        const sp = document.createElement('span')
        sp.className = 'plain-line'
        sp.appendChild(document.createTextNode(tailTxt))
        newBlock.appendChild(sp)
      } else {
        newBlock.appendChild(document.createElement('br'))
      }
      block.parentNode.insertBefore(newBlock, block.nextSibling)

      // 原行：光标前的文本交回普通节点（继承编辑器字体栈 = 装饰字体）；为空则用 <br> 占位
      if (headTxt) plain.replaceWith(document.createTextNode(headTxt))
      else plain.replaceWith(document.createElement('br'))

      // 光标放到新行文本开头（新行为空则放到块本身）
      const rg = document.createRange()
      if (tailTxt) rg.setStart(newBlock.firstChild.firstChild, 0)
      else rg.setStart(newBlock, 0)
      rg.collapse(true)
      sel.removeAllRanges()
      sel.addRange(rg)
      savedSelectionRef.current = captureSelection(ed)
      // DOM 已是最终正确状态。把签名更新为当前内容，使随后的 rAF 重排直接跳过，
      // 避免它按「字符偏移」恢复光标时因空行不占偏移而把光标放回上一行末尾。
      contentSigRef.current = `${selectedId}|${unlocked && settings.plainView ? 1 : 0}|${settings.fontFamily}|${ed.textContent}`
      handleInput()
    }
  }

  /* ---------- 插入 ---------- */

  // 在当前光标处插入一段 HTML，并在其后留一个空行方便继续输入。
  // 关键：不能用 execCommand('insertHTML')——它会把块内第一个行内元素拆出去，
  // 并且会把光标放进 contenteditable="false" 的复选框里，导致后续文字无法在正确位置输入。
  // 这里改用 Range 手动插入真实 DOM 节点，再把光标明确放到可编辑位置。
  const insertHtml = useCallback((html, caretMode = 'block') => {
    const ed = editorRef.current
    if (!ed) return
    ed.focus()

    const sel = window.getSelection()
    let range = null
    if (sel && sel.rangeCount && ed.contains(sel.getRangeAt(0).commonAncestorContainer)) {
      range = sel.getRangeAt(0).cloneRange()
    } else if (savedSelectionRef.current) {
      restoreSelection(ed, savedSelectionRef.current)
      const s2 = window.getSelection()
      if (s2 && s2.rangeCount) range = s2.getRangeAt(0).cloneRange()
    }
    if (!range) {
      range = document.createRange()
      range.selectNodeContents(ed)
      range.collapse(false)
    }
    range.deleteContents()

    const tmp = document.createElement('div')
    tmp.innerHTML = html
    const nodes = Array.from(tmp.childNodes)
    if (!nodes.length) return
    const lastNode = nodes[nodes.length - 1]
    const frag = document.createDocumentFragment()
    nodes.forEach((n) => frag.appendChild(n))
    range.insertNode(frag)

    // 显式把光标放到“可编辑”位置，永不落到 contenteditable=false 的复选框里
    const s2 = window.getSelection()
    const nr = document.createRange()
    if (caretMode === 'todoText' && ed.querySelector('[data-insert-anchor="1"]')) {
      const anchor = ed.querySelector('[data-insert-anchor="1"]')
      anchor.removeAttribute('data-insert-anchor')
      const target = anchor.querySelector('.todo-text') || anchor
      nr.selectNodeContents(target)
      nr.collapse(false)
    } else {
      // 块级插入：光标放进尾部空 div（<div><br></div>）；行内插入：放在最后节点之后
      const isTailDiv = lastNode.nodeType === 1 && lastNode.tagName === 'DIV' &&
        Array.from(lastNode.childNodes).every((c) => c.nodeType === 3 ? c.nodeValue === '' : c.tagName === 'BR')
      if (caretMode === 'block' && isTailDiv) {
        nr.setStart(lastNode, 0)
      } else {
        nr.setStartAfter(lastNode)
      }
      nr.collapse(true)
    }
    s2.removeAllRanges()
    s2.addRange(nr)

    savedSelectionRef.current = captureSelection(ed)
    handleInput()
  }, [captureSelection, restoreSelection, handleInput])


  const nowText = () => {
    const d = new Date()
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  }

  const doInsert = (type) => {
    const tail = '<div><br></div>'
    switch (type) {
      case 'todo':
        return insertHtml(`<div class="todo-item" data-block="1" data-insert-anchor="1"><span class="todo-box" contenteditable="false">☐</span><span class="todo-text">待办事项</span></div>${tail}`, 'todoText')
      case 'todoChecked':
        return insertHtml(`<div class="todo-item done" data-block="1" data-insert-anchor="1"><span class="todo-box checked" contenteditable="false">☑</span><span class="todo-text">已完成事项</span></div>${tail}`, 'todoText')
      case 'divider':
        return insertHtml(`<hr data-block="1" contenteditable="false">${tail}`, 'block')
      case 'quote':
        return insertHtml(`<blockquote data-block="1">引用内容</blockquote>${tail}`, 'block')
      case 'code':
        return insertHtml(`<pre data-block="1">在这里输入代码…</pre>${tail}`, 'block')
      case 'table':
        return insertHtml('<div data-block="1"><table><tbody><tr><th>列 1</th><th>列 2</th><th>列 3</th></tr><tr><td>内容</td><td>内容</td><td>内容</td></tr><tr><td>内容</td><td>内容</td><td>内容</td></tr></tbody></table></div>' + tail, 'block')
      case 'highlight':
        return insertHtml('<mark>高亮文字</mark>', 'inline')
      case 'datetime':
        return insertHtml(`<span class="insert-stamp">${escapeHtml(nowText())}</span>`, 'inline')
      case 'todoTitle':
        return insertHtml('<h2 data-block="1">小标题</h2>' + tail, 'block')
      default:
        return
    }
  }

  // 点击待办复选框：切换完成状态并持久化
  const handleEditorClick = (e) => {
    const box = e.target.closest?.('.todo-box')
    const ed = editorRef.current
    if (!box || !ed?.contains(box)) return
    const item = box.parentElement
    const done = item.classList.toggle('done')
    box.classList.toggle('checked', done)
    box.textContent = done ? '☑' : '☐'

    // 点击 contenteditable=false 的复选框时，浏览器常把选区停留在复选框附近并
    // 形成非折叠选区或选区脱离编辑器。transformText 开头对非折叠选区会直接跳过
    // 重排，导致前一行残留旧的 plain-line（默认字体）标记。这里显式把光标收回
    // 待办文字末尾，并清空内容签名强制重新判定末行。
    const sel = window.getSelection()
    if (sel && sel.rangeCount) {
      const r = sel.getRangeAt(0)
      if (!sel.isCollapsed || !ed.contains(r.startContainer)) {
        const text = item.querySelector('.todo-text') || item
        const nr = document.createRange()
        const target = text.lastChild || text
        if (target.nodeType === Node.TEXT_NODE) nr.setStart(target, target.nodeValue.length)
        else nr.setStart(text, text.childNodes.length)
        nr.collapse(true)
        sel.removeAllRanges()
        sel.addRange(nr)
      }
    }
    contentSigRef.current = null
    handleInput()
    // 立即再跑一次：handleInput 的 rAF 可能被后续事件覆盖，这里保证末行标记刷新
    requestAnimationFrame(transformText)
  }

  /* ---------- 公式 ---------- */

  const insertFormula = () => {
    const ed = editorRef.current
    if (!ed) return
    ed.focus()
    const box = document.createElement('span')
    box.className = 'formula-box'
    box.contentEditable = 'false'
    const input = document.createElement('input')
    input.className = 'formula-input'
    input.placeholder = 'LaTeX 代码，回车编译'
    input.spellcheck = false
    input.addEventListener('keydown', async (e) => {
      if (e.key === 'Escape') {
        box.remove()
        handleInput()
        return
      }
      if (e.key !== 'Enter') return
      e.preventDefault()
      e.stopPropagation()
      const code = input.value
      if (!code.trim()) return
      input.disabled = true
      input.placeholder = '正在编译…'
      try {
        const url = await invoke('compile_latex', { code })
        const img = document.createElement('img')
        img.className = 'formula-img'
        img.src = url
        img.alt = code
        box.replaceWith(img)
        handleInput()
        notify('公式编译完成')
      } catch (err) {
        const text = document.createElement('span')
        text.className = 'formula-text'
        text.textContent = code
        box.replaceWith(text)
        handleInput()
        notify(`编译失败，已保留原文本：${String(err).slice(0, 120)}`)
      }
    })
    box.appendChild(input)
    const sel = window.getSelection()
    if (sel && sel.rangeCount && ed.contains(sel.getRangeAt(0).commonAncestorContainer)) {
      const range = sel.getRangeAt(0)
      range.deleteContents()
      range.insertNode(box)
      range.setStartAfter(box)
      range.collapse(true)
      sel.removeAllRanges()
      sel.addRange(range)
    } else {
      ed.appendChild(box)
    }
    handleInput()
    setTimeout(() => input.focus(), 0)
  }

  const applyFormatPainter = () => {
    if (!formatStyle) {
      const sel = window.getSelection()
      const el = sel?.anchorNode?.nodeType === Node.TEXT_NODE ? sel.anchorNode.parentElement : sel?.anchorNode
      if (!el || !editorRef.current?.contains(el)) return notify('请先选中要复制格式的文字')
      const cs = getComputedStyle(el)
      setFormatStyle({
        fontWeight: cs.fontWeight,
        fontStyle: cs.fontStyle,
        textDecorationLine: cs.textDecorationLine,
        fontSize: cs.fontSize,
      })
      notify('已复制格式，请选中目标文字后再次点击格式刷')
      return
    }
    const text = window.getSelection()?.toString() || ''
    if (!text) return notify('请先选中目标文字')
    const style = Object.entries(formatStyle).map(([k, v]) => `${k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())}:${v}`).join(';')
    focusEditor()
    document.execCommand('insertHTML', false, `<span style="${style}">${escapeHtml(text)}</span>`)
    setFormatStyle(null)
    handleInput()
  }

  /* ---------- 目录树 ---------- */

  const childrenOf = (id) => nodes.filter((n) => (n.parentId || null) === id)

  // 判断 ancestorId 是否为 nodeId 的祖先（含自身），用于阻止把节点拖进自己的子树
  const isAncestorOrSelf = (nodeId, ancestorId) => {
    if (nodeId === ancestorId) return true
    const byId = new Map(nodes.map((n) => [n.id, n]))
    let cur = byId.get(nodeId)
    const seen = new Set()
    while (cur && cur.parentId && !seen.has(cur.parentId)) {
      seen.add(cur.parentId)
      if (cur.parentId === ancestorId) return true
      cur = byId.get(cur.parentId)
    }
    return false
  }

  // 拖拽移动节点：pos=before/after 表示与目标同级并排在其前/后；inside 表示成为目标的子节点
  const moveNode = (dragIdArg, targetId, pos) => {
    if (!dragIdArg || dragIdArg === targetId) return
    if (isAncestorOrSelf(targetId, dragIdArg)) return // 不能拖进自己的子树
    setNodes((prev) => {
      const drag = prev.find((n) => n.id === dragIdArg)
      const target = prev.find((n) => n.id === targetId)
      if (!drag || !target) return prev
      const newParent = pos === 'inside' ? target.id : (target.parentId || null)
      // 若目标在 drag 的子树里则跳过（双重保护）
      if (isAncestorOrSelf(targetId, dragIdArg)) return prev
      const next = prev.slice()
      const from = next.findIndex((n) => n.id === dragIdArg)
      const [moved] = next.splice(from, 1)
      moved.parentId = newParent
      let to
      if (pos === 'inside') {
        // 成为目标的最后一个子节点：插到目标子树末尾
        let last = next.findIndex((n) => n.id === targetId)
        const byId = new Map(next.map((n) => [n.id, n]))
        const isDesc = (id, anc) => {
          let c = byId.get(id); const seen = new Set()
          while (c && c.parentId && !seen.has(c.parentId)) {
            seen.add(c.parentId)
            if (c.parentId === anc) return true
            c = byId.get(c.parentId)
          }
          return false
        }
        for (let i = 0; i < next.length; i++) {
          if (next[i].id !== targetId && isDesc(next[i].id, targetId)) last = i
        }
        to = last + 1
      } else {
        to = next.findIndex((n) => n.id === targetId)
        if (pos === 'after') to += 1
      }
      next.splice(to, 0, moved)
      return next
    })
    if (pos === 'inside') setExpanded((prev) => new Set(prev).add(targetId))
  }

  // 纯鼠标事件拖拽（HTML5 原生 DnD 在 WebView2/无头环境不触发 dragstart，故弃用）
  const dragIdRef = useRef(null)
  const dropTargetRef = useRef(null)
  const dragStartRef = useRef(null) // { id, x, y, active }
  const dragHandlersRef = useRef({})
  dragHandlersRef.current = { moveNode, isAncestorOrSelf }

  const onTreeRowMouseDown = (e, id) => {
    if (e.button !== 0) return
    if (e.target.closest?.('button, input')) return // 按钮/输入框不触发拖拽
    if (renamingId === id) return
    dragStartRef.current = { id, x: e.clientX, y: e.clientY, active: false }
  }

  useEffect(() => {
    const onMove = (e) => {
      const st = dragStartRef.current
      if (!st) return
      const dist = Math.abs(e.clientX - st.x) + Math.abs(e.clientY - st.y)
      if (!st.active) {
        if (dist < 5) return // 阈值：避免普通点击误触发
        st.active = true
        dragIdRef.current = st.id
        setDragId(st.id)
      }
      e.preventDefault()
      const el = document.elementFromPoint(e.clientX, e.clientY)
      const row = el?.closest?.('.tree-row')
      const { isAncestorOrSelf: checkAncestor } = dragHandlersRef.current
      if (!row || !row.dataset.nodeId) {
        // 落在树容器空白处 → 顶级
        if (el?.closest?.('.tree')) {
          if (!dropTargetRef.current || dropTargetRef.current.pos !== 'root') {
            dropTargetRef.current = { id: '__root__', pos: 'root' }
            setDropTarget(dropTargetRef.current)
          }
        } else {
          dropTargetRef.current = null
          setDropTarget(null)
        }
        return
      }
      const id = row.dataset.nodeId
      if (id === st.id || checkAncestor(id, st.id)) {
        dropTargetRef.current = null
        setDropTarget(null)
        return
      }
      const r = row.getBoundingClientRect()
      const rel = (e.clientY - r.top) / r.height
      const pos = rel < 0.28 ? 'before' : rel > 0.72 ? 'after' : 'inside'
      const changed = !dropTargetRef.current || dropTargetRef.current.id !== id || dropTargetRef.current.pos !== pos
      if (changed) {
        dropTargetRef.current = { id, pos }
        setDropTarget(dropTargetRef.current)
      }
    }
    const onUp = () => {
      const st = dragStartRef.current
      dragStartRef.current = null
      if (!st || !st.active) return // 普通点击，交给 onClick 处理
      const dt = dropTargetRef.current
      if (dt) {
        if (dt.pos === 'root') {
          setNodes((prev) => {
            const from = prev.findIndex((n) => n.id === st.id)
            if (from < 0) return prev
            const next = prev.slice()
            const [moved] = next.splice(from, 1)
            moved.parentId = null
            next.push(moved)
            return next
          })
        } else {
          dragHandlersRef.current.moveNode(st.id, dt.id, dt.pos)
        }
      }
      dragIdRef.current = null
      dropTargetRef.current = null
      setDragId(null)
      setDropTarget(null)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [])

  const addNode = (parentId = null) => {
    const node = { id: uid(), title: parentId ? '新子类别' : '新分类', parentId, content: '<div><br></div>' }
    setNodes((prev) => [...prev, node])
    setSelectedId(node.id)
    if (parentId) setExpanded((prev) => new Set(prev).add(parentId))
    notify('已新建，点 ✎ 可重命名')
  }

  const deleteNode = (id) => {
    const ids = new Set([id])
    let changed = true
    while (changed) {
      changed = false
      nodes.forEach((n) => {
        if (n.parentId && ids.has(n.parentId) && !ids.has(n.id)) { ids.add(n.id); changed = true }
      })
    }
    setNodes((prev) => prev.filter((n) => !ids.has(n.id)))
    if (ids.has(selectedId)) setSelectedId(null)
    notify('已删除分类及其子项')
  }

  const renderTree = (parentId, depth = 0) => {
    const items = childrenOf(parentId)
    return items.map((node) => {
      const kids = childrenOf(node.id)
      const isOpen = expanded.has(node.id)
      const locked = !unlocked && depth >= 0 && parentId !== null
      return (
        <div key={node.id} className="tree-branch">
          <div
            className={`tree-row ${selectedId === node.id ? 'active' : ''} ${dragId === node.id ? 'dragging' : ''} ${dropTarget?.id === node.id ? 'drop-' + dropTarget.pos : ''}`}
            style={{ paddingLeft: 8 + depth * 16 }}
            data-node-id={node.id}
            onMouseDown={(e) => onTreeRowMouseDown(e, node.id)}
            onClick={() => setSelectedId(node.id)}
            onDoubleClick={() => setRenamingId(node.id)}
          >
            <button
              className="tree-toggle"
              onClick={(e) => {
                e.stopPropagation()
                setExpanded((prev) => {
                  const next = new Set(prev)
                  next.has(node.id) ? next.delete(node.id) : next.add(node.id)
                  return next
                })
              }}
            >
              {kids.length ? (isOpen ? '▾' : '▸') : '·'}
            </button>
            {renamingId === node.id ? (
              <input
                className="tree-rename"
                autoFocus
                defaultValue={node.title}
                onClick={(e) => e.stopPropagation()}
                onFocus={(e) => e.target.select()}
                onBlur={(e) => {
                  const title = e.target.value.trim()
                  if (title) setNodes((prev) => prev.map((n) => (n.id === node.id ? { ...n, title } : n)))
                  setRenamingId(null)
                }}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (e.key === 'Enter') e.target.blur()
                  if (e.key === 'Escape') setRenamingId(null)
                }}
              />
            ) : (
              <span className="tree-title" title={node.title}>{node.title}</span>
            )}
            <button className="tree-rename-btn" title="重命名" onClick={(e) => { e.stopPropagation(); setRenamingId(node.id) }}>✎</button>
            <button className="tree-add" title="新建子类别" onClick={(e) => { e.stopPropagation(); addNode(node.id) }}>＋</button>
            <button className="tree-del" title="删除" onClick={(e) => { e.stopPropagation(); deleteNode(node.id) }}>×</button>
          </div>
          {kids.length > 0 && isOpen && (
            locked ? (
              <div className="tree-locked" style={{ paddingLeft: 28 + depth * 16 }} onClick={() => setModal('unlock')}>
                🔒 子类别（需密码解锁）
              </div>
            ) : renderTree(node.id, depth + 1)
          )}
        </div>
      )
    })
  }

  const roots = childrenOf(null)

  /* ---------- 密码 ---------- */

  const submitPassword = async () => {
    if (modal === 'set') {
      if (!pwd1) return notify('请输入密码')
      if (pwd1 !== pwd2) return notify('两次输入不一致')
      try {
        await invoke('set_password', { password: pwd1 })
        setHasPassword(true)
        setUnlocked(true)
        setModal(null)
        setPwd1(''); setPwd2('')
        notify('密码已设置')
      } catch (e) { notify(String(e)) }
    } else if (modal === 'unlock') {
      try {
        const ok = await invoke('verify_password', { password: pwd1 })
        if (ok) {
          setUnlocked(true)
          setModal(null)
          setPwd1('')
          notify('已解锁')
        } else notify('密码错误')
      } catch (e) { notify(String(e)) }
    }
  }

  const changePassword = () => { setPwd1(''); setPwd2(''); setModal('set') }

  /* ---------- 存储位置 ---------- */
  const openStorageModal = async () => {
    setMenuOpen(false)
    setStorageBusy(true)
    try {
      const info = await invoke('get_storage_info')
      setStorageInfo(info)
      setStorageTarget('')
      setModal('storage')
    } catch (e) {
      notify(`读取存储信息失败：${e}`)
    } finally {
      setStorageBusy(false)
    }
  }

  const pickStorageFolder = async () => {
    try {
      const dir = await invoke('pick_storage_folder')
      if (dir) setStorageTarget(dir)
    } catch (e) {
      notify(`选择文件夹失败：${e}`)
    }
  }

  const formatBytes = (n) => {
    if (!n) return '0 B'
    if (n < 1024) return `${n} B`
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
    return `${(n / 1024 / 1024).toFixed(2)} MB`
  }

  const applyStorageChange = async (reset = false) => {
    if (!reset && !storageTarget.trim()) return notify('请先选择目标文件夹')
    setStorageBusy(true)
    // 迁移前先把当前正在编辑的内容落盘，避免丢失
    try { await invoke('save_state', { nodes, settings }) } catch (_) {}
    try {
      const path = reset
        ? await invoke('reset_storage_location')
        : await invoke('change_storage_location', { newDir: storageTarget.trim() })
      const info = await invoke('get_storage_info')
      setStorageInfo(info)
      setStorageTarget('')
      notify(reset ? `已恢复默认位置：${path}` : `日记数据已迁移到：${path}`)
    } catch (e) {
      notify(`迁移失败：${e}`)
    } finally {
      setStorageBusy(false)
    }
  }

  const togglePlainView = () => {
    if (!unlocked) { setModal('unlock'); return notify('阅览原文需要密码') }
    setSettings((s) => ({ ...s, plainView: !s.plainView }))
  }

  /* ---------- 界面 ---------- */

  return (
    <div className={`app theme-${settings.theme}`}>
      <header className="titlebar">
        <div className="titlebar-left">
          <button className="title-btn" onClick={() => setMenuOpen((v) => !v)}>☰ Menu</button>
          <button className="title-btn" onClick={saveNow}>Save</button>
          {menuOpen && (
            <div className="dropdown title-dropdown" onClick={() => setMenuOpen(false)}>
              <button onClick={() => addNode(null)}>新建顶层分类</button>
              <button onClick={() => exportDiary('md')}>导出为 Markdown</button>
              <button onClick={() => exportDiary('pdf')}>导出为 PDF</button>
              <button onClick={changePassword}>{hasPassword ? '修改密码' : '设置密码'}</button>
              <button onClick={openStorageModal}>存储位置…</button>
              <button onClick={() => { if (unlocked) setUnlocked(false); else setModal('unlock') }}>
                {unlocked ? '锁定应用' : '解锁应用'}
              </button>
              <button onClick={() => setSettings((s) => ({ ...s, theme: s.theme === 'light' ? 'dark' : 'light' }))}>
                切换浅色/深色主题
              </button>
            </div>
          )}
        </div>
        <div className="titlebar-center">私密日记</div>
        <div className="titlebar-right" />
      </header>

      <div className="toolbar" onMouseDown={(e) => { if (e.target.closest('button')) e.preventDefault() }}>
        <div className="tool-group">
          <button title="撤销 (Ctrl+Z)" onClick={doUndo}>↶</button>
          <button title="重做 (Ctrl+Y)" onClick={doRedo}>↷</button>
        </div>
        <span className="sep" />
        <div className="tool-group">
          <button title="左对齐" onClick={() => runCommand('justifyLeft')}>≡</button>
          <button title="居中" onClick={() => runCommand('justifyCenter')}>≡̲</button>
          <button title="右对齐" onClick={() => runCommand('justifyRight')}>≡</button>
          <button title="无序列表" onClick={() => runCommand('insertUnorderedList')}>{'•≡'}</button>
          <button title="有序列表" onClick={() => runCommand('insertOrderedList')}>1≡</button>
          <button title="减少缩进" onClick={() => runCommand('outdent')}>⇤</button>
          <button title="增加缩进" onClick={() => runCommand('indent')}>⇥</button>
        </div>
        <span className="sep" />
        <div className="tool-group">
          <select title="默认字体" value={settings.fontFamily} onChange={(e) => setSettings((s) => ({ ...s, fontFamily: e.target.value }))}>
            {Object.entries(FONTS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </select>
          <select title="字号" value={settings.fontSize} onChange={(e) => setSettings((s) => ({ ...s, fontSize: Number(e.target.value) }))}>
            {[12, 14, 16, 18, 20, 22, 24, 28, 32].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
          <button title="加粗" className={formatStyle?.fontWeight === '700' ? 'on' : ''} onClick={() => runCommand('bold')}><b>B</b></button>
          <button title="斜体" onClick={() => runCommand('italic')}><i>I</i></button>
          <button title="下划线" onClick={() => runCommand('underline')}><u>U</u></button>
          <button title="删除线" onClick={() => runCommand('strikeThrough')}><s>S</s></button>
          <button title="格式刷" className={formatStyle ? 'on' : ''} onClick={applyFormatPainter}>🖌</button>
        </div>
        <span className="sep" />
        <div className="tool-group">
          <button className="insert-btn" title="插入内容" onClick={() => setInsertOpen((v) => !v)}>＋ 插入</button>
          {insertOpen && (
            <div className="dropdown insert-dropdown" onClick={() => setInsertOpen(false)}>
              <div className="dropdown-label">任务</div>
              <button onClick={() => doInsert('todo')}>☑ 待办清单</button>
              <button onClick={() => doInsert('todoChecked')}>☑ 已完成事项</button>
              <div className="dropdown-label">排版</div>
              <button onClick={() => doInsert('todoTitle')}>H 小标题</button>
              <button onClick={() => doInsert('divider')}>─ 分割线</button>
              <button onClick={() => doInsert('quote')}>❝ 引用块</button>
              <button onClick={() => doInsert('code')}>&lt;/&gt; 代码块</button>
              <button onClick={() => doInsert('table')}>▦ 表格</button>
              <div className="dropdown-label">其他</div>
              <button onClick={() => doInsert('highlight')}>✎ 高亮文字</button>
              <button onClick={() => doInsert('datetime')}>◷ 当前日期时间</button>
            </div>
          )}
          <button className="formula-btn" title="插入 LaTeX 公式" onClick={insertFormula}>∑ 公式</button>
          <select title="行间距" value={settings.lineHeight} onChange={(e) => setSettings((s) => ({ ...s, lineHeight: Number(e.target.value) }))}>
            {[1, 1.15, 1.5, 2].map((n) => <option key={n} value={n}>{n} 倍行距</option>)}
          </select>
          <button title="浅色/深色主题" onClick={() => setSettings((s) => ({ ...s, theme: s.theme === 'light' ? 'dark' : 'light' }))}>
            {settings.theme === 'light' ? '☀' : '☾'}
          </button>
          <button title={unlocked ? '锁定' : '密码解锁'} onClick={() => { if (unlocked) setUnlocked(false); else setModal('unlock') }}>{unlocked ? '🔓' : '🔒'}</button>
          <button
            className={settings.plainView ? 'on' : ''}
            title={settings.plainView ? '关闭原文阅览' : '原文阅览（需密码）'}
            onClick={togglePlainView}
          >原文阅览</button>
          <button title="更多" onClick={() => setMoreOpen((v) => !v)}>⋯</button>
          {moreOpen && (
            <div className="dropdown more-dropdown" onClick={() => setMoreOpen(false)}>
              <button onClick={() => runCommand('removeFormat')}>清除格式</button>
              <button onClick={() => notify('撤销/重做：工具栏 ↶ ↷ 或 Ctrl+Z / Ctrl+Y')}>使用提示</button>
            </div>
          )}
        </div>
      </div>

      <div className="workspace">
        <aside className="sidebar">
          <div className="sidebar-head">
            <span>目录</span>
            <button title="新建顶层分类" onClick={() => addNode(null)}>＋</button>
          </div>
          <div className={`tree ${dropTarget?.pos === 'root' ? 'drop-root' : ''}`}>{roots.length ? renderTree(null, 0) : <div className="empty-hint">暂无分类，点击 ＋ 新建</div>}</div>
          <div className="sidebar-foot">
            <button onClick={() => setModal(unlocked ? 'set' : 'unlock')}>{unlocked ? '修改密码' : '输入密码'}</button>
          </div>
        </aside>

        <main className="editor-scroll">
          {currentNode ? (
            <div className="paper">
              <h1 className="paper-title">{currentNode.title}</h1>
              <div
                ref={editorRef}
                className="editor"
                contentEditable
                suppressContentEditableWarning
                spellCheck={false}
                onInput={handleInput}
                onKeyDown={handleEditorKeyDown}
                onKeyUp={transformText}
                onMouseUp={transformText}
                onClick={handleEditorClick}
                onCompositionStart={() => { composingRef.current = true }}
                onCompositionEnd={() => { composingRef.current = false; handleInput() }}
                style={{
                  '--base-font': FONTS[settings.fontFamily].css,
                  fontFamily: unlocked && settings.plainView
                    ? FONTS[settings.fontFamily].css
                    : `'MarsFont','Xianzhou',${FONTS[settings.fontFamily].css}`,
                  fontSize: `${settings.fontSize}px`,
                  lineHeight: settings.lineHeight,
                }}
              />
            </div>
          ) : (
            <div className="no-doc">请选择或新建一篇日记</div>
          )}
        </main>
      </div>

      {toast && <div className="toast">{toast}</div>}

      {modal === 'storage' ? (
        <div className="modal-mask">
          <div className="modal storage-modal">
            <h3>日记存储位置</h3>
            <p className="modal-hint">所有日记数据保存在单个文件中，可迁移到任意文件夹（如 U 盘、网盘同步目录）。迁移会连同现有日记一起搬过去。</p>
            {storageInfo && (
              <div className="storage-current">
                <div className="storage-row"><span>当前位置</span><code>{storageInfo.currentPath}</code></div>
                <div className="storage-row"><span>数据大小</span><code>{formatBytes(storageInfo.fileSize)}</code></div>
                <div className="storage-row"><span>状态</span><code>{storageInfo.isCustom ? '自定义位置' : '默认位置'}</code></div>
              </div>
            )}
            <label className="storage-label">目标文件夹</label>
            <div className="storage-input-row">
              <input
                placeholder="选择或输入目标文件夹路径"
                value={storageTarget}
                onChange={(e) => setStorageTarget(e.target.value)}
              />
              <button onClick={pickStorageFolder}>浏览…</button>
            </div>
            <div className="modal-actions">
              <button onClick={() => setModal(null)} disabled={storageBusy}>关闭</button>
              {storageInfo?.isCustom && (
                <button onClick={() => applyStorageChange(true)} disabled={storageBusy}>恢复默认位置</button>
              )}
              <button className="primary" onClick={() => applyStorageChange(false)} disabled={storageBusy || !storageTarget.trim()}>
                {storageBusy ? '迁移中…' : '迁移到此位置'}
              </button>
            </div>
          </div>
        </div>
      ) : modal === 'fonts' ? (
        <div className="modal-mask">
          <div className="modal">
            <h3>字体文件缺失</h3>
            <p className="modal-hint">检测到新电脑，且未能找到以下字体文件，请把它们放到本程序同目录下的 font 文件夹中后重试：</p>
            <ul style={{ color: 'var(--muted)', lineHeight: 1.8, margin: '10px 0' }}>
              {missingFonts.map((f) => <li key={f}>{f}</li>)}
            </ul>
            <div className="modal-actions">
              <button className="primary" onClick={() => {
                setModal(null)
                // 关闭对话框后，如无密码则进入设置密码流程
                if (!hasPassword) { setPwd1(''); setPwd2(''); setModal('set') }
              }}>知道了</button>
            </div>
          </div>
        </div>
      ) : modal && (
        <div className="modal-mask">
          <div className="modal">
            <h3>{modal === 'set' ? (hasPassword ? '修改密码' : '设置日记密码') : '输入密码'}</h3>
            <p className="modal-hint">
              {modal === 'set'
                ? '密码用于查看子类别、阅览默认字体原文等功能，请牢记。'
                : '解锁子类别与默认字体阅览功能。'}
            </p>
            <input type="password" autoFocus placeholder="密码" value={pwd1} onChange={(e) => setPwd1(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && submitPassword()} />
            {modal === 'set' && (
              <input type="password" placeholder="再次确认密码" value={pwd2} onChange={(e) => setPwd2(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && submitPassword()} />
            )}
            <div className="modal-actions">
              {!(modal === 'set' && !hasPassword) && <button onClick={() => setModal(null)}>取消</button>}
              <button className="primary" onClick={submitPassword}>确定</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
