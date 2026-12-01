import { boot } from './harness.mjs'

// Fingers need 44 px: every button, field, checkbox, tab and menu link on a touch
// screen is at least that big, labels still fit, and so do the rows and menus
// around them. With a mouse the sizes stay compact.
const PAGES = ['/', '/stacks/infra', '/updates', '/catalog', '/domains', '/storage', '/networks', '/settings?tab=monitoring', '/services/demo-0', '/services/demo-13?tab=env']

const measure = () => {
  const name = (e) => (e.getAttribute('aria-label') || e.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 30)
  const box = (e) => e.getBoundingClientRect()
  const scrolls = (e) => { for (let p = e.parentElement; p; p = p.parentElement) if (/auto|scroll/.test(getComputedStyle(p).overflowX)) return true }
  const cutOff = (e) => { for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) if (/hidden|clip/.test(getComputedStyle(p).overflowX) && box(e).right > box(p).right + 1) return true }
  // where the words are, not the button: a label can be squeezed without the button being cut off
  const cramped = (e) => {
    const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT)
    while (w.nextNode()) {
      if (!w.currentNode.textContent.trim()) continue
      const r = document.createRange(); r.selectNodeContents(w.currentNode)
      if (r.getBoundingClientRect().left < box(e).left + 2 || r.getBoundingClientRect().right > box(e).right - 2) return true
    }
  }
  const shown = (e) => box(e).width > 0 && box(e).right > 0 && getComputedStyle(e).visibility !== 'hidden'
  // the closed phone menu is off screen to the left
  const buttons = [...document.querySelectorAll('.btn, .segmented > button')].filter(shown)
  const side = document.querySelector('aside')
  return {
    count: buttons.length,
    small: buttons.filter((e) => box(e).height < 43.5 || box(e).width < 43.5).map((e) => `${name(e)} ${Math.round(box(e).width)}x${Math.round(box(e).height)}`),
    // past the edge of the screen, of its card, or of the sidebar
    lost: buttons.filter((e) => (box(e).right > innerWidth + 1 && !scrolls(e)) || cutOff(e) || (side?.contains(e) && box(e).right > box(side).right + 1)).map(name),
    cramped: buttons.filter(cramped).map(name),
    // a checkbox is as big as its label
    low: [...document.querySelectorAll('.input, .select, .check, [role=tab], aside nav a')].filter(shown).filter((e) => box(e).height < 43.5).map((e) => `${e.className.toString().split(' ')[0] || e.tagName} ${Math.round(box(e).height)}`),
    sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
  }
}

for (const [i, width] of [375, 768, 1280].entries()) {
  const { BASE, page, check, done } = await boot({ port: 3240 + i, hasTouch: true, viewport: { width, height: 900 } })
  for (const path of PAGES) {
    await page.goto(BASE + path, { waitUntil: 'load' }); await page.waitForTimeout(1500)
    if (path.includes('monitoring')) {
      const on = page.getByLabel('Notify on service state changes')
      if (!(await on.isChecked())) await on.check()
      await page.getByRole('button', { name: '+ Add channel' }).click()
      const field = await page.getByPlaceholder('e.g. Discord #alerts').boundingBox()
      check(`${width}: an alert channel's name has room`, field.width >= 150, String(Math.round(field.width)))
    }
    const r = await page.evaluate(measure)
    check(`${width} ${path}: ${r.count} buttons of at least 44 px, all in view, no sideways scroll`, r.count > 2 && !r.small.length && !r.lost.length && !r.sideways, JSON.stringify({ small: r.small.slice(0, 4), lost: r.lost.slice(0, 4), sideways: r.sideways }))
    check(`${width} ${path}: labels fit their buttons`, !r.cramped.length, r.cramped.slice(0, 5).join(' | '))
    check(`${width} ${path}: fields, checkboxes, tabs and menu links of at least 44 px`, !r.low.length, r.low.slice(0, 5).join(' | '))
    if (path === '/' && width === 375) {
      const y = (await page.getByText('Needs attention').first().boundingBox()).y
      check('375: what needs attention is on the first screen, the graph is closed', y < 700 && await page.getByRole('button', { name: 'Resource usage' }).getAttribute('aria-expanded') === 'false', String(Math.round(y)))
    }
    if (path === '/stacks/infra' && width === 375) {
      const file = page.locator('button', { hasText: 'compose' }).getByText('compose.yaml', { exact: true })
      const row = await file.boundingBox()
      check('375: a file in a stack shows its name', row?.width > 80, String(Math.round(row?.width ?? 0)))
    }
  }
  // menus open on screen, and not over the sidebar
  const opened = async (menu) => {
    const b = await menu.boundingBox()
    const side = await page.evaluate(() => Math.max(0, document.querySelector('aside').getBoundingClientRect().right))
    return { ok: b.x >= side - 1 && b.x + b.width <= width, at: `${Math.round(b.x)} to ${Math.round(b.x + b.width)}, sidebar ends at ${Math.round(side)}` }
  }
  await page.goto(BASE + '/services/demo-0', { waitUntil: 'load' })
  await page.getByRole('button', { name: 'Snooze alerts' }).click()
  const snooze = await opened(page.getByRole('menu'))
  check(`${width}: the Snooze menu is fully in view`, snooze.ok, snooze.at)
  await page.goto(BASE + '/catalog', { waitUntil: 'load' })
  await page.getByRole('button', { name: /\d+ sources?/ }).click()
  const sources = await opened(page.getByTestId('catalog-sources'))
  check(`${width}: the catalog's sources are fully in view`, sources.ok, sources.at)
  if (width === 375) {
    await page.goto(BASE + '/', { waitUntil: 'load' })
    await page.getByRole('button', { name: 'Open menu' }).click(); await page.waitForTimeout(500)
    const r = await page.evaluate(measure)
    check('375: the open menu holds all its buttons, Log out included', !r.small.length && !r.lost.length && await page.getByRole('button', { name: 'Log out' }).isVisible(), JSON.stringify(r))
  }
  await done()
}

// with a mouse nothing changes
{
  const { BASE, page, check, done } = await boot({ port: 3243, viewport: { width: 1280, height: 900 } })
  await page.goto(BASE + '/updates', { waitUntil: 'load' })
  const height = async (name) => Math.round((await page.getByRole('button', { name }).first().boundingBox()).height)
  check('mouse: buttons keep their compact sizes', (await height('Check now')) === 32 && (await height('Pull & up')) === 28, `${await height('Check now')} ${await height('Pull & up')}`)
  await done()
}
