const ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

export function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, c => ESCAPE_MAP[c])
}

function resolvePath(data, keyPath) {
  return keyPath.split('.').reduce((obj, key) => obj?.[key], data)
}

function resolveWithChain(chain, keyPath) {
  for (let i = chain.length - 1; i >= 0; i--) {
    const val = resolvePath(chain[i], keyPath)
    if (val !== undefined && val !== null) return val
  }
  return undefined
}

function processEach(template, scope) {
  const OPEN = '{{#each '
  const CLOSE = '{{/each}}'

  let result = ''
  let pos = 0

  while (pos < template.length) {
    const openIdx = template.indexOf(OPEN, pos)
    if (openIdx === -1) {
      result += template.slice(pos)
      break
    }

    result += template.slice(pos, openIdx)

    const tagEnd = template.indexOf('}}', openIdx + OPEN.length)
    if (tagEnd === -1) {
      result += template.slice(openIdx)
      break
    }

    const keyPath = template.slice(openIdx + OPEN.length, tagEnd).trim()
    const bodyStart = tagEnd + 2

    // Find matching {{/each}} tracking nesting depth
    let depth = 1
    let searchPos = bodyStart
    let matchEnd = -1

    while (searchPos < template.length) {
      const nextOpen = template.indexOf(OPEN, searchPos)
      const nextClose = template.indexOf(CLOSE, searchPos)

      if (nextClose === -1) break

      if (nextOpen !== -1 && nextOpen < nextClose) {
        depth++
        searchPos = nextOpen + OPEN.length
      } else {
        depth--
        if (depth === 0) {
          matchEnd = nextClose
          break
        }
        searchPos = nextClose + CLOSE.length
      }
    }

    if (matchEnd === -1) {
      result += template.slice(openIdx, bodyStart)
      pos = bodyStart
      continue
    }

    const inner = template.slice(bodyStart, matchEnd)
    const arr = resolveWithChain(scope, keyPath)

    if (Array.isArray(arr)) {
      result += arr.map(item => renderWithChain(inner, item, scope)).join('')
    }

    pos = matchEnd + CLOSE.length
  }

  return result
}

function isTruthy(value) {
  if (Array.isArray(value)) return value.length > 0
  return !!value
}

// Split inner content at a top-level {{else}} (not inside a nested block)
function splitAtElse(inner, openPrefix, closeTag) {
  let depth = 0
  let i = 0
  while (i < inner.length) {
    if (inner.startsWith(openPrefix, i)) {
      depth++
      i += openPrefix.length
    } else if (inner.startsWith(closeTag, i)) {
      depth--
      i += closeTag.length
    } else if (depth === 0 && inner.startsWith('{{else}}', i)) {
      return [inner.slice(0, i), inner.slice(i + '{{else}}'.length)]
    } else {
      i++
    }
  }
  return [inner, null]
}

function processConditional(template, openPrefix, closeTag, data, chain) {
  const scope = [...chain, data]
  let result = ''
  let pos = 0

  while (pos < template.length) {
    const openIdx = template.indexOf(openPrefix, pos)
    if (openIdx === -1) {
      result += template.slice(pos)
      break
    }

    result += template.slice(pos, openIdx)

    const tagEnd = template.indexOf('}}', openIdx + openPrefix.length)
    if (tagEnd === -1) {
      result += template.slice(openIdx)
      break
    }

    const keyPath = template.slice(openIdx + openPrefix.length, tagEnd).trim()
    const bodyStart = tagEnd + 2

    // Find matching close tag tracking nesting depth
    let depth = 1
    let searchPos = bodyStart
    let matchEnd = -1

    while (searchPos < template.length) {
      const nextOpen = template.indexOf(openPrefix, searchPos)
      const nextClose = template.indexOf(closeTag, searchPos)

      if (nextClose === -1) break

      if (nextOpen !== -1 && nextOpen < nextClose) {
        depth++
        searchPos = nextOpen + openPrefix.length
      } else {
        depth--
        if (depth === 0) {
          matchEnd = nextClose
          break
        }
        searchPos = nextClose + closeTag.length
      }
    }

    if (matchEnd === -1) {
      result += template.slice(openIdx, bodyStart)
      pos = bodyStart
      continue
    }

    const inner = template.slice(bodyStart, matchEnd)
    const value = resolveWithChain(scope, keyPath)
    const condition = openPrefix.startsWith('{{#unless') ? !isTruthy(value) : isTruthy(value)

    const [ifBranch, elseBranch] = splitAtElse(inner, openPrefix, closeTag)

    if (condition) {
      result += renderWithChain(ifBranch, data, chain)
    } else if (elseBranch !== null) {
      result += renderWithChain(elseBranch, data, chain)
    }

    pos = matchEnd + closeTag.length
  }

  return result
}

function renderWithChain(template, data, chain) {
  const scope = [...chain, data]
  let result = processEach(template, scope)

  result = processConditional(result, '{{#if ', '{{/if}}', data, chain)
  result = processConditional(result, '{{#unless ', '{{/unless}}', data, chain)

  result = result.replace(/\{\{!([\w.]+)\}\}/g, (_, keyPath) => {
    const value = resolveWithChain(scope, keyPath)
    return String(!value)
  })

  // Double-brace FIRST (with negative lookbehind to skip {{{...}}} in template).
  // This ensures {{var}} in the original template is resolved before raw HTML
  // is inserted, preventing second-order template injection.
  result = result.replace(/(?<!\{)\{\{([\w.]+)\}\}/g, (_, keyPath) => {
    const value = resolveWithChain(scope, keyPath)
    return value !== undefined && value !== null ? escapeHtml(value) : ''
  })

  // Triple-brace LAST — raw HTML inserted here is never re-processed by the
  // double-brace pass above, so {{patterns}} inside inserted content are safe.
  result = result.replace(/\{\{\{([\w.]+)\}\}\}/g, (_, keyPath) => {
    const value = resolveWithChain(scope, keyPath)
    return value !== undefined && value !== null ? String(value) : ''
  })

  return result
}

export function render(template, data = {}) {
  return renderWithChain(template, data, [])
}
