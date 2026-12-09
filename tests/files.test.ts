/**
 * 文件搬移测试：拖入时分区归属、文件夹跨盘搬移、还原。
 * 需要 Electron 环境（files.ts 用了 app.getPath），用 electron 跑。
 */
import { app } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { initDb, getDb } from '../electron/db'
import {
  setInstallDir,
  ensurePresetCategories,
  addCategory,
  addFilesByPaths,
  listArchived,
  restoreOne,
  storageRoot
} from '../electron/files'
import { randomUUID } from 'node:crypto'

let pass = 0
const fails: string[] = []

function ok(cond: boolean, name: string, extra = ''): void {
  if (cond) pass++
  else fails.push(`${name}${extra ? ` — ${extra}` : ''}`)
}

function eq<T>(a: T, b: T, name: string): void {
  ok(JSON.stringify(a) === JSON.stringify(b), name, `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`)
}

app.whenReady().then(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yj-files-'))
  const dataDir = path.join(root, 'data')
  const storageBase = path.join(root, 'storage')
  const workDir = path.join(root, 'work')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(storageBase, { recursive: true })
  fs.mkdirSync(workDir, { recursive: true })

  setInstallDir(storageBase)
  initDb(dataDir)
  ensurePresetCategories()

  const cat = addCategory('测试分区', ['txt'])
  ok(!!cat.id, '新建分区成功')

  // ---- 1. 单个文件指定分区 ----
  const file1 = path.join(workDir, '销货单.txt')
  fs.writeFileSync(file1, 'hello')
  const r1 = addFilesByPaths([file1], cat.id)
  eq(r1.failed, [], '单文件：没有失败项')
  eq(r1.moved.length, 1, '单文件：搬移 1 个')
  eq(r1.moved[0]?.category, '测试分区', '单文件：落到了指定分区（不是自动猜）')
  ok(!fs.existsSync(file1), '单文件：源文件已移走')

  const db = getDb()
  const row1 = db.prepare('SELECT category_id, path FROM files WHERE name = ?').get('销货单.txt') as any
  eq(row1?.category_id, cat.id, '单文件：库里分类是目标分区')
  ok(String(row1?.path ?? '').includes('测试分区'), '单文件：落盘目录带分区名')
  ok(fs.existsSync(String(row1?.path)), '单文件：目标文件确实存在')

  // ---- 2. 文件夹（带子目录）指定分区 ----
  const folder = path.join(workDir, '汇总资料')
  fs.mkdirSync(path.join(folder, '子目录'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'a.txt'), 'A')
  fs.writeFileSync(path.join(folder, '子目录', 'b.txt'), 'B')
  const r2 = addFilesByPaths([folder], cat.id)
  eq(r2.failed, [], '文件夹：没有失败项')
  eq(r2.moved[0]?.category, '测试分区', '文件夹：落到了指定分区')
  ok(!fs.existsSync(folder), '文件夹：源目录已清除')

  const row2 = db.prepare('SELECT category_id, path FROM files WHERE name = ?').get('汇总资料') as any
  eq(row2?.category_id, cat.id, '文件夹：库里分类正确')
  ok(fs.existsSync(path.join(String(row2?.path), 'a.txt')), '文件夹：顶层文件搬过来了')
  ok(fs.existsSync(path.join(String(row2?.path), '子目录', 'b.txt')), '文件夹：嵌套文件搬过来了')
  eq(fs.readFileSync(path.join(String(row2?.path), '子目录', 'b.txt'), 'utf8'), 'B', '文件夹：嵌套文件内容完整')

  // ---- 3. 不传分区时仍按扩展名自动归类 ----
  const file3 = path.join(workDir, '随便.txt')
  fs.writeFileSync(file3, 'x')
  const r3 = addFilesByPaths([file3])
  eq(r3.moved.length, 1, '不传分区：也能收录')

  // ---- 4. 还原回原位置 ----
  const id1 = (db.prepare('SELECT id FROM files WHERE name = ?').get('销货单.txt') as any).id
  eq(restoreOne(id1), true, '还原：返回成功')
  ok(fs.existsSync(file1), '还原：文件回到原位置')
  ok(!fs.existsSync(String(row1?.path)), '还原：收纳里已清掉')
  const st1 = db.prepare('SELECT state FROM files WHERE id = ?').get(id1) as any
  eq(st1?.state, 'restored', '还原：状态标记为 restored')

  // ---- 5. 分区列表里能看到 ----
  const archived = listArchived()
  ok(archived.some((f) => f.path === String(row2?.path)), '已归档列表包含文件夹')
  const folderItem = archived.find((f) => f.path === String(row2?.path))
  eq(folderItem?.isDir, true, '归档列表里 folder 被识别为目录')

  // ---- 6. 瞬时不可达不能把记录判死（息屏/亮屏事故回归） ----
  const ghostName = `yj-ghost-${randomUUID()}.txt`
  const ghostPath = path.join(workDir, ghostName) // 故意不创建这个文件
  const gid = `g_${randomUUID().slice(0, 8)}`
  const t = Math.floor(Date.now() / 1000)
  db.prepare(
    `INSERT INTO files(id, path, orig_path, state, name, ext, size, mtime, category_id,
                       pinned, missing, added_at, last_seen)
     VALUES(?, ?, ?, 'inbox', ?, 'txt', 10, ?, ?, 0, 0, ?, 0)`
  ).run(gid, ghostPath, ghostPath, ghostName, t, cat.id, t)

  const firstCall = listArchived()
  ok(firstCall.some((f) => f.id === gid), '瞬时不可达：第一次轮询仍显示在分区里')
  const g1 = db.prepare('SELECT state, missing FROM files WHERE id = ?').get(gid) as any
  eq(g1?.state, 'inbox', '瞬时不可达：第一次不改库状态')
  eq(g1?.missing, 0, '瞬时不可达：第一次不标 missing')

  // 快进 31 秒，验证宽限期过后才真正判死（不改生产代码，只打桩 Date.now）
  const realNow = Date.now
  Date.now = () => realNow() + 31_000
  try {
    const later = listArchived()
    ok(!later.some((f) => f.id === gid), '持续 30 秒不可达：不再显示')
    const g2 = db.prepare('SELECT state, missing FROM files WHERE id = ?').get(gid) as any
    eq(g2?.state, 'restored', '持续 30 秒不可达：才标记 restored')
    eq(g2?.missing, 1, '持续 30 秒不可达：才标记 missing')
  } finally {
    Date.now = realNow
  }

  // ---- 7. 关闭分区与全部放回必须拆开（防回归，直接读主进程源码） ----
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.ts'), 'utf8')
  const closeAt = mainSrc.indexOf("ipcMain.handle('movedesk:close'")
  const restoreAt = mainSrc.indexOf("ipcMain.handle('movedesk:restoreAll'", closeAt)
  const closeBody = closeAt > 0 && restoreAt > closeAt
    ? mainSrc.slice(closeAt, restoreAt)
    : ''
  ok(closeAt > 0 && !closeBody.includes('restoreAll()'), '关闭分区 handler 不再调用 restoreAll()')
  ok(restoreAt > closeAt, '存在独立的「全部放回」handler')
  ok(
    restoreAt > closeAt && mainSrc.slice(restoreAt, restoreAt + 900).includes('defaultId: 1'),
    '全部放回确认框默认选中「取消」'
  )

  // ---- 输出 ----
  const total = pass + fails.length
  console.log(`\n用例 ${total} 条：通过 ${pass}，失败 ${fails.length}`)
  if (fails.length) {
    console.log('\n失败明细:')
    fails.forEach((f, i) => console.log(`  ${i + 1}. ${f}`))
  }
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    /* 忽略 */
  }
  app.exit(fails.length ? 1 : 0)
})
