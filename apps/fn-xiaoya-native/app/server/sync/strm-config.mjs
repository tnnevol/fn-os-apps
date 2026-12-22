/**
 * STRM 批量替换的独立配置。
 *
 * 与元数据同步的 strmFrom/strmTo 分开存储：两者复用同一套替换实现，
 * 但允许各自设置不同前缀，互不覆盖。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir } from '../paths.mjs'

const CONFIG_NAME = 'strm-replace.json'

function configPath() {
  return join(stateDir, CONFIG_NAME)
}

export function readStrmReplaceConfig() {
  try {
    const raw = JSON.parse(readFileSync(configPath(), 'utf8'))
    return {
      strmFrom: typeof raw?.strmFrom === 'string' ? raw.strmFrom : '',
      strmTo: typeof raw?.strmTo === 'string' ? raw.strmTo : '',
    }
  }
  catch {
    return { strmFrom: '', strmTo: '' }
  }
}

export function writeStrmReplaceConfig(input = {}) {
  const value = {
    strmFrom: typeof input.strmFrom === 'string' ? input.strmFrom.trim() : '',
    strmTo: typeof input.strmTo === 'string' ? input.strmTo.trim() : '',
  }
  if (value.strmFrom === '' || value.strmTo === '') {
    throw new Error('请填写原前缀和替换前缀')
  }
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(configPath(), JSON.stringify(value, null, 2), { mode: 0o600 })
  return value
}
