#!/usr/bin/env node
import { runCli } from './cli.js'

runCli().then((exitCode) => {
  process.exitCode = exitCode
}).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'An unexpected startup error occurred.'
  process.stderr.write(`Phloem failed to start: ${message}\n`)
  process.exitCode = 1
})
