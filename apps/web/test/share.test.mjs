import assert from 'node:assert/strict'
import { loadTsModule } from './ts-module.mjs'

const { isViewerJoined, decodeShareFrame, parseShareSize, shareLink, shareCodeFromHash, signalingURL } = await loadTsModule('../src/utils/share.ts')

// 观看者就位控制消息:只认这一种 JSON 文本,其余一律当信令处理。
assert.equal(isViewerJoined('{"type":"viewer-joined"}'), true)
assert.equal(isViewerJoined('{"type":"other"}'), false)
assert.equal(isViewerJoined('not json'), false)
assert.equal(isViewerJoined(''), false)

// 遗留终端流草稿的帧解析；状态同步接入后由新协议测试替换。
assert.equal(decodeShareFrame(new Uint8Array()), null)
assert.deepEqual(decodeShareFrame(new Uint8Array([49, 65])), { type: 49, payload: new Uint8Array([65]) })
assert.deepEqual(parseShareSize(new TextEncoder().encode('{"columns":80,"rows":24}')), { columns: 80, rows: 24 })
assert.equal(parseShareSize(new TextEncoder().encode('{"columns":1,"rows":24}')), null)
assert.equal(parseShareSize(new TextEncoder().encode('not json')), null)

// 分享链接把一次性分享码放在片段里(不进服务端日志)。
assert.equal(shareLink('http://127.0.0.1:8040', 'abc123'), 'http://127.0.0.1:8040/share#code=abc123')
assert.equal(shareLink('http://127.0.0.1:8040/', 'abc123'), 'http://127.0.0.1:8040/share#code=abc123')

// 从片段取分享码:只接受十六进制,大小写归一。
assert.equal(shareCodeFromHash('#code=abcdef0123456789'), 'abcdef0123456789')
assert.equal(shareCodeFromHash('#code=ABCDEF'), 'abcdef')
assert.equal(shareCodeFromHash('#foo=1&code=abc&bar=2'), 'abc')
assert.equal(shareCodeFromHash('#code='), '')
assert.equal(shareCodeFromHash('#code=zzz'), '')
assert.equal(shareCodeFromHash(''), '')

// 信令地址:按角色拼路径,查询串只带各自需要的参数。
const publish = signalingURL('http:', '127.0.0.1:8040', 'publish', { id: 'abc', token: 't0k' })
assert.equal(publish, 'ws://127.0.0.1:8040/share/publish?id=abc&token=t0k')
const watch = signalingURL('https:', 'example.test', 'watch', { code: 'abc' })
assert.equal(watch, 'wss://example.test/share/watch?code=abc')

console.log('web share tests passed')
