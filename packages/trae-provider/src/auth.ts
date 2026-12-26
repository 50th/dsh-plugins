/**
 * 本机 Trae CN / Trae 桌面端登录态发现。
 *
 * Trae 将登录会话保存在 Electron 的 `storage.json` 中，键为
 * `iCubeAuthInfo://icube.cloudide`。CN 版本用客户端自己的 "tc" 信封加密
 * （AES-128-CBC，密钥由 6 字节头、32 字节随机数与两张固定盐表派生），
 * 国际版则存明文 JSON。两种格式都接受；token 临近过期时通过 Trae 自己的
 * OAuth 端点续期。
 */

import { createDecipheriv, createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 本地登录会话；字段随 Trae 版本可能增减，未识别字段原样保留。 */
export interface TraeSession {
  token: string
  refreshToken?: string
  expiredAt?: string
  userId?: string
  host?: string
  account?: {
    username?: string
    avatar_url?: string
  }
  appDir?: string
  machineId?: string
  /** Trae 客户端自己注册的设备 id（`iCubeAuthInfo://icube-dc:<id>` 的后缀）。 */
  deviceId?: string
  /** storage.json 中的 `iCubeLastVersion`（点分构建号，例如 `2.3.124243`）。 */
  buildVersion?: string
  [key: string]: unknown
}

const SALT_A = Uint8Array.from([
  82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251,
  124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203,
  84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78,
  8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37,
])

const SALT_B = Uint8Array.from([
  31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95,
  96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239,
  160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97,
  23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125,
])

const SALT_C = Uint8Array.from([
  191, 192, 216, 250, 122, 246, 220, 97, 31, 254, 98, 27, 8, 72, 71, 176,
  135, 99, 96, 18, 127, 101, 203, 104, 211, 102, 191, 125, 37, 72, 150, 156,
  51, 229, 121, 35, 17, 153, 141, 177, 110, 131, 150, 128, 172, 255, 254, 6,
  18, 140, 55, 62, 236, 249, 135, 64, 135, 12, 117, 4, 89, 149, 168, 209,
])

const SALT_D = Uint8Array.from([
  246, 204, 26, 232, 232, 70, 129, 109, 223, 146, 169, 242, 23, 241, 105, 145,
  50, 196, 165, 42, 254, 120, 3, 54, 244, 207, 209, 85, 53, 6, 138, 106,
  175, 148, 31, 204, 186, 186, 165, 182, 87, 142, 49, 10, 39, 110, 26, 154,
  86, 56, 173, 125, 18, 64, 198, 225, 99, 99, 83, 82, 191, 134, 76, 170,
])

const AUTH_KEY = 'iCubeAuthInfo://icube.cloudide'
/** 客户端向设备服务注册后写在 storage.json 里的设备 id 键前缀。 */
const DEVICE_KEY_PREFIX = 'iCubeAuthInfo://icube-dc:'
const REFRESH_WINDOW_MS = 5 * 60 * 1000

function xorSalts(left: Uint8Array, right: Uint8Array): Uint8Array {
  const out = new Uint8Array(64)
  for (let index = 0; index < 64; index += 1) out[index] = left[index]! ^ right[index]!
  return out
}

function decryptStorageValue(encoded: string): TraeSession {
  const buffer = Buffer.from(encoded, 'base64')
  const header = buffer.subarray(0, 6)
  const isPrivate = header[0] === 18 && header[1] === 57 && header[2] === 32 && header[3] === 32
  const salt = isPrivate ? xorSalts(SALT_C, SALT_D) : xorSalts(SALT_A, SALT_B)
  const random = buffer.subarray(6, 38)
  const digest = createHash('sha512').update(random).digest()
  const derived = createHash('sha512')
    .update(Buffer.concat([digest, Buffer.from(salt)]))
    .digest()
  const decipher = createDecipheriv('aes-128-cbc', derived.subarray(0, 16), derived.subarray(16, 32))
  const plain = Buffer.concat([decipher.update(buffer.subarray(38)), decipher.final()])
  const storedHash = plain.subarray(0, 64)
  const body = plain.subarray(64)
  if (!storedHash.equals(createHash('sha512').update(body).digest())) {
    throw new Error('Trae 登录态解密校验失败；请重新打开并登录 Trae 后再试')
  }
  return JSON.parse(body.toString('utf8')) as TraeSession
}

function appDataRoot(): string {
  if (process.platform === 'win32' && process.env.APPDATA) return process.env.APPDATA
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support')
  return process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
}

/**
 * 候选 Trae 用户数据目录，越具体的越靠前。
 * @returns 包含 `globalStorage/storage.json` 的绝对目录列表。
 */
export function defaultAppDirs(): string[] {
  const root = appDataRoot()
  return [
    join(root, 'Trae CN', 'User'),
    join(root, 'TRAE SOLO CN', 'User'),
    join(root, 'Trae', 'User'),
    join(root, 'TRAE SOLO', 'User'),
  ]
}

/**
 * 归一化用户给的 Trae 数据目录：允许直接给应用目录或已经指到 `User`。
 * @param appDir 原始配置。
 * @returns 指向 `User` 的目录；配置为空时返回 undefined。
 */
export function normalizeAppDir(appDir: string | undefined): string | undefined {
  if (appDir === undefined || appDir === null || String(appDir).trim() === '') return undefined
  const value = String(appDir).trim()
  return /[\\/]User$/.test(value) ? value : join(value, 'User')
}

/**
 * 候选 Trae 用户数据目录：显式配置优先，其余按平台默认顺序补齐。
 * @param [appDir] 显式配置的目录。
 * @returns 去重后的绝对目录列表。
 */
export function appDirCandidates(appDir?: string): string[] {
  const explicit = normalizeAppDir(appDir ?? process.env.TRAE_APP_DIR)
  const candidates = [explicit, ...defaultAppDirs()].filter(
    (value): value is string => typeof value === 'string',
  )
  return [...new Set(candidates)]
}

function readStorage(appDir: string): TraeSession | undefined {
  const path = join(appDir, 'globalStorage', 'storage.json')
  const storage = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  const encoded = storage[AUTH_KEY]
  if (typeof encoded !== 'string' || encoded.length === 0) return undefined
  const auth = encoded.trim().startsWith('{')
    ? (JSON.parse(encoded) as TraeSession)
    : decryptStorageValue(encoded)
  const machineId = storage['telemetry.machineId']
  const buildVersion = storage['iCubeLastVersion']
  const deviceKey = Object.keys(storage).find((key) => key.startsWith(DEVICE_KEY_PREFIX))
  const deviceId = deviceKey?.slice(DEVICE_KEY_PREFIX.length)
  return {
    ...auth,
    appDir,
    ...(typeof machineId === 'string' ? { machineId } : {}),
    ...(typeof buildVersion === 'string' && buildVersion !== '' ? { buildVersion } : {}),
    // 网关按客户端自己注册的设备 id 做风控：用自造的 id 会被直接以 4011 拒绝。
    ...(typeof deviceId === 'string' && deviceId !== '' ? { deviceId } : {}),
  }
}

/**
 * 一个 Trae 账号：磁盘上发现的凭据加惰性续期状态。
 */
export class TraeAuth {
  private readonly explicitAppDir?: string
  private session?: TraeSession
  /** 最近一次发现失败的原因，供状态接口诊断。 */
  failures?: string[]

  /**
   * @param [options] 显式覆盖的 Trae 用户数据目录。
   */
  constructor(options: { appDir?: string } = {}) {
    this.explicitAppDir = normalizeAppDir(options.appDir ?? process.env.TRAE_APP_DIR)
  }

  /**
   * 读取最新的本机会话；没有缓存时才回到磁盘。
   * @returns 当前会话；本机没有已登录的 Trae 时返回 undefined。
   */
  async current(): Promise<TraeSession | undefined> {
    if (this.session !== undefined) return this.session
    const candidates = appDirCandidates(this.explicitAppDir)
    const failures: string[] = []
    for (const appDir of candidates) {
      try {
        const session = readStorage(appDir)
        if (session === undefined) {
          failures.push(`${appDir}: 缺少 ${AUTH_KEY}`)
          continue
        }
        this.session = session
        return session
      } catch (error) {
        failures.push(`${appDir}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.failures = failures
    return undefined
  }

  /**
   * 返回一个至少还能用几分钟的会话；临近过期时用 refresh token 换新。
   * @param [force] 即使 token 尚未过期也强制续期。
   * @returns 可用的会话。
   */
  async ensureFresh(force = false): Promise<TraeSession> {
    const session = await this.current()
    if (session === undefined) {
      throw new Error(
        '未找到 Trae 登录态：请先安装并登录 Trae CN 桌面端，或用 TRAE_APP_DIR 指向它的 User 数据目录',
      )
    }
    const expiresAt = Date.parse(session.expiredAt ?? '')
    const stale = force || (Number.isFinite(expiresAt) && Date.now() >= expiresAt - REFRESH_WINDOW_MS)
    if (!stale || typeof session.refreshToken !== 'string' || session.refreshToken === '') return session

    const host = typeof session.host === 'string' && session.host !== '' ? session.host : 'https://api.trae.cn'
    try {
      const response = await fetch(`${host}/cloudide/api/v3/trae/oauth/ExchangeToken`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ClientID: 'ono9krqynydwx5',
          RefreshToken: session.refreshToken,
          ClientSecret: '-',
          UserID: session.userId ?? '',
        }),
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const payload = (await response.json()) as {
        Result?: { Token?: unknown; RefreshToken?: string; TokenExpireAt?: number }
        result?: { Token?: unknown; RefreshToken?: string; TokenExpireAt?: number }
      }
      const result = payload?.Result ?? payload?.result
      if (typeof result?.Token !== 'string' || result.Token === '') throw new Error('响应中没有 Token')
      this.session = {
        ...session,
        token: result.Token,
        refreshToken: result.RefreshToken ?? session.refreshToken,
        expiredAt: result.TokenExpireAt ? new Date(result.TokenExpireAt).toISOString() : session.expiredAt,
      }
      return this.session
    } catch {
      // 续期失败不能掩盖可能仍然可用的 access token。
      return session
    }
  }

  /**
   * 丢弃缓存的会话，让下次读取回到磁盘。
   */
  invalidate(): void {
    this.session = undefined
  }
}

/**
 * Trae 客户端发送的稳定设备身份。
 *
 * `x-device-id` 必须是客户端自己向设备服务注册的 id（16 位数字），否则网关
 * 会把请求当成未注册客户端并以 4011 拒绝；只有 storage.json 里找不到时，
 * 才退回按 machineId 派生的稳定值。`x-machine-id` 优先用 telemetry.machineId。
 * @param session 当前会话。
 * @returns 请求头取值。
 */
export function deviceHeaders(session: TraeSession | undefined): { machineId: string; deviceId: string } {
  const machineId =
    typeof session?.machineId === 'string' && session.machineId.length > 0
      ? session.machineId
      : createHash('sha256').update(`${process.env.COMPUTERNAME ?? 'trae-provider'}:${homedir()}`).digest('hex')
  const registered = typeof session?.deviceId === 'string' ? session.deviceId.trim() : ''
  return {
    machineId,
    deviceId: registered !== '' ? registered : deriveNumericDeviceId(machineId),
  }
}

/** 网关只接受不超过 16 位的纯数字设备号；缺失时按 machineId 派生稳定的 16 位数字。 */
function deriveNumericDeviceId(machineId: string): string {
  const digest = createHash('sha256').update(machineId).digest('hex').slice(0, 16)
  return (BigInt('0x' + digest) % 10_000_000_000_000_000n).toString().padStart(16, '0')
}
