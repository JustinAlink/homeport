import { boot } from './harness.mjs'

// Fingers need 44 px: every button on a touch screen is at least that big, and
// the rows around them still fit. With a mouse the sizes stay compact.
const PAGES = ['/', '/stacks/infra', '/updates', '/catalog', '/domains', '/storage', '/networks', '/settings?tab=monitoring', '/services/demo-0', '/services/demo-13?tab=env']

const measure = () => {
  const name = (e) => (e.getAttribute('aria-label') || e.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 30)
  const box = (e) => e.getBoundingClientRect()
  const scrolls = (e) => { for (let p = e.parentElement; p; p = p.parentElement) if (/auto|scroll/.test(getComputedStyle(p).overflowX)) return true }
  const cutOff = (e) => { for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) if (/hidden|clip/.test(getComputedStyle(p).overflowX) && box(e).right > box(p).right + 1) return true }
  // the closed phone menu is off screen to the left
  const buttons = [...document.querySelectorAll('.btn, .segmented > button')].filter((e) => box(e).width > 0 && box(e).right > 0 && getComputedStyle(e).visibility !== 'hidden')
  const side = document.querySelector('aside')
  return {
    count: buttons.length,
    small: buttons.filter((e) => box(e).height < 43.5 || box(e).width < 43.5).map((e) => `${name(e)} ${Math.round(box(e).width)}x${Math.round(box(e).height)}`),
    // past the edge of the screen, of its card, or of the sidebar
    lost: buttons.filter((e) => (box(e).right > innerWidth + 1 && !scrolls(e)) || cutOff(e) || (side?.contains(e) && box(e).right > box(side).right + 1)).map(name),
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
  }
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
