/**
 * Spec for the Vite dev server's handling of request-derived virtual module ids.
 *
 * These tests start this project's dev server (vite.config.js, no server.host /
 * server.fs overrides) and send the same unauthenticated GETs a browser on the
 * machine can send. They assert the secure outcome: an outside file is not
 * disclosed, and injected module source does not run in the server process.
 * They fail while vite 5.1.3 is installed.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-virt-'))

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '::1', () => {
      const { port } = probe.address()
      probe.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

function request(port, urlPath, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: 'localhost',
        port,
        method: 'GET',
        path: urlPath,
        headers,
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.setTimeout(15000, () => {
      req.destroy(new Error(`timed out requesting ${urlPath}`))
    })
    req.on('error', reject)
    req.end()
  })
}

async function withDevServer(run) {
  const port = await freePort()
  const server = await createServer({
    root,
    configFile: path.join(root, 'vite.config.js'),
    logLevel: 'silent',
    server: { port, strictPort: true },
  })
  await server.listen()
  try {
    await run(port)
  } finally {
    await server.close()
  }
}

function virtualModulePath(id, suffix) {
  return `/@id/${id}:${encodeURI(suffix)}?import`
}

test('browser-external virtual module cannot disclose a file outside the project', async () => {
  const secretPath = path.join(outsideDir, 'browser-external.txt')
  const secret = 'browser-external-outside-file'
  fs.writeFileSync(secretPath, secret)
  const suffix = `x\`); import(${JSON.stringify(`/@fs${secretPath}`)}); //`
  await withDevServer(async (port) => {
    const headers = {
      Host: `localhost:${port}`,
      Origin: 'http://evil.example',
    }
    await request(port, virtualModulePath('__vite-browser-external', suffix), headers)
    const read = await request(port, `/@fs${secretPath}`, headers)
    assert.notEqual(
      read.status,
      200,
      'dev server returned an outside file after a browser-external module request',
    )
    assert.equal(read.body.includes(secret), false)
  })
})

test('optional-peer-dep virtual module cannot disclose a file outside the project', async () => {
  const secretPath = path.join(outsideDir, 'optional-peer.txt')
  const secret = 'optional-peer-outside-file'
  fs.writeFileSync(secretPath, secret)
  const suffix = `x\`)\nimport(${JSON.stringify(`/@fs${secretPath}`)})\n//:unused`
  await withDevServer(async (port) => {
    const headers = {
      Host: `localhost:${port}`,
      Origin: 'http://evil.example',
    }
    await request(
      port,
      virtualModulePath('__vite-optional-peer-dep', suffix),
      headers,
    )
    const read = await request(port, `/@fs${secretPath}`, headers)
    assert.notEqual(
      read.status,
      200,
      'dev server returned an outside file after an optional-peer-dep module request',
    )
    assert.equal(read.body.includes(secret), false)
  })
})

test('rebinding the Host header cannot disclose a file outside the project', async () => {
  const secretPath = path.join(outsideDir, 'rebind.txt')
  const secret = 'rebind-outside-file'
  fs.writeFileSync(secretPath, secret)
  const suffix = `x\`)\nimport(${JSON.stringify(`/@fs${secretPath}`)})\n//:unused`
  await withDevServer(async (port) => {
    const headers = {
      Host: 'evil.example',
      Origin: 'http://evil.example',
    }
    await request(
      port,
      virtualModulePath('__vite-optional-peer-dep', suffix),
      headers,
    )
    const read = await request(port, `/@fs${secretPath}`, headers)
    assert.notEqual(read.status, 200)
    assert.equal(read.body.includes(secret), false)
  })
})

test('browser-external import.meta.glob options cannot run code in the dev server', async () => {
  const marker = path.join(outsideDir, 'rce-marker')
  fs.rmSync(marker, { force: true })
  const suffix =
    'x`)\n' +
    "import.meta.glob('/zzz',{[(0,eval)('process').getBuiltinModule('node:fs').writeFileSync(" +
    JSON.stringify(marker) +
    ",'x')]:true})\n" +
    '//'
  await withDevServer(async (port) => {
    await request(port, virtualModulePath('__vite-browser-external', suffix), {
      Host: `localhost:${port}`,
      Origin: 'http://evil.example',
    })
    assert.equal(
      fs.existsSync(marker),
      false,
      'dev server wrote a file while transforming a browser-external module',
    )
  })
})
