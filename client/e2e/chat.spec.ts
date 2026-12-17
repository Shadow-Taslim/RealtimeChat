import { expect, test } from '@playwright/test'

test('two users chat live across direct and group conversations', async ({ browser, request }, testInfo) => {
  test.setTimeout(240_000)
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`
  const alice = { username: `a_${suffix}`.slice(0, 30), email: `a_${suffix}@example.com`, password: 'correct horse battery 1' }
  const bob = { username: `b_${suffix}`.slice(0, 30), email: `b_${suffix}@example.com`, password: 'correct horse battery 1' }
  const groupName = `Study ${suffix}`.slice(0, 40)
  const contextA = await browser.newContext({ baseURL: 'http://127.0.0.1:5173', viewport: { width: 1440, height: 960 } })
  const contextB = await browser.newContext({ baseURL: 'http://127.0.0.1:5173', viewport: { width: 1280, height: 900 } })
  const pageA = await contextA.newPage()
  const pageB = await contextB.newPage()
  const errors: string[] = []
  for (const page of [pageA, pageB]) {
    page.on('console', (entry) => {
      if (entry.type() === 'error') errors.push(entry.text())
    })
    page.on('pageerror', (error) => errors.push(error.message))
  }

  try {
    await pageA.goto('/#/register')
    await pageA.getByLabel('Username').fill(alice.username)
    await pageA.getByLabel('Email address').fill(alice.email)
    await pageA.getByLabel('Password', { exact: true }).fill(alice.password)
    await pageA.getByLabel('Confirm password').fill(alice.password)
    await pageA.getByRole('button', { name: 'Create account' }).click()
    await expect(pageA.getByRole('heading', { name: 'Sign in to RustChat' })).toBeVisible()
    await pageA.getByLabel('Email address').fill(alice.email)
    await pageA.getByLabel('Password').fill(alice.password)
    await pageA.getByRole('button', { name: 'Sign in' }).click()
    await expect(pageA.getByRole('heading', { name: 'Messages' })).toBeVisible()

    const registration = await request.post('/api/auth/register', { data: bob })
    expect(registration.status()).toBe(201)

    await pageA.getByRole('button', { name: 'Find people or start a chat' }).click()
    await pageA.getByLabel('Find people').fill(bob.username)
    await pageA.getByRole('button', { name: new RegExp(bob.username) }).click()
    await expect(pageA).toHaveURL(/#\/c\//)
    await expect(pageA.getByRole('region', { name: `Conversation with ${bob.username}` })).toBeVisible()

    const firstMessage = `Hello Bob ${suffix}`
    await pageA.getByLabel('Write a message').fill(firstMessage)
    await pageA.getByRole('button', { name: 'Send message' }).click()
    await expect(pageA.getByRole('list', { name: 'Message history' }).getByText(firstMessage, { exact: true })).toBeVisible()
    await expect(pageA.getByLabel('Delivered').first()).toBeVisible()

    await pageB.goto('/#/login')
    await pageB.getByLabel('Email address').fill(bob.email)
    await pageB.getByLabel('Password').fill(bob.password)
    await pageB.getByRole('button', { name: 'Sign in' }).click()
    await expect(pageB.getByRole('heading', { name: 'Messages' })).toBeVisible()
    await pageB.getByRole('link').filter({ hasText: alice.username }).first().click()
    await expect(pageB.getByRole('list', { name: 'Message history' }).getByText(firstMessage, { exact: true })).toBeVisible()
    await expect(pageA.getByLabel('Read').first()).toBeVisible()
    await expect(pageA.getByText('Online')).toBeVisible()

    const secondMessage = `Typing works ${suffix}`
    await pageA.getByLabel('Write a message').fill(secondMessage)
    await expect(pageB.getByText(`${alice.username} is typing…`).first()).toBeVisible()
    await pageA.getByRole('button', { name: 'Send message' }).click()
    await expect(pageB.getByRole('list', { name: 'Message history' }).getByText(secondMessage, { exact: true })).toBeVisible()

    const reply = `Reply from Bob ${suffix}`
    await pageB.getByLabel('Write a message').fill(reply)
    await pageB.getByRole('button', { name: 'Send message' }).click()
    await expect(pageA.getByRole('list', { name: 'Message history' }).getByText(reply, { exact: true })).toBeVisible()
    await pageA.screenshot({ path: testInfo.outputPath('desktop-chat.png'), fullPage: true })

    await pageA.getByRole('button', { name: 'Create group', exact: true }).click()
    await pageA.getByLabel('Group name').fill(groupName)
    await pageA.getByLabel('Find people').fill(bob.username)
    await pageA.getByRole('button', { name: new RegExp(bob.username) }).click()
    await pageA.getByRole('button', { name: 'Create group', exact: true }).last().click()
    await expect(pageA.getByRole('region', { name: `Conversation with ${groupName}` })).toBeVisible()
    const groupMessage = `Group hello ${suffix}`
    await pageA.getByLabel('Write a message').fill(groupMessage)
    await pageA.getByRole('button', { name: 'Send message' }).click()
    await expect(pageA.getByRole('list', { name: 'Message history' }).getByText(groupMessage, { exact: true })).toBeVisible()

    await pageB.reload()
    await expect(pageB.getByRole('heading', { name: 'Messages' })).toBeVisible()
    await pageB.getByRole('link').filter({ hasText: groupName }).first().click()
    await expect(pageB.getByRole('list', { name: 'Message history' }).getByText(groupMessage, { exact: true })).toBeVisible()

    expect(errors).toEqual([])
    await contextA.setOffline(true)
    await expect(pageA.getByText('You are offline. Messages will be queued.')).toBeVisible()
    const queued = `Queued message ${suffix}`
    await pageA.getByLabel('Write a message').fill(queued)
    await pageA.getByRole('button', { name: 'Send message' }).click()
    await expect(pageA.getByText('Waiting to reconnect')).toBeVisible()
    await contextA.setOffline(false)
    await expect(pageA.getByText('Waiting to reconnect')).toHaveCount(0)
    await expect(pageA.locator('[data-message-id]').filter({ hasText: queued }).getByLabel(/Delivered|Read/)).toBeVisible()

    await pageA.setViewportSize({ width: 375, height: 812 })
    await pageA.getByRole('link', { name: 'Back to conversations' }).click()
    await expect(pageA.getByRole('heading', { name: 'Messages' })).toBeVisible()
    expect(await pageA.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await pageA.screenshot({ path: testInfo.outputPath('mobile-conversations.png'), fullPage: true })

    await pageA.getByRole('button', { name: 'Open profile menu' }).click()
    await pageA.getByRole('menuitem', { name: 'Dark theme' }).click()
    await expect(pageA.locator('html')).toHaveClass(/dark/)
  } finally {
    await contextA.close()
    await contextB.close()
  }
})


test('authentication pages and responsive breakpoints remain usable', async ({ page, request }, testInfo) => {
  const suffix = `${Date.now().toString(36)}responsive`
  const account = { username: `r_${suffix}`.slice(0, 30), email: `r_${suffix}@example.com`, password: 'correct horse battery 1' }
  const errors: string[] = []
  page.on('console', (entry) => {
    if (entry.type() === 'error') errors.push(entry.text())
  })
  page.on('pageerror', (error) => errors.push(error.message))

  await page.goto('/#/register')
  await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('desktop-register.png'), fullPage: true })
  await page.setViewportSize({ width: 375, height: 812 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('mobile-register.png'), fullPage: true })

  const registration = await request.post('/api/auth/register', { data: account })
  expect(registration.status()).toBe(201)
  await page.setViewportSize({ width: 1440, height: 960 })
  await page.goto('/#/login')
  await page.screenshot({ path: testInfo.outputPath('desktop-login.png'), fullPage: true })
  await page.getByLabel('Email address').fill(account.email)
  await page.getByLabel('Password').fill(account.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('heading', { name: 'Messages' })).toBeVisible()

  for (const width of [375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 })
    await expect(page.getByRole('heading', { name: 'Messages' })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  }
  expect(errors).toEqual([])
})
