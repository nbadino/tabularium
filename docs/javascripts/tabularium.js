/* Interactive behaviour for the Tabularium documentation homepage.
   Supports both initial load and MkDocs Material navigation.instant. */
(() => {
  const prefersReducedMotion = () =>
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches

  const PLAN_STEPS = {
    read: [
      {
        cell: 'pages',
        title: 'Import the pages',
        body: 'Images, PDFs, ZIP archives, IIIF manifests, or PAGE/ALTO/METS XML. Folders become collections.',
      },
      {
        cell: 'read',
        title: 'Recognize',
        body: 'The chosen model reads the selected pages. Sessions run in the background and survive closing the browser.',
      },
      {
        cell: 'review',
        title: 'Review',
        body: 'Polygons, reading order, text, merged cells, and RTL scripts. Results stay drafts until verified.',
      },
      {
        cell: 'export',
        title: 'Export or deposit',
        body: 'Searchable PDF, Markdown, text, CSV, JSON, assembled tables, or Zenodo Frictionless packages.',
      },
    ],
    train: [
      {
        cell: 'review',
        title: 'Start from the reviewed pages',
        body: 'Verified pages and tables become the training set with no duplicate annotation.',
      },
      {
        cell: 'train',
        title: 'Train',
        body: 'LoRA or full fine-tuning with each model’s official recipe. Loss charts and logs stream live.',
      },
      {
        cell: 'evaluate',
        title: 'Evaluate',
        body: 'Layout IoU, reading order, TEDS for tables, and CER/WER measured on held-out pages.',
      },
      {
        cell: 'read',
        title: 'Recognize with your model',
        body: 'Select your checkpoint alongside open-weight models for subsequent runs.',
      },
    ],
  }

  // Exact data from frontend/src/pages/about/adenTrade.ts
  const YEARS = ['1908-09', '1909-10', '1910-11', '1911-12', '1912-13']
  const ADEN_ROWS = [
    { group: 'Imports', kind: 'Merchandise', values: [2805262, 2956054, 3106131, 3296658, 3970884] },
    { group: 'Imports', kind: 'Treasure', values: [475124, 518112, 438424, 814601, 410236] },
    { group: 'Imports', kind: 'Total', values: [3280386, 3474166, 3544555, 4111259, 4381120] },
    { group: 'Exports', kind: 'Merchandise', values: [2580774, 2621781, 2671480, 2938327, 3560542] },
    { group: 'Exports', kind: 'Treasure', values: [496342, 537031, 518304, 809227, 790288] },
    { group: 'Exports', kind: 'Total', values: [3077116, 3158812, 3189784, 3747554, 4350830] },
    { group: 'Grand total', kind: 'Grand total', values: [6357502, 6632978, 6734339, 7858813, 8731950] },
  ]
  const SUMS = [
    [2, 0, 1],
    [5, 3, 4],
    [6, 2, 5],
  ]
  const SUM_COUNT = SUMS.length * YEARS.length
  const SCAN_X = [44.7, 57, 69.5, 82, 94]
  const SCAN_Y = [25.8, 34, 46.7, 59.8, 68, 81, 94]

  const formatNum = (n) => n.toLocaleString('en-US')

  function computeMismatches(grid) {
    const wrong = []
    for (let col = 0; col < YEARS.length; col += 1) {
      for (const [row, a, b] of SUMS) {
        const gap = Math.abs(grid[a][col] + grid[b][col] - grid[row][col])
        if (gap) wrong.push({ row, col, gap })
      }
    }
    return wrong
  }

  function initHero(root) {
    const hero = root.querySelector('.tb-hero')
    if (!hero) return
    const lamp = hero.querySelector('.tb-lamp')
    const markBtn = hero.querySelector('.tb-mark')
    const svg = hero.querySelector('.tb-hero-svg')

    if (lamp) {
      hero.addEventListener('pointermove', (e) => {
        if (e.pointerType !== 'mouse' || prefersReducedMotion()) return
        const box = hero.getBoundingClientRect()
        const x = ((e.clientX - box.left) / box.width - 0.5) * 90
        const y = ((e.clientY - box.top) / box.height - 0.5) * 60
        lamp.style.translate = `${x}px ${y}px`
      })
    }

    if (markBtn && svg) {
      markBtn.addEventListener('click', () => {
        if (prefersReducedMotion()) return
        svg.classList.remove('is-playing')
        void svg.getBoundingClientRect()
        svg.classList.add('is-playing')
      })
    }
  }

  function initPlan(root) {
    const section = root.querySelector('#plan')
    if (!section) return
    const map = section.querySelector('.tb-map')
    const stepList = section.querySelector('.tb-steps')
    const pathButtons = Array.from(section.querySelectorAll('.tb-seg button[data-path]'))
    if (!map || !stepList || pathButtons.length === 0) return

    const cellEls = new Map()
    for (const el of map.querySelectorAll('[data-cell]')) {
      cellEls.set(el.dataset.cell, el)
    }

    let currentPath = 'read'
    let lit = 'review'
    let timer = null

    function clearWalk() {
      if (timer !== null) {
        window.clearInterval(timer)
        timer = null
      }
    }

    function applyMapState() {
      const activeSet = new Set(PLAN_STEPS[currentPath].map((s) => s.cell))
      for (const [cell, el] of cellEls.entries()) {
        if (activeSet.has(cell)) {
          el.removeAttribute('data-off')
        } else {
          el.setAttribute('data-off', '')
        }
        if (cell === lit) {
          el.setAttribute('data-lit', '')
        } else {
          el.removeAttribute('data-lit')
        }
      }
      for (const btn of stepList.querySelectorAll('button[data-cell]')) {
        const isActive = btn.dataset.cell === lit
        btn.classList.toggle('is-active', isActive)
        if (isActive) {
          btn.setAttribute('aria-current', 'step')
        } else {
          btn.removeAttribute('aria-current')
        }
      }
    }

    function renderSteps() {
      stepList.innerHTML = ''
      for (const step of PLAN_STEPS[currentPath]) {
        const li = document.createElement('li')
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.dataset.cell = step.cell
        const b = document.createElement('b')
        b.textContent = step.title
        const span = document.createElement('span')
        span.textContent = step.body
        btn.append(b, span)

        const showCell = () => {
          clearWalk()
          lit = step.cell
          applyMapState()
        }
        btn.addEventListener('pointerenter', showCell)
        btn.addEventListener('focus', showCell)
        btn.addEventListener('click', showCell)

        li.appendChild(btn)
        stepList.appendChild(li)
      }
      applyMapState()
    }

    function walk(path) {
      clearWalk()
      if (prefersReducedMotion()) {
        lit = 'review'
        applyMapState()
        return
      }
      const steps = PLAN_STEPS[path]
      let idx = 0
      lit = steps[0].cell
      applyMapState()
      timer = window.setInterval(() => {
        idx += 1
        if (idx < steps.length) {
          lit = steps[idx].cell
          applyMapState()
          return
        }
        clearWalk()
        lit = 'review'
        applyMapState()
      }, 1300)
    }

    for (const btn of pathButtons) {
      btn.addEventListener('click', () => {
        const next = btn.dataset.path
        if (!PLAN_STEPS[next]) return
        currentPath = next
        for (const b of pathButtons) {
          b.setAttribute('aria-pressed', String(b.dataset.path === next))
        }
        renderSteps()
        walk(next)
      })
    }

    renderSteps()

    if ('IntersectionObserver' in window) {
      const obs = new IntersectionObserver(
        (entries) => {
          if (!entries.some((e) => e.isIntersecting)) return
          obs.disconnect()
          walk(currentPath)
        },
        { threshold: 0.55 },
      )
      obs.observe(map)
    }
  }

  function initExample(root) {
    const section = root.querySelector('#example')
    if (!section) return
    const tbody = section.querySelector('tbody[data-aden-body]')
    const box = section.querySelector('.tb-scan i')
    const readLine = section.querySelector('.tb-read-line')
    const replayBtn = section.querySelector('[data-aden-replay]')
    const status = section.querySelector('[data-sums-status]')
    const statusHead = section.querySelector('[data-sums-head]')
    const statusDetail = section.querySelector('[data-sums-detail]')
    const resetBtn = section.querySelector('[data-aden-reset]')
    if (!tbody || !status || !statusHead || !statusDetail || !resetBtn) return

    let grid = ADEN_ROWS.map((r) => [...r.values])
    const rowEls = []
    const cellTds = ADEN_ROWS.map(() => [])
    const cellInputs = ADEN_ROWS.map(() => [])
    let scanTimers = []
    let userInteracted = false

    function moveHighlight(row, col) {
      if (!box) return
      box.style.left = `${SCAN_X[col]}%`
      box.style.top = `${SCAN_Y[row]}%`
      box.hidden = false
    }

    function updateStatusAndStyles() {
      const wrong = computeMismatches(grid)
      const wrongSet = new Set(wrong.map((m) => `${m.row}:${m.col}`))
      const edited = grid.some((row, r) => row.some((v, c) => v !== ADEN_ROWS[r].values[c]))

      for (let r = 0; r < ADEN_ROWS.length; r += 1) {
        for (let c = 0; c < YEARS.length; c += 1) {
          const td = cellTds[r][c]
          if (wrongSet.has(`${r}:${c}`)) {
            td.setAttribute('data-wrong', '')
          } else {
            td.removeAttribute('data-wrong')
          }
        }
      }

      const okCount = SUM_COUNT - wrong.length
      statusHead.textContent = `${okCount} of ${SUM_COUNT} sums match`
      if (wrong.length > 0) {
        const first = wrong[0]
        status.setAttribute('data-mismatch', 'true')
        statusDetail.textContent = `${YEARS[first.col]}, ${ADEN_ROWS[first.row].group}: difference of ${formatNum(first.gap)}.`
      } else {
        status.removeAttribute('data-mismatch')
        statusDetail.textContent = 'Totals are recalculated for every column as you edit.'
      }
      resetBtn.hidden = !edited
    }

    function cancelReadPass() {
      while (scanTimers.length > 0) {
        window.clearTimeout(scanTimers.pop())
      }
      if (readLine) {
        readLine.classList.remove('is-sweeping')
        readLine.hidden = true
      }
      for (const tr of rowEls) {
        tr.removeAttribute('data-scan-state')
      }
      updateStatusAndStyles()
    }

    function playReadPass() {
      if (prefersReducedMotion()) return
      cancelReadPass()

      grid = ADEN_ROWS.map((r) => [...r.values])
      for (let r = 0; r < ADEN_ROWS.length; r += 1) {
        for (let c = 0; c < YEARS.length; c += 1) {
          cellInputs[r][c].value = formatNum(grid[r][c])
          cellTds[r][c].removeAttribute('data-wrong')
        }
      }
      for (const tr of rowEls) {
        tr.dataset.scanState = 'pending'
      }

      status.removeAttribute('data-mismatch')
      statusHead.textContent = `0 of ${SUM_COUNT} sums match`
      statusDetail.textContent = 'Reading printed rows and checking column sums.'
      resetBtn.hidden = true

      if (readLine) {
        readLine.hidden = false
        readLine.classList.remove('is-sweeping')
        void readLine.getBoundingClientRect()
        readLine.classList.add('is-sweeping')
      }

      const ROW_TIMES = [240, 520, 820, 1140, 1440, 1740, 2040]
      ROW_TIMES.forEach((time, r) => {
        scanTimers.push(
          window.setTimeout(() => {
            if (rowEls[r]) rowEls[r].dataset.scanState = 'active'
            if (r === 2) statusHead.textContent = `5 of ${SUM_COUNT} sums match`
            if (r === 5) statusHead.textContent = `10 of ${SUM_COUNT} sums match`
            if (r === 6) statusHead.textContent = `${SUM_COUNT} of ${SUM_COUNT} sums match`
          }, time),
        )
        scanTimers.push(
          window.setTimeout(() => {
            if (rowEls[r]) rowEls[r].dataset.scanState = 'done'
          }, time + 240),
        )
      })

      scanTimers.push(
        window.setTimeout(() => {
          if (readLine) {
            readLine.classList.remove('is-sweeping')
            readLine.hidden = true
          }
          for (const tr of rowEls) {
            tr.removeAttribute('data-scan-state')
          }
          scanTimers = []
          updateStatusAndStyles()
        }, 2420),
      )
    }

    tbody.innerHTML = ''
    ADEN_ROWS.forEach((rowDef, r) => {
      const tr = document.createElement('tr')
      rowEls.push(tr)
      if (rowDef.kind === 'Total' || rowDef.kind === 'Grand total') {
        tr.setAttribute('data-total', '')
      }
      if (rowDef.kind === 'Merchandise') {
        const groupTh = document.createElement('th')
        groupTh.rowSpan = 3
        groupTh.scope = 'rowgroup'
        groupTh.textContent = rowDef.group
        tr.appendChild(groupTh)
      }
      const rowTh = document.createElement('th')
      rowTh.scope = 'row'
      if (rowDef.kind === 'Grand total') rowTh.colSpan = 2
      rowTh.textContent = rowDef.kind
      tr.appendChild(rowTh)

      YEARS.forEach((year, c) => {
        const td = document.createElement('td')
        const input = document.createElement('input')
        input.inputMode = 'numeric'
        input.autocomplete = 'off'
        input.setAttribute('aria-label', `${rowDef.group}, ${rowDef.kind}, ${year}`)
        input.value = formatNum(grid[r][c])

        input.addEventListener('input', () => {
          userInteracted = true
          if (scanTimers.length > 0) cancelReadPass()
          const digits = input.value.replace(/\D/g, '').slice(0, 9)
          const n = digits ? Number(digits) : 0
          grid[r][c] = n
          input.value = formatNum(n)
          updateStatusAndStyles()
        })
        input.addEventListener('focus', () => {
          userInteracted = true
          if (scanTimers.length > 0) cancelReadPass()
          moveHighlight(r, c)
        })
        input.addEventListener('pointerenter', () => moveHighlight(r, c))

        td.appendChild(input)
        tr.appendChild(td)
        cellTds[r][c] = td
        cellInputs[r][c] = input
      })

      tbody.appendChild(tr)
    })

    resetBtn.addEventListener('click', () => {
      userInteracted = true
      cancelReadPass()
      grid = ADEN_ROWS.map((r) => [...r.values])
      for (let r = 0; r < ADEN_ROWS.length; r += 1) {
        for (let c = 0; c < YEARS.length; c += 1) {
          cellInputs[r][c].value = formatNum(grid[r][c])
        }
      }
      updateStatusAndStyles()
    })

    if (replayBtn) {
      replayBtn.addEventListener('click', () => {
        playReadPass()
      })
    }

    updateStatusAndStyles()

    if ('IntersectionObserver' in window) {
      let playedOnce = false
      const obs = new IntersectionObserver(
        (entries) => {
          if (!entries.some((e) => e.isIntersecting)) return
          obs.disconnect()
          if (!playedOnce && !userInteracted && !prefersReducedMotion()) {
            playedOnce = true
            playReadPass()
          }
        },
        { threshold: 0.35 },
      )
      obs.observe(section)
    }
  }

  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text))
    }
    return fallbackCopy(text)
  }

  function fallbackCopy(text) {
    return new Promise((resolve, reject) => {
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.setAttribute('readonly', '')
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        ta.style.pointerEvents = 'none'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand('copy')
        ta.remove()
        if (ok) resolve()
        else reject(new Error('copy failed'))
      } catch (err) {
        reject(err)
      }
    })
  }

  function decorateCell(td, isPlatformTable) {
    const raw = (td.textContent || '').trim()
    const low = raw.toLowerCase()

    if (!raw || raw === '—' || raw === '-') {
      const dash = document.createElement('span')
      dash.setAttribute('aria-hidden', 'true')
      dash.textContent = '—'
      const sr = document.createElement('span')
      sr.className = 'sr-only'
      sr.textContent = 'Not supported'
      td.classList.add('tb-cell-absent')
      td.textContent = ''
      td.append(dash, sr)
      return raw
    }
    if (low === 'no') {
      td.classList.add('tb-cell-absent')
      td.textContent = isPlatformTable ? 'No' : raw
      return raw
    }
    if (low === 'experimental' || low === 'planned' || low.includes('hosted api')) {
      td.classList.add('tb-cell-caveat')
      return raw
    }
    td.classList.add('tb-cell-supported')
    return raw
  }

  function initModelsMatrix(root) {
    const containers = root.querySelectorAll('.tb-matrix-shell, .tb-matrix-compact')
    for (const container of containers) {
      if (container.dataset.tbMatrixInit === '1') continue
      const table = container.querySelector('table')
      if (!table) continue
      const rows = Array.from(table.querySelectorAll('tbody tr'))
      if (rows.length === 0) continue
      container.dataset.tbMatrixInit = '1'

      const isCatalog = container.classList.contains('tb-matrix-shell')
      if (!table.closest('.md-typeset__scrollwrap, .sp-table-wrap, .tb-table-scroll')) {
        const scroller = document.createElement('div')
        scroller.className = 'tb-table-scroll'
        table.parentNode.insertBefore(scroller, table)
        scroller.appendChild(table)
      }
      for (const tr of rows) {
        const tds = Array.from(tr.querySelectorAll('td'))
        if (tds.length < 2) continue
        const texts = tds.map((td, idx) =>
          idx === 0 ? (td.textContent || '').trim() : decorateCell(td, !isCatalog),
        )
        if (isCatalog && texts.length >= 5) {
          const nvidia = texts[1] || ''
          const apple = texts[2] || ''
          const rented = texts[3] || ''
          const finetune = texts[4] || ''
          tr.dataset.apple =
            apple && !/^(—|-|no|hosted api)$/i.test(apple) ? '1' : '0'
          tr.dataset.finetune = /^(yes|experimental)$/i.test(finetune) ? '1' : '0'
          tr.dataset.onnx = /onnx/i.test(nvidia) || /onnx/i.test(apple) ? '1' : '0'
          tr.dataset.hosted = /hosted api/i.test(nvidia) || /hosted api/i.test(rented) ? '1' : '0'
        }
      }

      if (!isCatalog) continue

      const countEl = container.querySelector('[data-matrix-count]')
      const filterBtns = Array.from(container.querySelectorAll('[data-matrix-filter]'))
      const total = rows.length

      function applyFilter(filterKey) {
        let shown = 0
        for (const tr of rows) {
          const match = filterKey === 'all' || tr.dataset[filterKey] === '1'
          tr.hidden = !match
          if (match) shown += 1
        }
        if (countEl) {
          countEl.textContent =
            filterKey === 'all'
              ? `${total} models`
              : `${shown} of ${total} models`
        }
        for (const btn of filterBtns) {
          btn.setAttribute('aria-pressed', String(btn.dataset.matrixFilter === filterKey))
        }
      }

      for (const btn of filterBtns) {
        btn.addEventListener('click', () => {
          applyFilter(btn.dataset.matrixFilter || 'all')
        })
      }

      applyFilter('all')
    }
  }

  let osGroupSeq = 0

  function initOsTabs(root) {
    const groups = root.querySelectorAll('.tb-quickstart, .tb-os-tabs')
    for (const group of groups) {
      if (group.dataset.tbTabsInit === '1') continue
      group.dataset.tbTabsInit = '1'
      osGroupSeq += 1
      const prefix = `tb-os-g${osGroupSeq}`

      const tabs = Array.from(group.querySelectorAll('[data-os-tab]'))
      const panes = Array.from(group.querySelectorAll('[data-os-pane]'))
      const copyBtn = group.querySelector('[data-copy-code]')

      tabs.forEach((tab) => {
        const key = tab.dataset.osTab || ''
        if (!tab.id) tab.id = `${prefix}-tab-${key}`
        tab.setAttribute('role', 'tab')
      })

      panes.forEach((pane) => {
        const key = pane.dataset.osPane || ''
        if (!pane.id) pane.id = `${prefix}-pane-${key}`
        pane.setAttribute('role', 'tabpanel')
        const matchingTab = tabs.find((t) => t.dataset.osTab === key)
        if (matchingTab) {
          matchingTab.setAttribute('aria-controls', pane.id)
          pane.setAttribute('aria-labelledby', matchingTab.id)
        }
      })

      function selectTab(key, moveFocus) {
        for (const tab of tabs) {
          const active = tab.dataset.osTab === key
          tab.setAttribute('aria-selected', String(active))
          tab.setAttribute('tabindex', active ? '0' : '-1')
          tab.classList.toggle('is-active', active)
          if (active && moveFocus) tab.focus()
        }
        for (const pane of panes) {
          pane.hidden = pane.dataset.osPane !== key
        }
      }

      tabs.forEach((tab, idx) => {
        tab.addEventListener('click', () => {
          selectTab(tab.dataset.osTab || '', false)
        })
        tab.addEventListener('keydown', (e) => {
          if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') {
            return
          }
          e.preventDefault()
          let nextIdx = idx
          if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length
          else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length
          else if (e.key === 'Home') nextIdx = 0
          else if (e.key === 'End') nextIdx = tabs.length - 1
          selectTab(tabs[nextIdx].dataset.osTab || '', true)
        })
      })

      const initialTab = tabs.find((t) => t.getAttribute('aria-selected') === 'true') || tabs[0]
      if (initialTab) selectTab(initialTab.dataset.osTab || '', false)

      if (copyBtn) {
        const defaultLabel = copyBtn.textContent || 'Copy'
        let timer = null
        copyBtn.addEventListener('click', () => {
          const activePane = panes.find((p) => !p.hidden) || panes[0]
          const codeEl = activePane ? activePane.querySelector('code') || activePane : null
          const text = codeEl ? (codeEl.textContent || '').trim() : ''
          if (!text) return
          copyText(text)
            .then(() => {
              copyBtn.textContent = 'Copied'
              copyBtn.setAttribute('data-copied', 'true')
              if (timer !== null) window.clearTimeout(timer)
              timer = window.setTimeout(() => {
                copyBtn.textContent = defaultLabel
                copyBtn.removeAttribute('data-copied')
                timer = null
              }, 1800)
            })
            .catch(() => {})
        })
      }
    }
  }

  function boot() {
    const home = document.querySelector('.tb-home')
    if (home && home.dataset.tbHomeInit !== '1') {
      home.dataset.tbHomeInit = '1'
      initHero(home)
      initPlan(home)
      initExample(home)
    }
    initModelsMatrix(document)
    initOsTabs(document)
  }

  if (window.document$ && typeof window.document$.subscribe === 'function') {
    window.document$.subscribe(boot)
  } else if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot)
  } else {
    boot()
  }
})()
